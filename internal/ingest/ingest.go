// Package ingest has the public endpoints that Sentry SDKs send events to.
package ingest

import (
	"encoding/json"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/uptime"
	"github.com/jerolan/failsafe/internal/privacy"
	"github.com/jerolan/failsafe/internal/releases"
	"github.com/jerolan/failsafe/internal/sourcemaps"
)

// Service receives events.
type Service struct {
	Monitors *uptime.Service
	db       *pgxpool.Pool
	store    *events.Store
	maps     *sourcemaps.Service
	memory   memory
	tracing  memory
	logDays  int
	logSlots chan struct{}
	logMu    sync.Mutex
	logWait  map[int64]*logGroup
	queue    chan observation
	drained  chan struct{}
	outcomes outcomes
}

// New returns the ingestion service.
func New(db *pgxpool.Pool, store *events.Store, maps *sourcemaps.Service, logDays int) *Service {
	s := &Service{db: db, store: store, maps: maps, logDays: logDays, logSlots: make(chan struct{}, 2), queue: make(chan observation), drained: make(chan struct{})}
	s.logWait = make(map[int64]*logGroup)
	s.outcomes.pending = make(map[bucket]counts)
	s.outcomes.stop = make(chan struct{})
	s.outcomes.done = make(chan struct{})
	go s.run()
	go s.writeTransactions()
	return s
}

// Register adds the public routes.
func (s *Service) Register(mux *http.ServeMux) {
	for _, end := range []string{"", "/{$}", "/{key}", "/{key}/{$}"} {
		mux.Handle("/api/{project}/cron/{slug}"+end, httpapi.Handler(s.cron))
	}
	for _, prefix := range []string{"/v1/", "/api/{project}/integration/otlp/v1/"} {
		for _, signal := range []string{"logs", "traces", "metrics"} {
			for _, end := range []string{"", "/{$}"} {
				mux.Handle(prefix+signal+end, s.otlp(signal))
			}
		}
	}
	mux.Handle("/api/embed/error-page/{$}", httpapi.Handler(s.dialog))
	for path, receive := range map[string]receiver{"envelope": s.envelope, "store": s.legacy, "security": s.security} {
		for _, end := range []string{"", "/{$}"} {
			mux.Handle("/api/{project}/"+path+end, s.handle(receive))
		}
	}
}

// uploadTime is for a large attachment on a slow connection.
const uploadTime = 5 * time.Minute

type destination struct {
	monthly bool
	id    int64
	key   int64
	rules privacy.Settings
}

// upload has the useful contents of a request.
type upload struct {
	project destination
	id      string
	events  []item
	sampled bool
}

// receiver reads a request. The project is 0 if its address and its headers
// have no key.
type receiver func(r *http.Request, b *body, project destination) (upload, error)

// handle has the rules for ingestion. Browsers send events from other
// sites, so all answers allow every origin, and also the errors.
func (s *Service) handle(receive receiver) http.Handler {
	return httpapi.Handler(func(w http.ResponseWriter, r *http.Request) error {
		if preflight(w, r) {
			return nil
		}
		switch r.Method {
		case http.MethodPost:
		default:
			w.Header().Set("Allow", "OPTIONS, POST")
			return httpapi.Fail(http.StatusMethodNotAllowed, "Use POST")
		}

		control := http.NewResponseController(w)
		_ = control.SetReadDeadline(time.Now().Add(uploadTime))
		_ = control.SetWriteDeadline(time.Now().Add(uploadTime + 45*time.Second))

		// A request with a key gets its answer before the server reads its body.
		var project destination
		var err error
		if key := publicKey(r.Header, r.URL.Query()); key != "" {
			if project, err = s.authorize(r, key); err != nil {
				return explain(w, err)
			}
		}
		claimed := &claim{memory: &s.memory}
		defer claimed.release()
		body, err := openBody(r, claimed)
		if err != nil {
			s.outcomes.record(project.id, 0, 1, 0)
			return explain(w, err)
		}
		body.trace = &claim{memory: &s.tracing}
		defer body.trace.release()
		sent, err := receive(r, body, project)
		_ = body.close()
		// Release the decompressor before any queue wait.
		if err == nil && body.trace.size > 0 {
			var kept int64
			for _, item := range sent.events {
				if item.kind != "transaction" && item.kind != "span" {
					kept += int64(cap(item.data))
				}
			}
			_ = claimed.set(kept)
		}
		s.outcomes.add(sent.project.id, counts{lost: body.transactions, discardedSpans: body.spans})
		if sent.project.id != 0 {
			project = sent.project
		}
		if err != nil {
			if body.hasLogs {
				s.outcomes.record(project.id, body.discarded, 0, 0)
			} else if body.trace.size > 0 {
				s.outcomes.add(project.id, counts{discarded: body.discarded, refusedSpans: 1})
			} else {
				s.outcomes.record(project.id, body.discarded, 1, 0)
			}
			return explain(w, err)
		}
		// The events are complete. A browser often closes its page now, and they
		// must not be lost.
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 30*time.Second)
		defer cancel()
		id, err := s.save(ctx, sent)
		var logErr error
		if body.hasLogs || body.logItems+body.logBytes > 0 {
			logErr = s.saveLogs(ctx, project, sent.events, body.logItems, body.logBytes)
		}
		if err != nil {
			var limited *transactionLimit
			if errors.As(err, &limited) || len(sent.events) == 1 && (sent.events[0].kind == "transaction" || sent.events[0].kind == "span") {
				if limited != nil {
					s.outcomes.add(project.id, counts{refusedSpans: limited.quantity})
				}
				if limited != nil && limited.category == "transaction" || limited == nil && sent.events[0].kind == "transaction" {
					s.outcomes.performance(project.id, 0, 1, 0)
				}
				s.outcomes.record(project.id, body.discarded, 0, 0)
			} else {
				s.outcomes.record(project.id, body.discarded, 1, 0)
			}
		} else {
			s.outcomes.record(project.id, body.discarded, 0, 0)
		}
		// Keep both categories' backoff headers. A storage failure must
		// still request a retry even when a sibling was permanently invalid.
		if logErr != nil {
			response := explain(w, logErr)
			var refusal *logLimit
			if err == nil || !errors.As(logErr, &refusal) {
				return response
			}
		}
		if err != nil {
			return explain(w, err)
		}
		if id == "" {
			return httpapi.Write(w, http.StatusOK, struct{}{})
		}
		return httpapi.Write(w, http.StatusOK, map[string]string{"id": id})
	})
}

