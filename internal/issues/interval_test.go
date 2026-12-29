package issues

import (
	"net/url"
	"testing"
	"time"
)

func FuzzTransactionInterval(f *testing.F) {
	f.Add("now - 30 d", "now")
	f.Add("now-18446744073709551615m", "2026-01-01")
	f.Add("2025-01-01T00:00:00Z", "now-1h")
	f.Fuzz(func(t *testing.T, start, end string) {
		a, b, err := transactionInterval(url.Values{"start": {start}, "end": {end}}, time.Unix(1800000000, 0))
		if err == nil && !a.Before(b) {
			t.Fatal("accepted an empty or reversed interval")
		}
	})
}

func FuzzTransactionSamples(f *testing.F) {
	f.Add(make([]byte, 25))
	f.Add([]byte("incomplete"))
	f.Fuzz(func(t *testing.T, data []byte) {
		g := new(transactionGroup)
		err := readSamples(map[int64]*transactionGroup{0: g}, data, "ok", -1, 1)
		if (err == nil) != (len(data)%25 == 0) || len(g.durations) > len(data)/25 {
			t.Fatal("invalid record boundary")
		}
	})
}
