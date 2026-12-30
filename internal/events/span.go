package events

import (
	"bytes"
	"cmp"
	"crypto/md5" // Relay's span group identifier, not a security boundary.
	"encoding/hex"
	"encoding/json"
	"strings"

	"github.com/jerolan/failsafe/internal/privacy"
)

// Only segment roots use the transaction summary fields. Attributes are
// inputs to normalization; no arbitrary keys or values leave this package.
type Span struct {
	Transaction
	SegmentID []byte
	Filtered bool
	Category, Description string
	Group []byte
	query *queryFacts
}

type wireSpan struct {
	Trace string `json:"trace_id"`
	ID string `json:"span_id"`
	Parent string `json:"parent_span_id"`
	Root bool `json:"is_segment"`
	Start moment `json:"start_timestamp"`
	End moment `json:"end_timestamp"`
	Timestamp moment `json:"timestamp"`
	Name, Status, Op, Description string
	Tags json.RawMessage
	Attributes, Data map[string]json.RawMessage
}

func ReadSpans(data []byte, rules privacy.Settings, count int) []Span {
	var container struct{ Items json.RawMessage }
	if json.Unmarshal(data, &container) != nil || !withinSpanBudget(data) {
		return nil
	}
	return readChildren(container.Items, nil, rules, count)
}

// Count JSON values and keys like Relay's deserialization budget. The
// container is already valid JSON. Small inputs cannot reach the limit.
func withinSpanBudget(data []byte) bool {
	const limit = 3_000_000
	if len(data) <= limit {
		return true
	}
	values := 0
	for i := 0; i < len(data); i++ {
		switch data[i] {
		case ' ', '\t', '\n', '\r', ',', ':', '}', ']':
			continue
		case '{', '[':
		case '"':
			for i++; i < len(data) && data[i] != '"'; i++ {
				if data[i] == '\\' {
					i++
				}
			}
		default:
			for i+1 < len(data) && data[i+1] != ',' && data[i+1] != ']' && data[i+1] != '}' {
				i++
			}
		}
		values++
		if values > limit {
			return false
		}
	}
	return true
}

func readChildren(data []byte, root *Transaction, rules privacy.Settings, count int) []Span {
	dec := json.NewDecoder(bytes.NewReader(data))
	if token, err := dec.Token(); err != nil || token != json.Delim('[') {
		return nil
	}
	var spans []Span
	for dec.More() {
		count--
		var raw json.RawMessage
		if dec.Decode(&raw) != nil {
			return nil
		}
		var w wireSpan
		if len(raw) > 10<<20 || json.Unmarshal(raw, &w) != nil {
			continue
		}
		if s, ok := w.normalize(root, rules); ok {
			spans = append(spans, s)
		}
	}
	if root == nil && count != 0 {
		return nil
	}
	return spans
}

func spanText(rules privacy.Settings, key, value string, limit int) string {
	value = strings.TrimSpace(strings.ReplaceAll(strings.ToValidUTF8(value, ""), "\x00", ""))
	chars := []rune(rules.Text(key, value))
	return string(chars[:min(len(chars), limit)])
}

