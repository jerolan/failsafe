package privacy

import (
	"net/netip"
	"regexp"
	"strings"
	"testing"
)

func TestKeepSurroundingText(t *testing.T) {
	s := Settings{DataScrubber: true, DataScrubberDefaults: true, ScrubIPAddresses: true, ScrubEmails: true}
	for _, tc := range []struct{ input, want string }{
		{"Cannot invoice ana@example.com. Try later", "Cannot invoice [email]. Try later"},
		{"before 127.0.0.1 after 2001:db8::1!", "before [ip] after [ip]!"},
		{"pay 4111 1111 1111 1111 failed", "pay [creditcard] failed"},
		{"use Bearer ab.c-d now", "use Bearer [token] now"},
		{"x -----BEGIN RSA PRIVATE KEY-----\nline\n-----END RSA PRIVATE KEY----- ok", "x [pemkey] ok"},
		{"x -----BEGIN PRIVATE KEY-----\nunclosed", "x [pemkey]"},
		{"https://bob:hunter2@shop.test/pay?api%5Fkey=abc&ok=1", "https://bob:[password]@shop.test/pay?api%5Fkey=[Filtered]&ok=1"},
		{"https://shop.test/ana%40example.com/cart?name=x%40y.com&ok=1", "https://shop.test/[email]/cart?name=[email]&ok=1"},
		{"?q=Bearer+abc&ok=y", "?q=[Filtered]&ok=y"},
		{"?q=token%3Dabc&ok=y", "?q=[Filtered]&ok=y"},
		{"foo=1&password=a=b&bar=2", "foo=1&password=[Filtered]&bar=2"},
		{"GET /pay?token=abc&lang=en failed", "GET /pay?token=[Filtered]&lang=en failed"},
	} {
		input, want := tc.input, tc.want
		if got := s.Text("message", input); got != want || s.Text("message", got) != want {
			t.Errorf("%q: got %q, want %q", input, got, want)
		}
	}
	if got := s.Text("cookies", "theme=dark; session=abc; lang=en"); got != "theme=dark; session=[Filtered]; lang=en" {
		t.Fatal(got)
	}
	out := string(s.Event([]byte(`{"contexts":{"session":{"duration":3},"auth":{"method":"ok","token":"hidden"},"browser":{"name":"Fox"},"trace":{"trace_id":"abc"},"runtime":{"name":"Go"}},"extra":{"pin":12,"sessionLength":45},"request":{"cookies":[["session","hidden"]]}}`)))
	for _, keep := range []string{"duration", "method", "Fox", "trace_id", "Go", "12", "45"} {
		if !strings.Contains(out, keep) || strings.Contains(out, "hidden") {
			t.Fatal(out)
		}
	}
}

func FuzzText(f *testing.F) {
	for _, seed := range []string{"before user@site.test after", "Bearer token", "token=a&b=3", "https://me:pw@example.org/", "4111111111111111", "2001:db8::1", "a@b.com%20", "-----BEGIN PRIVATE KEY-----"} {
		f.Add(seed)
	}
	s := Settings{DataScrubber: true, DataScrubberDefaults: true, ScrubIPAddresses: true, ScrubEmails: true}
	f.Fuzz(func(t *testing.T, input string) {
		got := s.Text("message", input)
		for _, pattern := range []*regexp.Regexp{email, pem, bearer, jwt, login} {
			if match := pattern.FindString(got); match != "" {
				t.Fatalf("%q still contains %q", got, match)
			}
		}
		for _, number := range card.FindAllString(got, -1) {
			if validCard(number) {
				t.Fatalf("%q still contains a card", got)
			}
		}
		for _, pattern := range []*regexp.Regexp{ipv4, ipv6} {
			for _, candidate := range pattern.FindAllString(got, -1) {
				if _, err := netip.ParseAddr(candidate); err == nil {
					t.Fatalf("%q still contains an IP", got)
				}
			}
		}
		if again := s.Text("message", got); again != got {
			t.Fatalf("%q -> %q -> %q", input, got, again)
		}
	})
}
