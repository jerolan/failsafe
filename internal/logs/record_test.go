package logs_test

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"

	"github.com/jerolan/failsafe/internal/logs"
	"github.com/jerolan/failsafe/internal/privacy"
)

const sdk = `{"timestamp":1700000000.000000001,"trace_id":"0123456789abcdef0123456789abcdef","level":"error","body":"é","attributes":{"id":{"type":"integer","value":9223372036854775807},"password":{"type":"string","value":"canary"}}}`

func TestRecord(t *testing.T) {
	r, ok := logs.Parse([]byte(sdk), privacy.Settings{DataScrubber: true, DataScrubberDefaults: true})
	if !ok || r.EventNS != 1700000000000000001 || r.Bytes != 26 || r.Severity != 17 || !bytes.Contains(r.Attributes, []byte("9223372036854775807")) || bytes.Contains(r.Attributes, []byte("canary")) {
		t.Fatalf("record: %+v %s", r, r.Attributes)
	}
	for _, bad := range []string{"9223372036854775808", "true", "null", `"1"`, `[1,false]`} {
		if _, ok := logs.Parse([]byte(strings.Replace(sdk, "9223372036854775807", bad, 1)), privacy.Settings{}); ok {
			t.Errorf("accepted integer %s", bad)
		}
	}
}

func FuzzRecord(f *testing.F) {
	f.Add([]byte(sdk))
	f.Add([]byte(strings.Replace(sdk, `"integer","value":9223372036854775807`, `"double","value":1e-99999`, 1)))
	f.Add([]byte(`{"timeUnixNano":"123","body":{"stringValue":"Hello"},"attributes":[{"key":"count","value":{"doubleValue":0e-99999}}]}`))
	f.Add([]byte(`{"timeUnixNano":"123","body":{"stringValue":"Hello"}}`))
	f.Add([]byte(`{"time_unix_nano":"123","body":{"array_value":{"values":[{"bool_value":false}]}},"attributes":{"labels":["a","b"]}}`))
	f.Add([]byte(`{"timeUnixNano":"123"}`))
	f.Fuzz(func(t *testing.T, data []byte) {
		r, ok := logs.Parse(data, privacy.Settings{ScrubEmails: true})
		if !ok {
			r, ok = logs.Legacy(data, privacy.Settings{ScrubEmails: true})
		}
		if ok && (!json.Valid(r.Attributes) || r.Bytes < 1 || r.Bytes > 2<<20 || strings.ContainsRune(r.Body, 0)) {
			t.Fatalf("unusable record: %+v", r)
		}
	})
}

func TestGoTimestamp(t *testing.T) {
	data := strings.Replace(sdk, "1700000000.000000001", `"2023-11-14T16:13:20.000000001-06:00"`, 1)
	r, ok := logs.Parse([]byte(data), privacy.Settings{})
	if !ok || r.EventNS != 1700000000000000001 {
		t.Fatalf("Go timestamp: %d", r.EventNS)
	}
}

func TestLegacy(t *testing.T) {
	data := `{"timeUnixNano":"1700000000000000001","body":{"stringValue":"Retry"},"severityNumber":14,"attributes":[{"key":"service.name","value":{"stringValue":"worker"}},{"key":"id","value":{"intValue":"9223372036854775807"}}]}`
	r, ok := logs.Legacy([]byte(data), privacy.Settings{})
	if !ok || r.EventNS != 1700000000000000001 || r.Trace != "" || r.Severity != 14 || r.Body != "Retry" || r.Service != "worker" || !bytes.Contains(r.Attributes, []byte(`"value":9223372036854775807`)) {
		t.Fatalf("legacy log: %+v %s", r, r.Attributes)
	}
}

func TestCanonicalSizeLimit(t *testing.T) {
	for _, n := range []int{2 << 20, 2<<20 + 1} {
		data := `{"timestamp":1700000000,"trace_id":"0123456789abcdef0123456789abcdef","level":"warn","body":"` + strings.Repeat("x", n) + `"}`
		_, ok := logs.Parse([]byte(data), privacy.Settings{})
		if ok != (n == 2<<20) {
			t.Fatalf("size %d, accepted %v", n, ok)
		}
	}
}
