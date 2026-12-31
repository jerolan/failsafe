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
	f.Fuzz(func(t *testing.T, data []byte) {
		r, ok := logs.Parse(data, privacy.Settings{ScrubEmails: true})
		if ok && (!json.Valid(r.Attributes) || r.Bytes < 1 || r.Bytes > 2<<20 || strings.ContainsRune(r.Body, 0)) {
			t.Fatalf("unusable record: %+v", r)
		}
	})
}
