// Package logs decodes individual SDK records independently of their batch.
package logs

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"math/big"
	"strings"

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
		_, err := x.Float64()
		return 8, kind == "double" && err == nil && len(x) < 128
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

// Parse counts canonical bytes before scrubbing, as in Relay's relay-ourlogs/src/size.rs.
func Parse(data []byte, settings privacy.Settings) (Record, bool) {
	var input struct {
		Timestamp  json.RawMessage      `json:"timestamp"`
		Trace      string               `json:"trace_id"`
		Span       string               `json:"span_id"`
		Body       *string              `json:"body"`
		Level      string               `json:"level"`
		Severity   int                  `json:"severity_number"`
		Attributes map[string]attribute `json:"attributes"`
	}
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	if !json.Valid(data) || d.Decode(&input) != nil || input.Body == nil || strings.ContainsRune(*input.Body, 0) || !identifier(input.Trace, 32) || input.Span != "" && !identifier(input.Span, 16) {
		return Record{}, false
	}
	if len(input.Timestamp) > 32 || bytes.ContainsAny(input.Timestamp, "eE") {
		return Record{}, false
	}
	seconds, ok := new(big.Rat).SetString(string(input.Timestamp))
	if !ok || seconds.Sign() <= 0 {
		return Record{}, false
	}
	seconds.Mul(seconds, big.NewRat(1e9, 1))
	ns := new(big.Int).Quo(seconds.Num(), seconds.Denom())
	if !ns.IsInt64() || ns.Sign() <= 0 {
		return Record{}, false
	}
	r := Record{EventNS: ns.Int64(), Trace: strings.ToLower(input.Trace), Span: strings.ToLower(input.Span), Bytes: len(*input.Body)}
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
		a.Unit = settings.Text(key, a.Unit)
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
	r.Attributes, _ = json.Marshal(attrs)
	return r, true
}