// explain changes an error into the answer for the SDK.
func explain(w http.ResponseWriter, err error) error {
	var limit *events.Limit
	if errors.As(err, &limit) {
		seconds := strconv.Itoa(max(1, int(math.Ceil(time.Until(limit.Resets).Seconds()))))
		w.Header().Set("Retry-After", seconds)
		category := "default;error;security"
		var log *logLimit
		if errors.As(err, &log) {
			category = log.category
		}
		var transaction *transactionLimit
		if errors.As(err, &transaction) {
			category = transaction.category
		}
		value := seconds + ":" + category + ":" + limit.Scope + ":" + limit.Scope + "_quota"
		if previous := w.Header().Get("X-Sentry-Rate-Limits"); previous != "" {
			value = previous + "," + value
		}
		w.Header().Set("X-Sentry-Rate-Limits", value)
		name := map[string]string{"key": "DSN", "project": "Project", "organization": "Organization"}[limit.Scope]
		return httpapi.Fail(429, name+" event limit reached until "+limit.Resets.UTC().Format(time.RFC3339)+". Change limits on Usage")
	}
	var known *httpapi.Error
	switch {
	case errors.As(err, &known):
		return err
	case errors.Is(err, errTooLarge):
		return httpapi.Fail(http.StatusRequestEntityTooLarge, "The event is larger than 1 MB, or the request is larger than 200 MB after decompression")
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
func (s *Service) authorize(r *http.Request, text string) (destination, error) {
	project, err := strconv.ParseInt(r.PathValue("project"), 10, 64)
	if err != nil {
		return destination{}, errDenied
	}
	key, ok := parseID(text)
	if !ok {
		return destination{}, errDenied
	}
	dest := destination{id: project}
	err = s.db.QueryRow(r.Context(), `select p.privacy, o.monthly_events is not null,
		case when k.rate_limit is not null or o.monthly_events is not null then k.id else 0 end
		from project_keys k join active_projects p on p.id = k.project_id join organizations o on o.id=p.organization_id
		where public_key = $1 and project_id = $2`, key, project).Scan(&dest.rules, &dest.monthly, &dest.key)
	if errors.Is(err, pgx.ErrNoRows) {
		return destination{}, errDenied
	}
	return dest, err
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

// envelope reads the current format. An SDK can put its key into the body, and
// the server checks the key before it reads more.
func (s *Service) envelope(r *http.Request, b *body, project destination) (upload, error) {
	first, err := readHeader(b)
	if errors.Is(err, errEnvelope) {
		return upload{}, httpapi.Fail(http.StatusBadRequest, "The envelope header is not valid")
	}
	if err != nil {
		return upload{}, err
	}
	if project.id == 0 {
		if project, err = s.authorize(r, first.Key); err != nil {
			return upload{}, err
		}
	}
	events, err := readEvents(b)
	return upload{project: project, id: first.EventID, sampled: first.Sampled, events: events}, err
}

// legacy is the older endpoint. Its body is one event.
func (s *Service) legacy(_ *http.Request, b *body, project destination) (upload, error) {
	if project.id == 0 {
		return upload{}, errDenied
	}
	event, err := b.take(rest, maxEvent)
	return upload{project: project, events: []item{{kind: "event", data: event}}}, err
}

// save stores the events and returns the ID for the answer.
func (s *Service) save(ctx context.Context, sent upload) (string, error) {
	id := sent.id
	var invalid error
	var limited *events.Limit
	for _, event := range sent.events {
		if event.kind == "transaction" || event.kind == "span" || event.kind == "log" || event.kind == "otel_log" {
			continue
		}
		if event.kind == "check_in" {
			var msg uptime.CheckIn
			if json.Unmarshal(event.data,&msg) == nil {
				if err := s.Monitors.Report(ctx,sent.project.id,msg); err != nil { return "",err }
			}
			continue
		}
		if event.kind != "event" {
			report, err := parseReport(event, sent.id)
			if err != nil {
				// An unrelated malformed report must not cause an SDK to retry a stored error.
				if len(sent.events) == 1 {
					return "", err
				}
				continue
			}
			if err := s.saveReport(ctx, sent.project, report, false); err != nil {
				// A rejected answer must not discard later errors. A storage
				// failure still asks the SDK to retry the entire envelope.
				var refusal *httpapi.Error
				if !errors.As(err, &refusal) || refusal.Status >= 500 {
					return "", err
				}
				invalid = err
			}
			continue
		}
		added, err := s.add(ctx, sent.project, event.data, sent.id)
		var limit *events.Limit
		if errors.As(err, &limit) {
			if limited == nil || limit.Resets.After(limited.Resets) {
				limited = limit
			}
			continue
		}
		if errors.Is(err, errEvent) {
			// The other events can still be good.
			invalid = err
			continue
		}
		if err != nil {
			return "", err
		}
		id = added
	}
	// Process performance items last even when the SDK put them first.
	for _, event := range sent.events {
		if event.kind != "transaction" && event.kind != "span" {
			continue
		}
		added, err := s.transaction(ctx, sent.project, event, sent.id, sent.sampled)
		if err != nil {
			if errors.Is(err, errEvent) && len(sent.events) > 1 {
				continue
			}
			return id, err
		}
		if id == "" {
			id = added
		}
	}
	if limited != nil {
		return id, limited
	}
	return id, invalid
}

func (s *Service) add(ctx context.Context, project destination, payload []byte, envelopeID string) (string, error) {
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
	originals := s.maps.Resolve(ctx, project.id, &event)
	payload, summary, err := prepare(payload, &event, originals, project.rules)
	if err != nil {
		return "", errEvent
	}
	release := string(event.Release)
	if !releases.ValidVersion(release) {
		release = ""
	}
	return hex.EncodeToString(id[:]), s.store.Add(ctx, events.Event{
		TraceID: event.TraceID(), EventTime: event.Timestamp.Time,
		KeyID: project.key, ProjectID: project.id, ID: id, JSON: payload, Summary: summary, Tags: event.SearchTags(), Originals: originals, Release: release, Since: event.Since(time.Now()),
	})
}

// Compute both grouping digests in memory with the same inputs as before.
// Derive every display and search field from the filtered event.
func prepare(data []byte, event *events.Payload, originals events.Originals, rules privacy.Settings) ([]byte, events.Summary, error) {
	event.Apply(originals)
	group := event.Summary()
	if !rules.Enabled() {
		return data, group, nil
	}
	filtered := rules.Event(data)
	if len(originals) == 0 && bytes.Equal(filtered, data) {
		return data, group, nil
	}
	clean, err := events.Read(filtered)
	if err != nil {
		return nil, events.Summary{}, err
	}
	for _, stack := range originals {
		for i, frame := range stack {
			frame.File = rules.Text("filename", frame.File)
			// Source lines and function names are code, not request fields.
			frame.Problem = rules.Text("problem", frame.Problem)
			stack[i] = frame
		}
	}
	clean.Apply(originals)
	*event = clean
	summary := clean.Summary()
	summary.Fingerprint, summary.System, summary.Variants = group.Fingerprint, group.System, group.Variants
	return filtered, summary, nil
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

func preflight(w http.ResponseWriter, r *http.Request) bool {
	header := w.Header()
	header.Set("Access-Control-Allow-Origin", "*")
	header.Set("Access-Control-Expose-Headers", "Retry-After, X-Sentry-Error, X-Sentry-Rate-Limits")
	if r.Method == http.MethodOptions {
		header.Set("Access-Control-Allow-Methods", "POST")
		header.Set("Access-Control-Allow-Headers", "Authorization, Baggage, Content-Encoding, Content-Type, Sentry-Trace, X-Requested-With, X-Sentry-Auth")
		header.Set("Access-Control-Max-Age", "3600")
		w.WriteHeader(http.StatusNoContent)
		return true
	}
	return false
}
