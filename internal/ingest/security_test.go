package ingest

import (
	"encoding/json"
	"testing"

	"github.com/jerolan/failsafe/internal/events"
)

func TestSecurity(t *testing.T) {
	data := []byte(`{"csp-report":{"document-uri":"https://shop.example/page","violated-directive":"script-src https://shop.example 'unsafe-inline'","blocked-uri":"self"}}`)
	payload, err := parseCSP(data)
	if err != nil {
		t.Fatal(err)
	}
	event, err := events.Read(payload)
	if err != nil {
		t.Fatal(err)
	}
	s := event.Summary()
	if s.Title != "Blocked unsafe (eval() or inline) 'script'" || s.Culprit != "script-src 'self' 'unsafe-inline'" {
		t.Fatalf("unexpected summary: %+v", s)
	}
}

func FuzzSecurity(f *testing.F) {
	f.Add(`[{"type":"csp-violation","body":{"blockedURL":"data:","effectiveDirective":"img-src"}}]`)
	f.Add(`{"csp-report":{"violated-directive":"style-src"}}`)
	f.Add(`[null,{bad},{}]`)
	f.Fuzz(func(t *testing.T, input string) {
		for _, raw := range splitReports([]byte(input)) {
			if payload, err := parseCSP(raw); err == nil && (!json.Valid(payload) || len(payload) > maxEvent) {
				t.Fatal("invalid event")
			}
		}
	})
}
