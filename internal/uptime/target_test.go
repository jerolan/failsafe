package uptime

import (
	"net"
	"net/url"
	"testing"
)

func FuzzTarget(f *testing.F) {
	for _, raw := range []string{"http://localhost:80", "http://[::1%25eth0]", "[::1]:443", "user:pass@host:80", "host:0", "https://host/%0a"} {
		f.Add(raw, true)
		f.Add(raw, false)
	}
	f.Fuzz(func(t *testing.T, raw string, tcp bool) {
		host, err := target(raw, tcp)
		if err != nil {
			return
		}
		if tcp {
			h, p, err := net.SplitHostPort(host)
			if err != nil || h == "" || p == "" {
				t.Fatal("not a TCP address")
			}
		} else if u, err := url.Parse(raw); err != nil || u.Host != host || u.User != nil || u.Scheme != "http" && u.Scheme != "https" {
			t.Fatal("not an HTTP target")
		}
	})
}
