package identity

import (
	"net/http"
	"net/netip"
	"testing"
)

func FuzzClientIP(f *testing.F) {
	f.Add("198.51.100.1, 203.0.113.7")
	f.Add("::ffff:192.0.2.4")
	f.Add("unknown")
	f.Fuzz(func(t *testing.T, header string) {
		r := &http.Request{RemoteAddr: "192.0.2.1:80", Header: http.Header{}}
		r.Header.Add("X-Forwarded-For", header)
		s := Service{}
		if s.clientIP(r) != "192.0.2.1" {
			t.Fatal("untrusted peer changed the address")
		}
		s.TrustedProxy = netip.MustParsePrefix("192.0.2.1/32")
		ip, err := netip.ParseAddr(s.clientIP(r))
		if err != nil || ip.Zone() != "" || ip.Is4In6() {
			t.Fatal("noncanonical client address")
		}
		r.Header.Add("X-Forwarded-For", "203.0.113.7")
		if s.clientIP(r) != "203.0.113.7" {
			t.Fatal("accepted a client-supplied prefix")
		}
	})
}
