package events

import (
	"cmp"
	"encoding/hex"
	"encoding/json"
	"regexp"
	"strings"
	"time"

	"github.com/jerolan/failsafe/internal/privacy"
)

// Transaction keeps only the fields needed to find and join operations.
// In particular, never persist the request, user, or raw span attributes.
type Transaction struct {
	EventID                  string
	TraceID                  [16]byte
	SpanID, ParentID         []byte
	Name, Op, Method, Status           string
	Environment, Release               string
	Started                            time.Time
	Duration                           float64
}

var healthCheck = regexp.MustCompile(`(?i)health-?check|heartbeat|/(?:health[yZ]?|health_check|_health|\[_health\]|livez?|readyz?|ping|up)/?$|/(?:manage|actuator)/health/`)

func (t Transaction) HealthCheck() bool { return healthCheck.MatchString(t.Name) }

var transactionIdentifier = regexp.MustCompile(`(?i)[^/\\]*(?:[0-9]{2,}|\b[a-f0-9]{32,40}\b|\b[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\b)[^/\\]*`)

func ReadTransaction(data []byte, rules privacy.Settings) (Transaction, bool) {
	var input struct {
		EventID     string `json:"event_id"`
		Start       moment `json:"start_timestamp"`
		End         moment `json:"timestamp"`
		Name        string `json:"transaction"`
		Environment string
		Release     text
		Request     struct{ Method string }
		Info        struct{ Source string } `json:"transaction_info"`
		Contexts    struct {
			Trace struct {
				TraceID  string `json:"trace_id"`
				SpanID   string `json:"span_id"`
				ParentID string `json:"parent_span_id"`
				Op       string
				Status   string
			}
		}
	}
	if json.Unmarshal(data, &input) != nil || input.Start.IsZero() || input.End.Before(input.Start.Time) {
		return Transaction{}, false
	}
	clean := func(key, value string, limit int) string {
		value = rules.Text(key, strings.TrimSpace(strings.ReplaceAll(value, "\x00", "")))
		chars := []rune(value)
		return string(chars[:min(limit, len(chars))])
	}
	name := clean("transaction", input.Name, 200)
	if input.Info.Source == "url" || input.Info.Source == "sanitized" || input.Info.Source == "" && strings.Contains(name, "/") {
		name, _, _ = strings.Cut(name, "?")
		name, _, _ = strings.Cut(name, "#")
		name = transactionIdentifier.ReplaceAllString(name, "*")
	}
	trace := input.Contexts.Trace
	var traceID [16]byte
	span := spanID(trace.SpanID)
	if len(trace.TraceID) != 32 || span == nil {
		return Transaction{}, false
	}
	if _, err := hex.Decode(traceID[:], []byte(trace.TraceID)); err != nil || traceID == [16]byte{} {
		return Transaction{}, false
	}
	return Transaction{
		EventID: input.EventID, TraceID: traceID, SpanID: span, ParentID: spanID(trace.ParentID),
		Started: input.Start.Time, Duration: float64(input.End.UnixMicro()-input.Start.UnixMicro()) / 1000,
		Name: cmp.Or(name, "<unlabeled transaction>"), Op: cmp.Or(clean("op", trace.Op, 128), "default"),
		Status: cmp.Or(clean("status", trace.Status, 64), "unknown"), Method: clean("method", input.Request.Method, 32),
		Environment: clean("environment", input.Environment, 64), Release: clean("release", string(input.Release), 200),
	}, true
}

func spanID(id string) []byte {
	if len(id) == 16 && id != "0000000000000000" {
		if b, err := hex.DecodeString(id); err == nil {
			return b
		}
	}
	return nil
}
