package logs

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/jerolan/failsafe/internal/privacy"
)

var (
	ErrExportSize = errors.New("OTLP export exceeds the size, record or nesting limit")
	errExport     = errors.New("invalid OTLP log export")
)

// Count structural tokens outside strings before decoding into interfaces.
// LogRecords are elements of arrays at depth six in ExportLogsServiceRequest.
func jsonExport(data []byte) (map[string]any, error) {
	depth, tokens, records := 0, 0, 0
	var repaired []byte
	start := 0
	for i := 0; i < len(data); i++ {
		switch data[i] {
		case '"':
			quote := i
			for i++; i < len(data) && data[i] != '"'; i++ {
				if data[i] == '\\' {
					i++
				}
			}
			// encoding/json silently repairs invalid UTF-8. Replace the
			// entire bad string with one forbidden scalar, so only records
			// inheriting this value are rejected, without expanding each byte.
			if i < len(data) && !utf8.Valid(data[quote:i]) {
				repaired = append(repaired, data[start:quote]...)
				repaired = append(repaired, `"\u0000"`...)
				start = i + 1
			}
		case '[', '{':
			depth++
			tokens++
			if depth == 6 && data[i] == '[' {
				records++
			}
		case ']', '}':
			depth--
		case ',':
			tokens++
			if depth == 6 {
				records++
			}
		}
		if tokens > 65536 || depth > 24 || records > 10000 {
			return nil, ErrExportSize
		}
	}
	if !json.Valid(data) {
		return nil, errExport
	}
	if repaired != nil {
		data = append(repaired, data[start:]...)
	}
	var root map[string]any
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	if d.Decode(&root) != nil || root == nil {
		return nil, errExport
	}
	return root, nil
}

func repeated(v any) ([]any, bool) {
	a, ok := v.([]any)
	return a, ok || v == nil
}

// Export converts both wire representations before applying the SDK admission
// rules. Bound inherited metadata too: a single resource can cover 10,000 logs.
func Export(data []byte, text bool, settings privacy.Settings, now int64) ([]Record, int, error) {
	if len(data) > 12<<20 {
		return nil, 0, ErrExportSize
	}
	var root map[string]any
	var err error
	if text {
		root, err = jsonExport(data)
	} else {
		root, err = new(protoBudget).decode(data, "export", 0)
	}
	if err != nil {
		return nil, 0, err
	}
	resources, ok := repeated(root["resourceLogs"])
	if !ok {
		return nil, 0, errExport
	}
	var records []Record
	var rejected, expansion int
	for _, raw := range resources {
		group, ok := raw.(map[string]any)
		scopes, valid := repeated(group["scopeLogs"])
		if !ok || !valid {
			return nil, 0, errExport
		}
		base := map[string]attribute{"sentry.origin": stringAttr("auto.otlp.logs")}
		if group["resource"] != nil {
			resource, ok := group["resource"].(map[string]any)
			if !ok || !addAttrs(base, resource["attributes"], "resource.", settings) {
				base = nil
			}
		}
		cost := attrCost(base)
		for _, raw := range scopes {
			batch, ok := raw.(map[string]any)
			rows, valid := repeated(batch["logRecords"])
			if !ok || !valid {
				return nil, 0, errExport
			}
			if len(rows) == 0 {
				continue
			}
			expansion += cost * len(rows)
			if expansion > 16<<20 {
				return nil, 0, ErrExportSize
			}
			attrs := maps.Clone(base)
			if attrs != nil && batch["scope"] != nil {
				scope, ok := batch["scope"].(map[string]any)
				if !ok || !addAttrs(attrs, scope["attributes"], "instrumentation.", settings) {
					attrs = nil
				} else {
					for _, key := range []string{"name", "version"} {
						v, _ := scope[key].(string)
						attrs["instrumentation."+key] = stringAttr(v)
					}
				}
			}
			expansion += (attrCost(attrs) - cost) * len(rows)
			if expansion > 16<<20 {
				return nil, 0, ErrExportSize
			}
			for _, raw := range rows {
				fields, _ := raw.(map[string]any)
				r, ok := convert(fields, attrs, settings, now)
				if !ok {
					rejected++
					continue
				}
				records = append(records, r)
			}
		}
	}
	return records, rejected, nil
}

func attrCost(attrs map[string]attribute) int {
	cost := 0
	for key, a := range attrs {
		// Canonical bytes omit empty array elements and JSON escaping.
		// Count the representation retained for the database as well.
		encoded, _ := json.Marshal(a)
		cost += len(key) + len(encoded) + 96
		if values, ok := a.Value.([]any); ok {
			cost += len(values) * 16
		}
	}
	return cost
}

func stringAttr(s string) attribute { return attribute{Type: "string", Value: s} }

func addAttrs(dst map[string]attribute, raw any, prefix string, settings privacy.Settings) bool {
	pairs, ok := repeated(raw)
	if !ok {
		return false
	}
	for _, item := range pairs {
		pair, _ := item.(map[string]any)
		key, ok := pair["key"].(string)
		a, valid := anyValue(pair["value"], settings)
		if !ok || !valid || strings.ContainsRune(key, 0) {
			return false
		}
		if a.Type == "" {
			continue
		}
		// Also check the original field name for exact privacy rules.
		if prefix != "" && settings.Enabled() {
			if masked := settings.Text(key, ""); masked != "" {
				a = stringAttr(masked)
			}
		}
		dst[prefix+key] = a
		if prefix == "resource." {
			switch key {
			case "service.name", "deployment.environment.name", "host.name":
				dst[key] = a
			case "telemetry.sdk.language":
				if lang, ok := a.Value.(string); ok {
					if alias := map[string]string{"dotnet": "csharp", "nodejs": "node", "js": "javascript", "webjs": "javascript"}[lang]; alias != "" {
						lang = alias
					}
					dst["sentry.platform"] = stringAttr(lang)
				}
			}
		}
	}
	return true
}

