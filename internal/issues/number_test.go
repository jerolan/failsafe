package issues

import "testing"

func FuzzShortID(f *testing.F) {
	f.Add("SHOP-1K", int64(51))
	f.Add("a-b-ZZZZZZZZZZZZZ", int64(32))
	f.Fuzz(func(t *testing.T, text string, n int64) {
		parseNumber(text)
		if n > 0 {
			slug, got := parseNumber(ShortID("my-shop", n))
			if slug != "my-shop" || got != n {
				t.Fatalf("round trip: %s %d", slug, got)
			}
		}
	})
}
