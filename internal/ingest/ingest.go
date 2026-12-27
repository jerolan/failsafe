// Package ingest has the public endpoints that Sentry SDKs send events to.
package ingest

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/sourcemaps"
)

// Service receives events.
type Service struct {
	db     *pgxpool.Pool
	store  *events.Store
	maps   *sourcemaps.Service
	memory memory
}

// New returns the ingestion service.
func New(db *pgxpool.Pool, store *events.Store, maps *sourcemaps.Service) *Service {
	return &Service{db: db, store: store, maps: maps}
}

// Register adds the public routes.
func (s *Service) Register(mux *http.ServeMux) {
	for path, receive := range map[string]receiver{"envelope": s.envelope, "store": s.legacy} {
		for _, end := range []string{"", "/{$}"} {
			mux.Handle("/api/{project}/"+path+end, s.handle(receive))
		}
	}
}

type receiver func(ctx context.Context, project int64, body []byte) (any, error)

// handle has the rules for both endpoints. Browsers send events from other
// sites, so all answers allow every origin, and also the errors.
func (s *Service) handle(receive receiver) http.Handler {
	return httpapi.Handler(func(w http.ResponseWriter, r *http.Request) error {
		header := w.Header()
		header.Set("Access-Control-Allow-Origin", "*")
		header.Set("Access-Control-Expose-Headers", "Retry-After, X-Sentry-Error, X-Sentry-Rate-Limits")
		switch r.Method {
		case http.MethodOptions:
			header.Set("Access-Control-Allow-Methods", "POST")
			header.Set("Access-Control-Allow-Headers", "Authorization, Baggage, Content-Encoding, Content-Type, Sentry-Trace, X-Requested-With, X-Sentry-Auth")
			header.Set("Access-Control-Max-Age", "3600")
			w.WriteHeader(http.StatusNoContent)
			return nil
		case http.MethodPost:
		default:
			header.Set("Allow", "OPTIONS, POST")
			return httpapi.Fail(http.StatusMethodNotAllowed, "Use POST")
		}

		// A request with a key gets its answer before the server reads its body.
		key := publicKey(r.Header, r.URL.Query())
		var project int64
		var err error
		if key != "" {
			if project, err = s.authorize(r, key); err != nil {
				return explain(w, err)
			}
		}
		claimed := &claim{memory: &s.memory}
		defer claimed.release()
		body, err := readBody(r, claimed)
		if err != nil {
			return explain(w, err)
		}
		// The event is complete. A browser often closes its page now, and the
		// event must not be lost.
		r = r.WithContext(context.WithoutCancel(r.Context()))
		if key == "" {
			if project, err = s.authorize(r, envelopeKey(body)); err != nil {
				return explain(w, err)
			}
		}
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		result, err := receive(ctx, project, body)
		if err != nil {
			return explain(w, err)
		}
		return httpapi.Write(w, http.StatusOK, result)
	})
}

// explain changes an error into the answer for the SDK.
func explain(w http.ResponseWriter, err error) error {
	var known *httpapi.Error
	switch {
	case errors.As(err, &known):
		return err
	case errors.Is(err, errTooLarge):
		return httpapi.Fail(http.StatusRequestEntityTooLarge, "The request is larger than 5 MB after decompression")
	case errors.Is(err, errEncoding):
		return httpapi.Fail(http.StatusBadRequest, "The request does not match its Content-Encoding")
	case errors.Is(err, errBusy):
		w.Header().Set("Retry-After", "5")
		return httpapi.Fail(http.StatusServiceUnavailable, "The server has too many large requests. Send the event again later")
	}
	slog.Error("cannot receive an event", "error", err)
	w.Header().Set("Retry-After", "5")
	return httpapi.Fail(http.StatusServiceUnavailable, "The event was not stored. Send it again later")
}

var (
	errDenied = httpapi.Fail(http.StatusForbidden, "The DSN is not valid for this project")
	errEvent  = httpapi.Fail(http.StatusBadRequest, "The event is not a JSON object")
)

// authorize checks that the key belongs to the project in the address.
func (s *Service) authorize(r *http.Request, text string) (int64, error) {
	project, err := strconv.ParseInt(r.PathValue("project"), 10, 64)
	if err != nil {
		return 0, errDenied
	}
	key, ok := parseID(text)
	if !ok {
		return 0, errDenied
	}
	var valid bool
	if err := s.db.QueryRow(r.Context(), "select exists (select from project_keys where public_key = $1 and project_id = $2)", key, project).Scan(&valid); err != nil {
		return 0, err
	}
	if !valid {
		return 0, errDenied
	}
	return project, nil
}

// publicKey finds the key of the DSN in the places that SDKs use.
func publicKey(header http.Header, query url.Values) string {
	for _, name := range []string{"sentry_key", "glitchtip_key"} {
		if key := query.Get(name); key != "" {
			return key
		}
	}
	for _, value := range []string{header.Get("X-Sentry-Auth"), header.Get("Authorization")} {
		scheme, fields, _ := strings.Cut(strings.TrimSpace(value), " ")
		switch strings.ToLower(scheme) {
		case "bearer":
			return strings.TrimSpace(fields)
		case "sentry":
			for field := range strings.SplitSeq(fields, ",") {
				name, key, _ := strings.Cut(strings.TrimSpace(field), "=")
				if name == "sentry_key" || name == "glitchtip_key" {
					return strings.Trim(key, `"`)
				}
			}
		}
	}
	return ""
}

func (s *Service) envelope(ctx context.Context, project int64, body []byte) (any, error) {
	parsed, err := parseEnvelope(body)
	if err != nil {
		return nil, httpapi.Fail(http.StatusBadRequest, "The envelope header is not valid")
	}
	id := parsed.EventID
	var invalid error
	for _, item := range parsed.Items {
		if item.Type != "event" {
			continue
		}
		added, err := s.add(ctx, project, item.Payload, parsed.EventID)
		if errors.Is(err, errEvent) {
			// The other items can still be good.
			invalid = err
			continue
		}
		if err != nil {
			return nil, err
		}
		id = added
	}
	if invalid != nil {
		return nil, invalid
	}
	if id == "" {
		return struct{}{}, nil
	}
	return map[string]string{"id": id}, nil
}

// legacy is the older endpoint. Its body is one event.
func (s *Service) legacy(ctx context.Context, project int64, body []byte) (any, error) {
	id, err := s.add(ctx, project, body, "")
	if err != nil {
		return nil, err
	}
	return map[string]string{"id": id}, nil
}

func (s *Service) add(ctx context.Context, project int64, payload []byte, envelopeID string) (string, error) {
	event, err := events.Read(payload)
	if err != nil {
		return "", errEvent
	}
	id, ok := parseID(event.EventID)
	if !ok {
		id, ok = parseID(envelopeID)
	}
	if !ok {
		_, _ = rand.Read(id[:])
	}
	// The title and the issue of an event come from the source code.
	originals := s.maps.Resolve(ctx, project, &event)
	event.Apply(originals)
	return hex.EncodeToString(id[:]), s.store.Add(ctx, events.Event{
		ProjectID: project, ID: id, JSON: payload, Summary: event.Summary(), Tags: event.SearchTags(), Originals: originals,
	})
}

// parseID reads a UUID with or without dashes.
func parseID(text string) (id [16]byte, ok bool) {
	text = strings.ReplaceAll(text, "-", "")
	if len(text) != 32 {
		return id, false
	}
	_, err := hex.Decode(id[:], []byte(text))
	return id, err == nil
}