func anyValue(raw any, settings privacy.Settings) (attribute, bool) {
	fields, ok := raw.(map[string]any)
	if !ok && raw != nil {
		return attribute{}, false
	}
	var a attribute
	for key, v := range fields {
		var next attribute
		switch key {
		case "doubleValue":
			// Relay can carry nonfinite doubles through its protobuf store.
			// PostgreSQL JSONB needs the proto3 text spelling instead.
			switch v {
			case "NaN", "Infinity", "-Infinity":
				next = stringAttr(v.(string))
			default:
				number, ok := v.(json.Number)
				if !ok {
					return attribute{}, false
				}
				next = attribute{Type: "double", Value: number}
			}
		case "bytesValue":
			b, ok := v.([]byte)
			if !ok {
				s, valid := v.(string)
				var err error
				b, err = base64.StdEncoding.DecodeString(s)
				if !valid || err != nil {
					return attribute{}, false
				}
			}
			if !utf8.Valid(b) {
				continue
			}
			next = stringAttr(string(b))
		case "arrayValue", "kvlistValue":
			var valid bool
			next, valid = compoundValue(key, v, settings)
			if !valid {
				return attribute{}, false
			}
		default:
			if key != "intValue" && key != "boolValue" && key != "stringValue" {
				continue
			}
			if _, array := v.([]any); array {
				return attribute{}, false
			}
			next = unwrap(map[string]any{key: v})
			if next.Type == "" {
				return attribute{}, false
			}
		}
		if _, valid := next.size(); !valid || a.Type != "" {
			return attribute{}, false
		}
		a = next
	}
	return a, true
}

func (body attribute) message() string {
	if _, array := body.Value.([]any); array {
		encoded, _ := json.Marshal(body.Value)
		return string(encoded)
	}
	if body.Value == nil {
		return ""
	}
	return fmt.Sprint(body.Value)
}

func convert(fields map[string]any, base map[string]attribute, settings privacy.Settings, now int64) (Record, bool) {
	if fields == nil || base == nil {
		return Record{}, false
	}
	ns := now
	for _, key := range []string{"timeUnixNano", "observedTimeUnixNano"} {
		if value := fields[key]; value != nil {
			n, err := strconv.ParseUint(fmt.Sprint(value), 10, 64)
			if err != nil {
				return Record{}, false
			}
			if n > 0 && n < 1<<63 {
				ns = int64(n)
				break
			}
		}
	}
	body, ok := anyValue(fields["body"], settings)
	if !ok {
		return Record{}, false
	}
	message := body.message()
	in := wireRecord{Body: &message, Attributes: maps.Clone(base), Level: "info"}
	// Field scrubs arrays in place. Keep inherited values pristine for siblings.
	if settings.Enabled() {
		for key, a := range in.Attributes {
			if values, ok := a.Value.([]any); ok {
				a.Value = slices.Clone(values)
				in.Attributes[key] = a
			}
		}
	}
	if name, _ := fields["eventName"].(string); name != "" {
		in.Attributes["event.name"] = stringAttr(name)
	}
	if !addAttrs(in.Attributes, fields["attributes"], "", settings) {
		return Record{}, false
	}
	in.Trace, _ = fields["traceId"].(string)
	if !identifier(in.Trace, 32) {
		var id [16]byte
		rand.Read(id[:])
		in.Trace = hex.EncodeToString(id[:])
	}
	if span, _ := fields["spanId"].(string); identifier(span, 16) {
		in.Span = span
	}
	if v := fields["severityNumber"]; v != nil {
		number, ok := v.(json.Number)
		n, err := number.Int64()
		if !ok || err != nil {
			return Record{}, false
		}
		if n >= 1 && n <= 24 {
			in.Severity = int(n)
		}
	}
	if in.Severity == 0 {
		text, _ := fields["severityText"].(string)
		in.Severity = levels[strings.ToLower(text)]
		if in.Severity == 0 {
			in.Severity = levels["info"]
		}
	}
	return in.record(ns, settings)
}

func compoundValue(key string, v any, settings privacy.Settings) (attribute, bool) {
	container, ok := v.(map[string]any)
	values, valid := repeated(container["values"])
	if !ok || !valid {
		return attribute{}, false
	}
	list := []any{}
	obj := map[string]any{}
	kind := ""
	for _, element := range values {
		var name string
		if key == "kvlistValue" {
			pair, _ := element.(map[string]any)
			name, ok = pair["key"].(string)
			if !ok {
				return attribute{}, false
			}
			element = pair["value"]
		}
		// Relay drops nested compound values.
		child, _ := element.(map[string]any)
		_, array := child["arrayValue"]
		_, listValue := child["kvlistValue"]
		if array || listValue {
			continue
		}
		part, valid := anyValue(element, settings)
		if !valid {
			return attribute{}, false
		}
		if part.Type == "" {
			continue
		}
		if key == "kvlistValue" {
			obj[name] = settings.Field(name, part.Value)
		} else {
			if kind == "" {
				kind = part.Type
			} else if kind != part.Type {
				kind = "mixed"
			}
			list = append(list, part.Value)
		}
	}
	if key == "arrayValue" && kind != "mixed" && kind != "" {
		return attribute{Type: kind + "[]", Value: list}, true
	} else {
		var compound any = list
		if key == "kvlistValue" {
			compound = obj
		}
		b, _ := json.Marshal(compound)
		return stringAttr(string(b)), true
	}
}
