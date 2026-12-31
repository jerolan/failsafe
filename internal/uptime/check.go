package uptime

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"time"

	"github.com/jerolan/failsafe/internal/outbound"
)

func (s *Service) dial(ctx context.Context, _, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	ip, err := s.resolve(ctx, host)
	if err != nil {
		return nil, err
	}
	return (&net.Dialer{}).DialContext(ctx, "tcp", net.JoinHostPort(ip, port))
}

func (c config) timeout() time.Duration {
	if c.Timeout == nil {
		return 5 * time.Second
	}
	return time.Duration(*c.Timeout) * time.Second
}

// Only fixed descriptions cross the network boundary. Go errors can include
// the full URL, peer-provided data or a redirect destination.
func failure(err error) string {
	var cert *tls.CertificateVerificationError
	var record tls.RecordHeaderError
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return "Timeout"
	case errors.As(err, &cert), errors.As(err, &record):
		return "TLS error"
	case errors.Is(err, outbound.ErrInternal), errors.Is(err, invalidTarget):
		return "Blocked destination"
	default:
		return "Network error"
	}
}

func (s *Service) check(ctx context.Context, c config) string {
	ctx, cancel := context.WithTimeout(ctx, c.timeout())
	defer cancel()
	method := c.Kind
	if method == "TCP Port" {
		conn, err := s.dial(ctx, "tcp", c.URL)
		if err != nil {
			return failure(err)
		}
		conn.Close()
		return ""
	}
	if method == "Ping" {
		method = "HEAD"
	}
	transport := &http.Transport{DialContext: s.dial, DisableKeepAlives: true, MaxResponseHeaderBytes: 65536}
	defer transport.CloseIdleConnections()
	raw := c.URL
	for redirects := 0; redirects <= 5; redirects++ {
		if _, err := target(raw, false); err != nil {
			return failure(err)
		}
		req, err := http.NewRequestWithContext(ctx, method, raw, nil)
		if err != nil {
			return failure(err)
		}
		res, err := transport.RoundTrip(req)
		if err != nil {
			return failure(err)
		}
		switch res.StatusCode {
		case 301, 302, 303, 307, 308:
			if res.Header.Get("Location") != "" {
				res.Body.Close()
				next, err := res.Location()
				if err != nil || method == "POST" && res.StatusCode >= 307 {
					return "Unsafe redirect"
				}
				if method == "POST" {
					method = "GET"
				}
				raw = next.String()
				continue
			}
		}
		defer res.Body.Close()
		if method == "HEAD" {
			return ""
		}
		if c.Status != nil && *c.Status != res.StatusCode || c.Status == nil && res.StatusCode/100 != 2 {
			return "Wrong status"
		}
		if c.Body != "" {
			body, err := io.ReadAll(io.LimitReader(res.Body, 2_000_000))
			if err != nil {
				return failure(err)
			}
			if !bytes.Contains(body, []byte(c.Body)) {
				return "Missing text"
			}
		}
		return ""
	}
	return "Too many redirects"
}
