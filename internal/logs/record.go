// Package logs decodes individual SDK records independently of their batch.
package logs

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"strconv"
	"strings"
	"time"

	"github.com/jerolan/failsafe/internal/privacy"
)

type Record struct {
	EventNS     int64
	Severity    int
	Trace       string
	Span        string
	Body        string
	Service     string
	Environment string
	Host        string
	Attributes  json.RawMessage
	Bytes       int
}

type attribute struct {
	Type  string `json:"type"`
	Value any    `json:"value"`
	Unit  string `json:"unit,omitempty"`
}

var levels = map[string]int{"trace": 1, "debug": 5, "info": 9, "warn": 13, "warning": 13, "error": 17, "fatal": 21}

func identifier(s string, length int) bool {
	if len(s) != length || strings.Trim(s, "0") == "" {
		return false
	}
	_, err := hex.DecodeString(s)
	return err == nil
}

func scalar(kind string, v any) (int, bool) {
	switch x := v.(type) {
	case string:
		return len(x), kind == "string" && !strings.ContainsRune(x, 0)
	case bool:
		return 1, kind == "boolean"
	case json.Number:
		if kind == "integer" {
			_, err := x.Int64()
			return 8, err == nil
		}
		// Float64 can silently underflow to zero. PostgreSQL reads the
		// original decimal in jsonb, including its exponent even for zero.
		if kind != "double" || len(x) > 128 {
			return 0, false
		}
		mantissa := string(x)
		if i := strings.IndexAny(mantissa, "eE"); i >= 0 {
			exponent, err := strconv.ParseInt(mantissa[i+1:], 10, 16)
			if err != nil || exponent < -512 || exponent > 512 {
				return 0, false
			}
			mantissa = mantissa[:i]
		}
		value, err := x.Float64()
		return 8, err == nil && (value != 0 || strings.Trim(mantissa, "-0.") == "")
	}
	return 0, false
}

func (a attribute) size() (int, bool) {
	values, array := a.Value.([]any)
	if !array {
		return scalar(a.Type, a.Value)
	}
	kind := strings.TrimSuffix(a.Type, "[]")
	if kind != "integer" && kind != "string" && kind != "boolean" && kind != "double" {
		return 0, false
	}
	n := 0
	for _, v := range values {
		size, valid := scalar(kind, v)
		if !valid {
			return 0, false
		}
		n += size
	}
	return n, true
}

type wireRecord struct {
	Timestamp  json.RawMessage      `json:"timestamp"`
	Trace      string               `json:"trace_id"`
	Span       string               `json:"span_id"`
	Body       *string              `json:"body"`
	Level      string               `json:"level"`
	Severity   int                  `json:"severity_number"`
	Attributes map[string]attribute `json:"attributes"`
}

// Parse counts canonical bytes before scrubbing, as in Relay's relay-ourlogs/src/size.rs.
func Parse(data []byte, settings privacy.Settings) (Record, bool) {
	var input wireRecord
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	if !validRecord(data) || d.Decode(&input) != nil || input.Body == nil || strings.ContainsRune(*input.Body, 0) || !identifier(input.Trace, 32) || input.Span != "" && !identifier(input.Span, 16) {
		return Record{}, false
	}
	ns, ok := timestamp(input.Timestamp)
	if !ok {
		return Record{}, false
	}
	return input.record(ns, settings)
}

func timestamp(raw []byte) (int64, bool) {
	// sentry-go v0.50.1 serializes Log.Timestamp as time.Time.
	if len(raw) > 0 && raw[0] == '"' {
		var t time.Time
		if json.Unmarshal(raw, &t) != nil || !t.After(time.Unix(0, 0)) || t.After(time.Unix(0, 1<<63-1)) {
			return 0, false
		}
		return t.UnixNano(), true
	}
	if len(raw) > 32 || bytes.ContainsAny(raw, "eE") {
		return 0, false
	}
	seconds, ok := new(big.Rat).SetString(string(raw))
	if !ok || seconds.Sign() <= 0 {
		return 0, false
	}
	seconds.Mul(seconds, big.NewRat(1e9, 1))
	ns := new(big.Int).Quo(seconds.Num(), seconds.Denom())
	return ns.Int64(), ns.IsInt64() && ns.Sign() > 0
}

func (input wireRecord) record(ns int64, settings privacy.Settings) (Record, bool) {
	r := Record{EventNS: ns, Trace: strings.ToLower(input.Trace), Span: strings.ToLower(input.Span), Bytes: len(*input.Body)}
	r.Body = settings.Field("body", *input.Body).(string)
	attrs := input.Attributes
	if attrs == nil {
		attrs = make(map[string]attribute)
	}
	for key, a := range attrs {
		n, valid := a.size()
		if !valid || strings.ContainsRune(key, 0) || strings.ContainsRune(a.Unit, 0) {
			return Record{}, false
		}
		r.Bytes += len(key) + n
		a.Value = settings.Field(key, a.Value)
		if _, masked := a.Value.(string); masked {
			a.Type = "string"
		}
		if a.Unit != "" {
			a.Unit = settings.Text(key, a.Unit)
		}
		attrs[key] = a
	}
	r.Bytes = max(1, r.Bytes)
	r.Severity = levels[strings.ToLower(input.Level)]
	if r.Bytes > 2<<20 || r.Severity == 0 {
		return Record{}, false
	}
	if input.Severity == 0 {
		if number, ok := attrs["sentry.severity_number"].Value.(json.Number); ok {
			n, _ := number.Int64()
			input.Severity = int(n)
		}
	}
	if input.Severity >= 1 && input.Severity <= 24 {
		r.Severity = input.Severity
	}
	text := func(keys ...string) string {
		for _, key := range keys {
			if value, ok := attrs[key].Value.(string); ok && value != "" {
				return value
			}
		}
		return ""
	}
	r.Service = text("sentry.service", "service.name")
	r.Environment = text("sentry.environment", "deployment.environment.name")
	r.Host = text("host.name")
	// Keep promoted values within a PostgreSQL B-tree entry, after scrubbing.
	if len(r.Service)+len(r.Environment) > 2000 || strings.ContainsRune(r.Body, 0) {
		return Record{}, false
	}
	var err error
	r.Attributes, err = json.Marshal(attrs)
	return r, err == nil
}

// Matches applies the project filter to individual fields, including array elements.
func (r Record) Matches(match func(string) bool) bool {
	if match(r.Body) {
		return true
	}
	var attrs map[string]attribute
	if json.Unmarshal(r.Attributes, &attrs) != nil {
		return true
	}
	for _, a := range attrs {
		if text, ok := a.Value.(string); ok && match(text) {
			return true
		}
		if values, ok := a.Value.([]any); ok {
			for _, v := range values {
				if text, ok := v.(string); ok && match(text) {
					return true
				}
			}
		}
	}
	return false
}

// Bound expansion before decoding an array of tiny values into interfaces.
// Count structural delimiters only: a long string is still a single value.
func validRecord(data []byte) bool {
	if !json.Valid(data) {
		return false
	}
	const limit = 65536
	if len(data) <= limit {
		return true
	}
	count := 0
	for i := 0; i < len(data); i++ {
		switch data[i] {
		case '"':
			for i++; i < len(data) && data[i] != '"'; i++ {
				if data[i] == '\\' {
					i++
				}
			}
		case ',', '{', '[':
			count++
			if count > limit {
				return false
			}
		}
	}
	return true
}
