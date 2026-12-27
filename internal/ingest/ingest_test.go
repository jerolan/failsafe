package ingest

import (
	"bytes"
	"net/http"
	"net/url"
	"testing"
)

func TestParseEnvelope(t *testing.T) {
	tests := map[string]struct {
		body  string
		items []item
		fails bool
	}{
		"no items":                  {body: `{}`},
		"no final newline":          {body: "{}\n{\"type\":\"event\"}\n{\"a\":1}", items: []item{{"event", []byte(`{"a":1}`)}}},
		"length contains newlines":  {body: "{}\n{\"type\":\"attachment\",\"length\":3}\na\nb\n{\"type\":\"event\"}\n{}\n", items: []item{{"attachment", []byte("a\nb")}, {"event", []byte("{}")}}},
		"empty payload":             {body: "{}\n{\"type\":\"attachment\",\"length\":0}\n\n{\"type\":\"event\"}\n{}", items: []item{{"attachment", []byte{}}, {"event", []byte("{}")}}},
		"length over the end":       {body: "{}\n{\"type\":\"event\",\"length\":9}\n{}\n", items: []item{{"event", nil}}},
		"negative length":           {body: "{}\n{\"type\":\"event\",\"length\":-1}\n{}\n", items: []item{{"event", nil}}},
		"unreadable item header":    {body: "{}\n{\"type\":\"event\"}\n{}\nnot json\n{}\n", items: []item{{"event", []byte("{}")}}},
		"blank lines between items": {body: "{}\n\n{\"type\":\"event\"}\n{}\n\n\n", items: []item{{"event", []byte("{}")}}},
		"empty":                     {body: "", fails: true},
		"header is not an object":   {body: "[]\n", fails: true},
		"header is null":            {body: "null\n", fails: true},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			got, err := parseEnvelope([]byte(test.body))
			if (err != nil) != test.fails {
				t.Fatalf("error = %v", err)
			}
			if len(got.Items) != len(test.items) {
				t.Fatalf("items = %q", got.Items)
			}
			for i, want := range test.items {
				if got.Items[i].Type != want.Type || !bytes.Equal(got.Items[i].Payload, want.Payload) {
					t.Errorf("item %d = %q, want %q", i, got.Items[i], want)
				}
			}
		})
	}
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
		got, err := parseEnvelope(body)
		if err != nil {
			return
		}
		total := 0
		for _, item := range got.Items {
			total += len(item.Payload)
		}
		if total > len(body) {
			t.Fatalf("payloads have %d bytes, but the body has %d", total, len(body))
		}
	})
}
