package identity

import (
	"strings"
	"testing"
)

func TestProviderDisplayClaims(t *testing.T) {
	for _, test := range []struct{ name, email, wantName, wantEmail string }{
		{"  Renée  ", "dev@example.org", "Renée", "dev@example.org"},
		{strings.Repeat("界", 101), "not mail", "", ""},
		{"A\u202eB", "ada@accounts.invalid", "", ""},
		{"a\nb", strings.Repeat("a", 250) + "@example.org", "", ""},
	} {
		name, email := displayClaims(test.name, test.email)
		if name != test.wantName || email != test.wantEmail {
			t.Errorf("display claims = %q, %q; want %q, %q", name, email, test.wantName, test.wantEmail)
		}
	}
}
