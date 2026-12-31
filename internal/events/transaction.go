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

func ReadTransaction(data []byte, rules privacy.Settings) (Transaction, []Span, bool) {
	var input struct {
		Spans       json.RawMessage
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
				Data json.RawMessage
				TraceID  string `json:"trace_id"`
				SpanID   string `json:"span_id"`
				ParentID string `json:"parent_span_id"`
				Op       string
				Status   string
			}
		}
	}
	if json.Unmarshal(data, &input) != nil || input.Start.IsZero() || input.End.Before(input.Start.Time) {
		return Transaction{}, nil, false
	}
	clean := func(key, value string, limit int) string {
		value = rules.Text(key, strings.TrimSpace(strings.ReplaceAll(value, "\x00", "")))
		chars := []rune(value)
		return string(chars[:min(limit, len(chars))])
	}
	name := clean("transaction", input.Name, 200)
	name = transactionName(name, input.Info.Source)
	trace := input.Contexts.Trace
	var traceID [16]byte
	span := spanID(trace.SpanID)
	if len(trace.TraceID) != 32 || span == nil {
		return Transaction{}, nil, false
	}
	if _, err := hex.Decode(traceID[:], []byte(trace.TraceID)); err != nil || traceID == [16]byte{} {
		return Transaction{}, nil, false
	}
	t := Transaction{
		EventID: input.EventID, TraceID: traceID, SpanID: span, ParentID: spanID(trace.ParentID),
		Started: input.Start.Time, Duration: float64(input.End.UnixMicro()-input.Start.UnixMicro()) / 1000,
		Name: cmp.Or(name, "<unlabeled transaction>"), Op: cmp.Or(clean("op", trace.Op, 128), "default"),
		Status: cmp.Or(clean("status", trace.Status, 64), "unknown"), Method: clean("method", input.Request.Method, 32),
		Environment: clean("environment", input.Environment, 64), Release: clean("release", string(input.Release), 200),
	}
	root := Span{Transaction: t, SegmentID: span}
	description := t.Name
	if strings.HasPrefix(strings.ToLower(t.Op), "db") || sqlStart.MatchString(input.Name) {
		description = rules.Text("transaction", input.Name)
	}
	var db struct {
		System string `json:"db.system"`
		Name string `json:"db.system.name"`
	}
	if len(trace.Data) != 0 {
		_ = json.Unmarshal(trace.Data, &db)
	}
	if strings.HasPrefix(t.Op, "db") {
		root.query = &queryFacts{text: input.Name, system: cmp.Or(db.Name, db.System)}
	}
	root.setGroup(description, cmp.Or(db.Name, db.System), "", rules)
	if root.Category == "db" || root.Category == "cache" || sqlStart.MatchString(t.Name) {
		t.Name, root.Name = root.Description, root.Description
	}
	return t, append([]Span{root}, readChildren(input.Spans, &t, rules, 0)...), true
}

func transactionName(name, source string) string {
	if source == "url" || source == "sanitized" || source == "" && strings.Contains(name, "/") {
		name, _, _ = strings.Cut(name, "?")
		name, _, _ = strings.Cut(name, "#")
		name = transactionIdentifier.ReplaceAllString(name, "*")
	}
	return name
}

func spanID(id string) []byte {
	if len(id) == 16 && id != "0000000000000000" {
		if b, err := hex.DecodeString(id); err == nil {
			return b
		}
	}
	return nil
}

func HealthCheckText(text string) bool { return healthCheck.MatchString(text) }
