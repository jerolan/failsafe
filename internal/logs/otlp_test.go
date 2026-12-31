package logs_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/jerolan/failsafe/internal/logs"
	"github.com/jerolan/failsafe/internal/privacy"
)

func FuzzOTLPJSON(f *testing.F) {
	f.Add([]byte(`{"resourceLogs":[{"scopeLogs":[{"logRecords":[{}, {"body":{"intValue":"1"}}]}]}]}`))
	f.Fuzz(func(t *testing.T, b []byte) { checkExport(t, b, true) })
}

func FuzzOTLPBinary(f *testing.F) {
	f.Add([]byte("\x0a\x0a\x12\x08\x12\x06\x2a\x04\x0a\x02ok"))
	f.Fuzz(func(t *testing.T, b []byte) { checkExport(t, b, false) })
}

func checkExport(t *testing.T, b []byte, text bool) {
	records, rejected, err := logs.Export(b, text, privacy.Settings{}, 123)
	if len(records)+rejected > 10000 || err != nil && len(records) != 0 {
		t.Fatal("invalid batch")
	}
	for _, r := range records {
		if !json.Valid(r.Attributes) || r.EventNS <= 0 || len(r.Trace) != 32 || r.Bytes < 1 || r.Bytes > 2<<20 {
			t.Fatal("invalid record")
		}
	}
}

func TestExportFallbacks(t *testing.T) {
	data := []byte(`{"resourceLogs":[{"scopeLogs":[{"logRecords":[
		{"timeUnixNano":"18446744073709551615","observedTimeUnixNano":"99","severityText":"WARNING"},
		{"severityText":"information","traceId":"00000000000000000000000000000000","attributes":[{"key":"sentry.severity_number","value":{"intValue":21}}]},
		{"severityNumber":24,"severityText":"info","body":{"kvlistValue":{"values":[{"key":"password","value":{"stringValue":"canary"}}]}}},
		{"body":{"arrayValue":{"values":[{"intValue":"-1"},{"boolValue":true}]}}},
		{"body":{"stringValue":[1]}},
		{"body":{"bytesValue":"AA=="}}
	]}]}]}`)
	rows, invalid, err := logs.Export(data, true, privacy.Settings{DataScrubber: true, DataScrubberDefaults: true}, 123)
	if err != nil || invalid != 2 || len(rows) != 4 {
		t.Fatalf("%d rows, %d invalid: %v", len(rows), invalid, err)
	}
	if rows[0].Severity != 13 || rows[0].EventNS != 99 || rows[1].Severity != 9 || rows[1].EventNS != 123 || rows[0].Trace == rows[1].Trace {
		t.Fatalf("unexpected fallbacks: %+v", rows[:2])
	}
	if rows[2].Severity != 24 || rows[2].Body != `{"password":"[Filtered]"}` || rows[3].Body != `[-1,true]` {
		t.Fatalf("unexpected bodies: %+v", rows[2:])
	}
}

func TestBoundInheritedMetadata(t *testing.T) {
	data := []byte(`{"resourceLogs":[{"resource":{"attributes":[{"key":"shared","value":{"arrayValue":{"values":[` + strings.Repeat(`{"stringValue":""},`, 1000) + `{}]}}}]},"scopeLogs":[{"logRecords":[` + strings.Repeat(`{},`, 1000) + `{}]}]}]}`)
	if _, _, err := logs.Export(data, true, privacy.Settings{}, 123); err != logs.ErrExportSize {
		t.Fatalf("unbounded empty strings: %v", err)
	}
}