func (w wireSpan) normalize(root *Transaction, rules privacy.Settings) (Span, bool) {
	var s Span
	s.SpanID, s.ParentID = spanID(w.ID), spanID(w.Parent)
	if root != nil {
		w.End, w.Root = w.Timestamp, false
		w.Trace = cmp.Or(w.Trace, hex.EncodeToString(root.TraceID[:]))
		s.SegmentID = root.SpanID
	}
	if len(w.Trace) != 32 || s.SpanID == nil || w.Start.IsZero() || w.End.Before(w.Start.Time) {
		return Span{}, false
	}
	if _, err := hex.Decode(s.TraceID[:], []byte(w.Trace)); err != nil || s.TraceID == [16]byte{} || root != nil && s.TraceID != root.TraceID {
		return Span{}, false
	}
	attr := func(keys ...string) string {
		for _, key := range keys {
			var value string
			if root != nil {
				if raw := w.Data[key]; raw != nil {
					_ = json.Unmarshal(raw, &value)
				}
			} else if raw := w.Attributes[key]; raw != nil {
				var field struct{ Type, Value string }
				if json.Unmarshal(raw, &field) == nil && field.Type == "string" {
					value = field.Value
				}
			}
			if value != "" {
				return rules.Text(key, value)
			}
		}
		return ""
	}
	if root == nil {
		if w.Status == "" || w.Name == "" {
			return Span{}, false
		}
		s.Filtered = rules.FilterHealthChecks && healthCheck.MatchString(attr("sentry.segment.name"))
		if id := attr("sentry.segment.id"); id != "" {
			s.SegmentID = spanID(id)
			if s.SegmentID == nil {
				return Span{}, false
			}
		}
		w.Op, w.Description = attr("sentry.op"), attr("sentry.description")
	}
	s.Started, s.Duration = w.Start.Time, float64(w.End.UnixMicro()-w.Start.UnixMicro())/1000
	s.Status = "ok"
	if w.Status != "" && w.Status != "ok" {
		s.Status = "error"
	}
	s.Method = spanText(rules, "method", attr("http.request.method", "http.method"), 32)
	system := attr("db.system.name", "db.system")
	if w.Op == "" {
		switch {
		case s.Method != "":
			w.Op = "http"
			if kind := attr("sentry.kind"); kind == "client" || kind == "server" {
				w.Op += "." + kind
			}
		case system != "":
			w.Op = "db"
		case attr("gen_ai.operation.name") != "":
			w.Op = "gen_ai." + attr("gen_ai.operation.name")
		case attr("rpc.service") != "":
			w.Op = "rpc"
		case attr("messaging.system") != "":
			w.Op = "message"
		default:
			w.Op = attr("faas.trigger")
		}
	}
	s.Op = cmp.Or(spanText(rules, "op", w.Op, 128), "default")
	name := rules.Text("name", w.Name)
	query := attr("db.query.text", "db.statement")
	description := cmp.Or(w.Description, query, name)
	if query != "" && system == "" {
		// A query attribute must never fall through to the generic name
		// scrubber, even if the SDK omitted the database operation.
		system = "unknown"
	}
	if w.Description == "" && attr("sentry.origin") == "manual" {
		description = name
	}
	if w.Description == "" && s.Method != "" && attr("url.full") != "" {
		description = s.Method + " " + attr("url.full")
	}
	if strings.HasPrefix(s.Op, "db") || s.Op == "default" {
		s.query = w.queryFacts(description, system)
	}
	s.setGroup(description, system, attr("sentry.category"), rules)
	if s.Category == "" {
		switch {
		case system != "":
			s.Category = "db"
		case s.Method != "":
			s.Category = "http"
		case attr("ui.component_name") != "":
			s.Category = "ui"
		case attr("resource.render_blocking_status") != "":
			s.Category = "resource"
		case attr("sentry.origin") == "auto.ui.browser.metrics":
			s.Category = "browser"
		}
	}
	if w.Root {
		s.SegmentID = s.SpanID
		s.Name = cmp.Or(attr("sentry.segment.name"), name, "<unlabeled transaction>")
		if system != "" || s.Category == "db" || s.Category == "cache" || sqlStart.MatchString(s.Name) {
			s.Name = s.Description
		}
		s.Name = transactionName(spanText(rules, "transaction", s.Name, 200), attr("sentry.segment.name.source"))
		s.Environment = spanText(rules, "environment", attr("sentry.environment"), 64)
		s.Release = spanText(rules, "release", attr("sentry.release"), 200)
	}
	return s, true
}

func (s *Span) setGroup(text, system, category string, rules privacy.Settings) {
	op := strings.ToLower(s.Op)
	prefix, rest, _ := strings.Cut(op, ".")
	sub, _, _ := strings.Cut(rest, ".")
	switch prefix + "." + sub {
	case "ui.react", "ui.vue", "ui.svelte", "ui.angular", "ui.ember", "ai.pipeline", "function.nextjs", "function.remix", "function.gpc", "function.aws", "function.azure":
		s.Category = prefix + "." + sub
	default:
		switch prefix {
		case "ai", "app", "browser", "cache", "console", "db", "event", "file", "graphql", "grpc", "http", "measure", "middleware", "navigation", "object", "pageload", "queue", "resource", "rpc", "serialize", "subprocess", "template", "topic", "view", "websocket":
			s.Category = prefix
		}
	}
	s.Category = cmp.Or(spanText(rules, "category", category, 64), s.Category)
	if system != "" || s.Category == "db" {
		if !strings.HasPrefix(op, "db") {
			op = "db"
		}
	}
	if strings.EqualFold(system, "redis") {
		op = "cache"
	}
	full := spanDescription(op, text, system, rules)
	digest := md5.Sum([]byte(full))
	// Keep the table and predicates visible when an ORM selects every field.
	// The group still distinguishes the full projections.
	if len(full) > 200 && strings.HasPrefix(full, "SELECT ") {
		if i := strings.Index(full, " FROM "); i > 100 {
			full = "SELECT .." + full[i:]
		}
	}
	chars := []rune(full)
	s.Description = string(chars[:min(200, len(chars))])
	s.Group = digest[:8]
}
