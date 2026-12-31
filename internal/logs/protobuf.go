package logs

import (
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"math"
	"strconv"
	"unicode/utf8"
)

// Only the OTLP logs tree is needed. Read lengths as views into the bounded
// request, and count fields before allocating repeated values. Unknown fields
// are skipped without interpreting their contents.
type protoField struct {
	name string
	kind string
	many bool
}

var schema = map[string]map[uint64]protoField{
	"export": {1: {"resourceLogs", "resourceLogs", true}},
	"resourceLogs": {1: {"resource", "resource", false}, 2: {"scopeLogs", "scopeLogs", true}},
	"resource": {1: {"attributes", "pair", true}},
	"scopeLogs": {1: {"scope", "scope", false}, 2: {"logRecords", "record", true}},
	"scope": {1: {"name", "string", false}, 2: {"version", "string", false}, 3: {"attributes", "pair", true}},
	"record": {
		1: {"timeUnixNano", "time", false}, 2: {"severityNumber", "int", false}, 3: {"severityText", "string", false},
		5: {"body", "value", false}, 6: {"attributes", "pair", true}, 9: {"traceId", "id", false},
		10: {"spanId", "id", false}, 11: {"observedTimeUnixNano", "time", false}, 12: {"eventName", "string", false},
	},
	"pair": {1: {"key", "string", false}, 2: {"value", "value", false}},
	"value": {
		1: {"stringValue", "string", false}, 2: {"boolValue", "bool", false}, 3: {"intValue", "int", false},
		4: {"doubleValue", "double", false}, 5: {"arrayValue", "array", false}, 6: {"kvlistValue", "list", false}, 7: {"bytesValue", "bytes", false},
	},
	"array": {1: {"values", "value", true}},
	"list": {1: {"values", "pair", true}},
}

type protoBudget struct{ fields, records int }

func (p *protoBudget) decode(data []byte, kind string, depth int) (map[string]any, error) {
	if depth > 24 {
		return nil, ErrExportSize
	}
	out := make(map[string]any)
	for len(data) > 0 {
		p.fields++
		tag, n := binary.Uvarint(data)
		if n <= 0 || tag < 8 || tag > math.MaxUint32 {
			return nil, errExport
		}
		field := schema[kind][tag>>3]
		if field.kind == "record" {
			p.records++
		}
		if p.fields > 65536 || p.records > 10000 {
			return nil, ErrExportSize
		}
		data = data[n:]
		var num uint64
		var raw []byte
		wire := tag & 7
		switch wire {
		case 0, 2:
			num, n = binary.Uvarint(data)
			if n <= 0 {
				return nil, errExport
			}
			data = data[n:]
			if wire == 2 {
				if num > uint64(len(data)) {
					return nil, errExport
				}
				raw, data = data[:num], data[num:]
			}
		case 1:
			if len(data) < 8 {
				return nil, errExport
			}
			num, data = binary.LittleEndian.Uint64(data), data[8:]
		case 5:
			if len(data) < 4 {
				return nil, errExport
			}
			data = data[4:]
		default:
			return nil, errExport
		}
		if field.name == "" {
			continue
		}
		var v any
		want := uint64(2)
		switch field.kind {
		case "time":
			want, v = 1, strconv.FormatUint(num, 10)
		case "double":
			value := math.Float64frombits(num)
			want = 1
			switch {
			case math.IsNaN(value):
				v = "NaN"
			case math.IsInf(value, 1):
				v = "Infinity"
			case math.IsInf(value, -1):
				v = "-Infinity"
			default:
				v = json.Number(strconv.FormatFloat(value, 'g', -1, 64))
			}
		case "int":
			want, v = 0, json.Number(strconv.FormatInt(int64(num), 10))
		case "bool":
			want, v = 0, num != 0
		case "string":
			if !utf8.Valid(raw) {
				return nil, errExport
			}
			v = string(raw)
		case "id":
			v = hex.EncodeToString(raw)
		case "bytes":
			v = raw
		default:
			child, err := p.decode(raw, field.kind, depth+1)
			// A length-delimited child has a known end even if a value
			// inside it is invalid. Preserve its position for rejection.
			switch {
			case err == nil:
				v = child
			case err == errExport && (field.kind == "record" || field.kind == "resource" || field.kind == "scope"):
				v = errExport
			default:
				return nil, err
			}
		}
		if want != wire {
			return nil, errExport
		}
		if field.many {
			values, _ := out[field.name].([]any)
			v = append(values, v)
		}
		out[field.name] = v
	}
	return out, nil
}
