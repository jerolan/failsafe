package events

import (
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/jerolan/failsafe/internal/privacy"
)

func FuzzSpanContainer(f *testing.F) {
	f.Add(`{"items":[{"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","span_id":"bbbbbbbbbbbbbbbb","start_timestamp":1,"end_timestamp":2,"name":"task","status":"ok"}]}`)
	f.Fuzz(func(t *testing.T, data string) {
		for _, s := range ReadSpans([]byte(data), privacy.Settings{}, 1) {
			if s.Duration < 0 || len(s.SpanID) != 8 || s.TraceID == [16]byte{} {
				t.Fatal("invalid span")
			}
		}
	})
}

func FuzzSpanDescription(f *testing.F) {
	f.Add("db", "select * from users where id in (12,34)")
	f.Add("http.client", "GET https://user:password@example.com/order?id=12")
	f.Fuzz(func(t *testing.T, op, text string) {
		s := spanDescription(op, text, privacy.Settings{})
		if strings.ContainsRune(s, 0) || !utf8.ValidString(s) || utf8.RuneCountInString(s) > 200 {
			t.Fatal("invalid description")
		}
	})
}

func TestContainerWorkLimit(t *testing.T) {
	if !withinSpanBudget([]byte(`{"items":["`+strings.Repeat(",", 3000000)+`"]}`)) {
		t.Fatal("punctuation inside a string counted as values")
	}
	if withinSpanBudget([]byte(`{"items":[`+strings.Repeat("1,", 3000000)+`2]}`)) {
		t.Fatal("accepted more than three million values")
	}
}

func TestScrubSpanDescriptions(t *testing.T) {
	for _, tc := range []struct{ op, text, want string }{
		{"db", "select email from users where id in (42, 981)", "SELECT email FROM users WHERE id IN (?)"},
		{"db.sql", "SELECT email FROM users WHERE id IN ('a''b')", "SELECT email FROM users WHERE id IN (?)"},
		{"db", "SELECT $$private$$", "*"},
		{"db", "SELECT 'unclosed", "*"},
		{"http.client", "GET https://me:secret@api.shop.example/orders?token=secret", "GET https://*.shop.example"},
		{"http.client", "GET https://203.0.113.7/path", "GET https://*.*.*.*"},
		{"resource.img", "https://example.com/tenant/me/profile.png?token=secret", "https://example.com/*/*.png"},
		{"resource.script", "/assets/app.abcdef123.js", "/assets/app.*.js"},
		{"db.redis", "GET account:private", "GET *"},
		{"cache", "not-a-command private", "*"},
	} {
		if got := spanDescription(tc.op, tc.text, privacy.Settings{}); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.op, got, tc.want)
		}
	}
}
