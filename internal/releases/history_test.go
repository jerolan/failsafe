package releases

import (
	"encoding/json"
	"strings"
	"testing"
)

func FuzzBounded(f *testing.F) {
	f.Add(`null`)
	f.Add(`[]`)
	f.Add(`[{"id":"a","patch_set":[{"path":"index.js","type":"M"}]}]`)
	f.Add(`[` + strings.Repeat(`{},`, 1000) + `{}]`)
	f.Fuzz(func(t *testing.T, data string) {
		var values bounded[commit]
		if json.Unmarshal([]byte(data), &values) != nil {
			return
		}
		var raw []json.RawMessage
		if json.Unmarshal([]byte(data), &raw) != nil || len(values) != len(raw) || len(values) > 1000 || (values == nil) != (raw == nil) {
			t.Fatal("unexpected commit list")
		}
	})
}
