package logs

import (
	"bytes"
	"encoding/json"
	"strconv"
	"strings"

	"github.com/jerolan/failsafe/internal/privacy"
)

// Legacy accepts a single otel_log item, not an OTLP export request.
// GlitchTip 7 apps/event_ingest/schema.py accepts both protobuf and JSON names.
func Legacy(data []byte, settings privacy.Settings) (Record, bool) {
	var fields map[string]any
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	if !validRecord(data) || d.Decode(&fields) != nil {
		return Record{}, false
	}
	get := func(names ...string) string {
		for _, name := range names {
			switch v := fields[name].(type) {
			case string:
				return v
			case json.Number:
				return string(v)
			}
		}
		return ""
	}
	ns, err := strconv.ParseInt(get("timeUnixNano", "time_unix_nano"), 10, 64)
	if err != nil || ns == 0 {
		ns, err = strconv.ParseInt(get("observedTimeUnixNano", "observed_time_unix_nano"), 10, 64)
	}
	value := legacyValue(fields["body"], settings)
	if err != nil || ns <= 0 || fields["body"] != nil && value.Type == "" {
		return Record{}, false
	}
	body := value.message()
	input := wireRecord{Body: &body, Level: strings.ToLower(get("severityText", "severity_text")), Attributes: make(map[string]attribute)}
	input.Severity, _ = strconv.Atoi(get("severityNumber", "severity_number"))
	if levels[input.Level] == 0 {
		input.Level = "info"
	}
	if trace := get("traceId", "trace_id"); identifier(trace, 32) {
		input.Trace = trace
	}
	if span := get("spanId", "span_id"); identifier(span, 16) {
		input.Span = span
	}
	switch attrs := fields["attributes"].(type) {
	case []any:
		for _, raw := range attrs {
			pair, _ := raw.(map[string]any)
			key, ok := pair["key"].(string)
			if !ok {
				return Record{}, false
			}
			input.Attributes[key] = legacyValue(pair["value"], settings)
		}
	case map[string]any:
		for key, raw := range attrs {
			input.Attributes[key] = legacyValue(raw, settings)
		}
	}
	return input.record(ns, settings)
}

// Legacy senders use plain scalars and both spellings of OTLP AnyValue.
// Normalize only wrappers, never user attribute names or string contents.
func legacyWrapper(raw any) any {
	switch v := raw.(type) {
	case string:
		return map[string]any{"stringValue": v}
	case bool:
		return map[string]any{"boolValue": v}
	case json.Number:
		if _, err := v.Int64(); err == nil {
			return map[string]any{"intValue": v}
		}
		return map[string]any{"doubleValue": v}
	case []any:
		return map[string]any{"arrayValue": map[string]any{"values": v}}
	case map[string]any:
		if len(v) != 1 {
			return nil
		}
		for key, value := range v {
			if prefix, ok := strings.CutSuffix(key, "_value"); ok {
				return map[string]any{prefix + "Value": value}
			}
		}
	}
	return raw
}

func legacyValue(raw any, settings privacy.Settings) attribute {
	wrapper, _ := legacyWrapper(raw).(map[string]any)
	array, _ := wrapper["arrayValue"].(map[string]any)
	values, _ := array["values"].([]any)
	for i, element := range values {
		values[i] = legacyWrapper(element)
	}
	a, ok := anyValue(wrapper, settings)
	if !ok {
		return attribute{}
	}
	return a
}

func unwrap(raw any) attribute {
	if text, ok := raw.(string); ok {
		return attribute{Type: "string", Value: text}
	}
	fields, _ := raw.(map[string]any)
	if len(fields) != 1 {
		return attribute{}
	}
	for key, v := range fields {
		switch key {
		case "stringValue", "string_value":
			return attribute{Type: "string", Value: v}
		case "intValue", "int_value":
			if text, ok := v.(string); ok {
				n, err := strconv.ParseInt(text, 10, 64)
				if err != nil {
					return attribute{}
				}
				v = json.Number(strconv.FormatInt(n, 10))
			}
			return attribute{Type: "integer", Value: v}
		case "doubleValue", "double_value":
			return attribute{Type: "double", Value: v}
		case "boolValue", "bool_value":
			return attribute{Type: "boolean", Value: v}
		}
	}
	return attribute{}
}
