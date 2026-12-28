package ingest

import (
	"bytes"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"testing"
)

func TestParseEnvelope(t *testing.T) {
	tests := map[string]struct {
		body   string
		events []string
		fails  bool
	}{
		"no items":                  {body: `{}`},
		"no final newline":          {body: "{}\n{\"type\":\"event\"}\n{\"a\":1}", events: []string{`{"a":1}`}},
		"length contains newlines":  {body: "{}\n{\"type\":\"attachment\",\"length\":3}\na\nb\n{\"type\":\"event\"}\n{}\n", events: []string{"{}"}},
		"empty payload":             {body: "{}\n{\"type\":\"attachment\",\"length\":0}\n\n{\"type\":\"event\"}\n{}", events: []string{"{}"}},
		"length over the end":       {body: "{}\n{\"type\":\"event\",\"length\":9}\n{}\n", events: []string{""}},
		"negative length":           {body: "{}\n{\"type\":\"event\",\"length\":-1}\n{}\n", events: []string{""}},
		"unreadable item header":    {body: "{}\n{\"type\":\"event\"}\n{}\nnot json\n{}\n", events: []string{"{}"}},
		"blank lines between items": {body: "{}\n\n{\"type\":\"event\"}\n{}\n\n\n", events: []string{"{}"}},
		"empty":                     {body: "", fails: true},
		"header is not an object":   {body: "[]\n", fails: true},
		"header is null":            {body: "null\n", fails: true},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			b := textBody([]byte(test.body))
			_, err := readHeader(b)
			if (err != nil) != test.fails {
				t.Fatalf("error = %v", err)
			}
			if test.fails {
				return
			}
			got, err := readEvents(b)
			if err != nil {
				t.Fatal(err)
			}
			var data [][]byte
			for _, event := range got {
				data = append(data, event.data)
			}
			if fmt.Sprintf("%q", data) != fmt.Sprintf("%q", test.events) {
				t.Errorf("events = %q, want %q", got, test.events)
			}
			if _, err := b.Peek(1); err != io.EOF {
				t.Error("the body is not at its end")
			}
		})
	}
}

func textBody(text []byte) *body {
	r, _ := http.NewRequest(http.MethodPost, "/", bytes.NewReader(text))
	b, _ := openBody(r, &claim{memory: &memory{}})
	return b
}

func TestPublicKey(t *testing.T) {
	tests := map[string]struct{ query, sentryAuth, authorization, want string }{
		"query":              {query: "sentry_version=7&sentry_key=abc", want: "abc"},
		"sentry header":      {sentryAuth: "Sentry sentry_version=7, sentry_client=x/1, sentry_key=abc", want: "abc"},
		"no spaces":          {sentryAuth: "Sentry sentry_key=abc,sentry_version=7", want: "abc"},
		"standard header":    {authorization: "Sentry sentry_key=abc", want: "abc"},
		"bearer":             {authorization: "Bearer abc", want: "abc"},
		"other scheme":       {authorization: "Basic sentry_key=abc"},
		"header without key": {sentryAuth: "Sentry sentry_version=7"},
		"nothing":            {},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			query, _ := url.ParseQuery(test.query)
			header := http.Header{}
			header.Set("X-Sentry-Auth", test.sentryAuth)
			header.Set("Authorization", test.authorization)
			if got := publicKey(header, query); got != test.want {
				t.Errorf("key = %q, want %q", got, test.want)
			}
		})
	}
}

func FuzzParseEnvelope(f *testing.F) {
	f.Add([]byte("{\"event_id\":\"a\"}\n{\"type\":\"event\",\"length\":2}\n{}\n{\"type\":\"x\"}\n\n"))
	f.Fuzz(func(t *testing.T, body []byte) {
		b := textBody(body)
		if _, err := readHeader(b); err != nil {
			return
		}
		got, err := readEvents(b)
		if err != nil {
			t.Fatal(err)
		}
		total := 0
		for _, event := range got {
			total += len(event.data)
		}
		if total > len(body) {
			t.Fatalf("events have %d bytes, but the body has %d", total, len(body))
		}
		// Only the read buffer and the events use memory.
		if used := b.claim.size - firstRead; used < int64(total) || used > int64(4*total) {
			t.Fatalf("%d bytes are claimed for %d", used, total)
		}
	})
}

func FuzzReport(f *testing.F) {
	f.Add(`{"event_id":"0123456789abcdef0123456789abcdef","comments":"Help"}`)
	f.Add(`{"contexts":{"feedback":{"message":"Help"}}}`)
	f.Fuzz(func(t *testing.T, data string) {
		for _, kind := range []string{"user_report", "feedback"} {
			r, err := parseReport(item{kind, []byte(data)}, "0123456789abcdef0123456789abcdef")
			if err == nil && (r.Text == "" || len([]rune(r.Text)) > 4096 || r.legacy && r.event == nil) {
				t.Fatalf("invalid %s accepted", kind)
			}
		}
	})
}
