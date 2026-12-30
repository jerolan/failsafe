package events

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jerolan/failsafe/internal/queryproblem"
)

type queryFacts struct {
	text, system string
	cached bool
}

func cached(v json.RawMessage) bool {
	return string(v) == "true" || strings.EqualFold(string(v), `"true"`) || string(v) == "1"
}

func (w wireSpan) queryFacts(text, system string) *queryFacts {
	var tags struct{ Cached json.RawMessage }
	if len(w.Tags) != 0 {
		_ = json.Unmarshal(w.Tags, &tags)
	}
	f := &queryFacts{text: text, system: strings.ToLower(system), cached: cached(tags.Cached) || cached(w.Data["cached"])}
	if w.Attributes != nil {
		var flag struct{ Value json.RawMessage }
		if json.Unmarshal(w.Attributes["cached"], &flag) == nil {
			f.cached = cached(flag.Value)
		}
		// Attribute filtering can collapse two different literal values.
		for _, k := range []string{"sentry.description", "db.query.text", "db.statement"} {
			var raw struct{ Value string }
			if json.Unmarshal(w.Attributes[k], &raw) == nil && raw.Value != "" {
				f.text = raw.Value
				break
			}
		}
	}
	return f
}

func timedSpan(s Span, origin time.Time) queryproblem.Span {
	start := s.Started.Sub(origin)
	return queryproblem.Span{ID: hex.EncodeToString(s.SpanID), Parent: hex.EncodeToString(s.ParentID),
		Start: start, End: start + time.Duration(s.Duration*1000+0.5)*time.Microsecond,
		Op: s.Op, Description: s.Description, Hash: string(s.Group)}
}

// DetectQueries consumes transient SDK facts before the observation is queued.
func DetectQueries(spans []Span) []queryproblem.Finding {
	hasDB := false
	for i := range spans {
		if strings.HasPrefix(spans[i].Op, "db") {
			hasDB = true
			break
		}
	}
	if !hasDB {
		for i := range spans { spans[i].query = nil }
		return nil
	}
	input := make([]queryproblem.Span, len(spans))
	for i, s := range spans {
		p := timedSpan(s, spans[0].Started)
		if f := s.query; f != nil {
			p.Cached, p.System, p.Description = f.cached, f.system, f.text
			p.Hash = p.Op + "\x00" + f.text
			spans[i].query = nil
		}
		input[i] = p
	}
	return queryproblem.Detect(input[0].ID, input)
}

// StreamFacts stores only classification bits and a 96-bit equality token.
// Scope equality to a trace: identical SQL in another trace is unlinkable.
func (store *Store) StreamFacts(s *Span) []byte {
	f := s.query
	s.query = nil
	if f == nil || !strings.HasPrefix(s.Op, "db") {
		return nil
	}
	flags := byte(queryproblem.Span{Description: f.text, System: f.system, Cached: f.cached}.Classify())
	if strings.TrimSpace(f.text) == "" {
		return []byte{flags}
	}
	mac := hmac.New(sha256.New, store.detectorKey)
	mac.Write(s.TraceID[:])
	mac.Write([]byte(f.text))
	return mac.Sum([]byte{flags})[:13]
}

func streamQuery(p *queryproblem.Span, facts []byte) {
	if len(facts) == 0 {
		// Older receivers never captured comparison facts.
		if strings.HasPrefix(p.Op, "db") {
			p.Op = "unknown"
		}
		return
	}
	p.Description = hex.EncodeToString(facts[1:])
	p.Hash = p.Op + "\x00" + p.Description
	p.Recorded = queryproblem.Flags(facts[0])
}

func SegmentSpans(rows pgx.Rows) ([]queryproblem.Span, error) {
	var origin time.Time
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (queryproblem.Span, error) {
		var s Span
		var facts []byte
		err := row.Scan(&s.SpanID, &s.ParentID, &s.Op, &s.Description, &s.Started, &s.Duration, &facts)
		if origin.IsZero() { origin = s.Started }
		p := timedSpan(s, origin)
		streamQuery(&p, facts)
		return p, err
	})
}
