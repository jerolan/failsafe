package alerts

import (
	"context"
	"net"
	"net/netip"
	"time"

	"github.com/jerolan/failsafe/internal/outbound"
)

var errInternal = outbound.ErrInternal

// isInternal reports whether the host is internal now. A name that has no
// address yet is accepted, because the client examines each connection.
func isInternal(ctx context.Context, host string) bool {
	if ip, err := netip.ParseAddr(host); err == nil {
		return !outbound.IsPublic(ip)
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
	if err != nil {
		return false
	}
	for _, ip := range ips {
		if !outbound.IsPublic(ip) {
			return true
		}
	}
	return false
}
