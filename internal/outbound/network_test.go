package outbound

import (
	"net/netip"
	"testing"
)

func TestOnlyInternetAddressesArePublic(t *testing.T) {
	for address, want := range map[string]bool{
		"8.8.8.8": true, "172.15.0.1": true, "172.32.0.1": true, "100.63.0.1": true, "2606:4700::1111": true,
		"::ffff:8.8.8.8": true, "64:ff9b::808:808": true,

		"127.0.0.1": false, "127.9.9.9": false, "0.0.0.0": false, "0.1.2.3": false, "10.0.0.1": false, "172.16.0.1": false,
		"192.168.1.1": false, "169.254.169.254": false, "100.64.0.1": false, "100.100.100.200": false, "192.0.0.192": false,
		"198.18.0.1": false, "224.0.0.1": false, "240.0.0.1": false, "255.255.255.255": false,
		"::": false, "::1": false, "fe80::1": false, "fe80::1%eth0": false, "fd12::1": false, "fec0::1": false, "ff02::1": false,
		"::ffff:127.0.0.1": false, "::ffff:169.254.169.254": false, "::127.0.0.1": false, "::ffff:0:127.0.0.1": false,
		"64:ff9b::a9fe:a9fe": false, "64:ff9b::7f00:1": false, "64:ff9b:1::808:808": false,
		"2001::1": false, "2001:db8::1": false, "2002:7f00:1::": false,
	} {
		if got := IsPublic(netip.MustParseAddr(address)); got != want {
			t.Errorf("IsPublic(%s) = %t, want %t", address, got, want)
		}
	}
}

func TestReboundDestination(t *testing.T) {
	// Two successive DNS answers for the same name, then an IPv6 fallback.
	if err := checkDestination("tcp4", "8.8.8.8:443", nil); err != nil {
		t.Fatal(err)
	}
	if err := checkDestination("tcp4", "127.0.0.1:443", nil); err != ErrInternal {
		t.Fatalf("private second answer: %v", err)
	}
	if err := checkDestination("tcp6", "[fd12::1234]:443", nil); err != ErrInternal {
		t.Fatalf("private fallback: %v", err)
	}
}
