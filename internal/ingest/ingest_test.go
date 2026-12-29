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
				t.Errorf("events = %q, want %q", data, test.events)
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
	f.Add([]byte("{}\n{\"type\":\"client_report\"}\n{\"discarded_events\":[{\"category\":\"error\",\"quantity\":3,\"reason\":\"before_send\"}]}\n"))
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
		if b.discarded < 0 || b.discarded > maxDiscarded {
			t.Fatalf("unbounded discard count: %d", b.discarded)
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

func TestClientReports(t *testing.T) {
	const good = `{"discarded_events":[{"category":"error","quantity":17,"reason":"network_error"}]}`
	const invalid = `{"discarded_events":[{"category":"error","quantity":-1},{"category":"error","quantity":99999999999999}]}`
	for _, tc := range []struct {
		data string
		want int64
	}{
		{good, 17},
		{invalid, 0},
		{good + string(bytes.Repeat([]byte(" "), 32768)), 0},
		{`{"rate_limited_events":[{"category":"error","quantity":2}]}`, 0},
	} {
		for _, length := range []string{"", fmt.Sprintf(`,"length":%d`, len(tc.data))} {
			b := textBody([]byte("{\"type\":\"client_report\"" + length + "}\n" + tc.data + "\n{\"type\":\"event\"}\n{}"))
			events, err := readEvents(b)
			if err != nil || len(events) != 1 || string(events[0].data) != "{}" || b.discarded != tc.want {
				t.Fatalf("%d bytes, %v: events=%v, err=%v, discarded=%d, want %d", len(tc.data), length, events, err, b.discarded, tc.want)
			}
		}
	}
}

func TestDiscardLimitAcrossReports(t *testing.T) {
	var body bytes.Buffer
	for _, n := range []int64{maxDiscarded - 1, 3, 1, 1} {
		fmt.Fprintf(&body, "{\"type\":\"client_report\"}\n"+`{"discarded_events":[{"category":"error","quantity":%d,"reason":"sample_rate"}]}`+"\n", n)
	}
	b := textBody(body.Bytes())
	if _, err := readEvents(b); err != nil || b.discarded != maxDiscarded {
		t.Fatalf("discarded=%d, err=%v", b.discarded, err)
	}
}

func FuzzReport(f *testing.F) {
	f.Add(`{"event_id":"0123456789abcdef0123456789abcdef","comments":"Help"}`)
	f.Add(`{"contexts":{"feedback":{"message":"Help"}}}`)
	f.Fuzz(func(t *testing.T, data string) {
		for _, kind := range []string{"user_report", "feedback"} {
			r, err := parseReport(item{kind: kind, data: []byte(data)}, "0123456789abcdef0123456789abcdef")
			if err == nil && (r.Text == "" || len([]rune(r.Text)) > 4096 || r.legacy && r.event == nil) {
				t.Fatalf("invalid %s accepted", kind)
			}
		}
	})
}
