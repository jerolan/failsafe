package uptime

import (
	"context"
	"errors"
	"net"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"

	"github.com/jerolan/failsafe/internal/outbound"
)

var invalidTarget = errors.New("invalid target")

func target(raw string, tcp bool) (string, error) {
	if tcp {
		raw = "http://" + strings.TrimPrefix(strings.TrimPrefix(raw, "http://"), "//")
	}
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Hostname() == "" || strings.Contains(u.Hostname(), "%") ||
		(u.Scheme != "http" && u.Scheme != "https") || strings.HasSuffix(u.Host, ":") || strings.Contains(raw, "#") {
		return "", invalidTarget
	}
	if tcp && (u.Path != "" || u.RawQuery != "" || u.ForceQuery || u.Port() == "") {
		return "", invalidTarget
	}
	if u.Port() != "" {
		if host, _, err := net.SplitHostPort(u.Host); err != nil || host == "" {
			return "", invalidTarget
		}
		port, err := strconv.ParseUint(u.Port(), 10, 16)
		if err != nil || port == 0 {
			return "", invalidTarget
		}
	}
	if strings.Contains(u.Hostname(), ":") {
		if _, err := netip.ParseAddr(u.Hostname()); err != nil || !strings.HasPrefix(u.Host, "[") {
			return "", invalidTarget
		}
	}
	return u.Host, nil
}

// Reject mixed answers too. Dial a literal so a second lookup cannot change it.
func (s *Service) resolve(ctx context.Context, host string) (string, error) {
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil || len(ips) == 0 {
		return "", errors.New("lookup failed")
	}
	for _, ip := range ips {
		if !s.Private && !outbound.IsPublic(ip) {
			return "", outbound.ErrInternal
		}
	}
	return ips[0].String(), nil
}
