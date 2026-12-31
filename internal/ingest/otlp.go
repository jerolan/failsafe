package ingest

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/logs"
)

const exportLimit = 12 << 20

func (s *Service) otlp(signal string) http.Handler {
	return httpapi.Handler(func(w http.ResponseWriter, r *http.Request) error {
		if preflight(w, r) {
			return nil
		}
		media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		text := media == "application/json"
		fail := func(status, code int, message string) error {
			return exportReply(w, text, status, int64(code), message)
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", "OPTIONS, POST")
			return fail(405, 12, "Use POST")
		}
		if signal != "logs" {
			return fail(400, 12, "OTLP "+signal+" are unsupported; send only logs")
		}
		if !text && media != "application/x-protobuf" {
			return fail(415, 3, "Use application/json or application/x-protobuf")
		}
		busy := func(err error) error {
			known := explain(w, err).(*httpapi.Error)
			if known.Status == 429 {
				return fail(429, 8, known.Detail)
			}
			return fail(503, 14, known.Detail)
		}
		dest, err := s.exportProject(r)
		if errors.Is(err, errDenied) {
			return fail(403, 7, errDenied.Error())
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return fail(401, 16, "Provide one valid DSN public key")
		}
		if err != nil {
			return busy(err)
		}
		switch strings.ToLower(r.Header.Get("Content-Encoding")) {
		case "", "identity", "gzip":
		default:
			return fail(415, 3, "Use gzip or identity encoding")
		}
		tooLarge := func() error { return fail(413, 8, logs.ErrExportSize.Error()) }
		if r.ContentLength > exportLimit {
			return tooLarge()
		}
		control := http.NewResponseController(w)
		_ = control.SetReadDeadline(time.Now().Add(uploadTime))
		_ = control.SetWriteDeadline(time.Now().Add(uploadTime + 45*time.Second))
		limited := &io.LimitedReader{R: r.Body, N: exportLimit + 1}
		r.Body = io.NopCloser(limited)
		claimed := &claim{memory: &s.memory}
		defer claimed.release()
		body, err := openBody(r, claimed)
		var data []byte
		if err == nil {
			data, err = body.take(rest, exportLimit)
			_ = body.close()
		}
		if limited.N == 0 || errors.Is(err, errTooLarge) {
			return tooLarge()
		}
		if errors.Is(err, errBusy) {
			return busy(err)
		}
		if err != nil {
			return fail(400, 3, "Cannot read OTLP request")
		}
		// Reserve conversion space before expanding compact values and shared metadata.
		if err := claimed.set(claimed.size + 20<<20); err != nil {
			return busy(err)
		}
		now := time.Now().UTC()
		records, invalid, err := logs.Export(data, text, dest.rules, now.UnixNano())
		if errors.Is(err, logs.ErrExportSize) {
			return tooLarge()
		}
		if err != nil {
			return fail(400, 3, err.Error())
		}
		if len(records)+invalid == 0 {
			return exportReply(w, text, 200, 0, "")
		}
		// Release the decoder reservation before waiting for the group commit.
		var retained int64
		for _, record := range records {
			retained += int64(len(record.Attributes) + len(record.Body) + record.Bytes + 256)
		}
		if err := claimed.set(retained); err != nil {
			return busy(err)
		}
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 30*time.Second)
		defer cancel()
		rejected, err := s.admitLogs(ctx, dest, logWrite{records: records, invalid: int64(invalid)}, now)
		if err != nil {
			return busy(err)
		}
		return exportReply(w, text, 200, rejected, "Invalid, expired or filtered log records")
	})
}

func (s *Service) exportProject(r *http.Request) (destination, error) {
	relay := r.PathValue("project") != ""
	query := r.URL.Query()
	keys := query["sentry_key"]
	if !relay {
		keys = append(keys, query["glitchtip_key"]...)
	}
	for _, name := range []string{"Authorization", "X-Sentry-Auth"} {
		for _, header := range r.Header.Values(name) {
			scheme, value, _ := strings.Cut(strings.TrimSpace(header), " ")
			switch {
			case name == "Authorization" && relay && strings.EqualFold(scheme, "Basic"):
				key, _, _ := r.BasicAuth()
				keys = append(keys, key)
			case name == "Authorization" && !relay && strings.EqualFold(scheme, "Bearer"):
				keys = append(keys, strings.TrimSpace(value))
			case strings.EqualFold(scheme, "Sentry"):
				for field := range strings.SplitSeq(value, ",") {
					k, v, _ := strings.Cut(strings.TrimSpace(field), "=")
					if k == "sentry_key" || !relay && k == "glitchtip_key" {
						keys = append(keys, strings.Trim(v, `"`))
					}
				}
			default:
				return destination{}, pgx.ErrNoRows
			}
		}
	}
	if len(keys) != 1 {
		return destination{}, pgx.ErrNoRows
	}
	if relay {
		return s.authorize(r, keys[0])
	}
	key, ok := parseID(keys[0])
	if !ok {
		return destination{}, pgx.ErrNoRows
	}
	var dest destination
	err := s.db.QueryRow(r.Context(), `select p.id,p.privacy from project_keys k join active_projects p on p.id=k.project_id where k.public_key=$1`, key).Scan(&dest.id, &dest.rules)
	return dest, err
}

// google.rpc.Status and ExportLogsPartialSuccess both use field 1 for a
// varint and field 2 for a message. Only the latter has an outer envelope.
func exportReply(w http.ResponseWriter, text bool, status int, n int64, message string) error {
	if text {
		out := map[string]any{}
		if status != 200 {
			out = map[string]any{"code": n, "message": message}
		} else if n != 0 {
			out["partialSuccess"] = map[string]any{"rejectedLogRecords": strconv.FormatInt(n, 10), "errorMessage": message}
		}
		return httpapi.Write(w, status, out)
	}
	w.Header().Set("Content-Type", "application/x-protobuf")
	w.WriteHeader(status)
	if n != 0 {
		data := binary.AppendUvarint([]byte{8}, uint64(n))
		data = binary.AppendUvarint(append(data, 18), uint64(len(message)))
		data = append(data, message...)
		if status == 200 {
			data = append(binary.AppendUvarint([]byte{10}, uint64(len(data))), data...)
		}
		_, _ = w.Write(data)
	}
	return nil
}
