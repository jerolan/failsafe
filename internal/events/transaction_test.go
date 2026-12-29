package events

import (
	"testing"

	"github.com/jerolan/failsafe/internal/privacy"
)

func FuzzTransaction(f *testing.F) {
	f.Add([]byte(`{"transaction":"/cart/1234","start_timestamp":1,"timestamp":2,"contexts":{"trace":{"trace_id":"1234567890abcdef1234567890abcdef","span_id":"1234567890abcdef"}},"spans":[{}]}`))
	f.Add([]byte(`{"timestamp":"2026-01-01T00:00:00Z","start_timestamp":2}`))
	f.Fuzz(func(t *testing.T, data []byte) {
		if tx, _, ok := ReadTransaction(data, privacy.Settings{ScrubEmails: true}); ok && (tx.Duration < 0 || tx.Name == "") {
			t.Fatal("invalid transaction")
		}
	})
}
