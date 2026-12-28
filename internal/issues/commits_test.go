package issues

import "testing"

func TestScore(t *testing.T) {
	for file, want := range map[string]int{
		"pay.js":                1,
		"orders/pay.js":         0,
		"checkout/PAY.js":       2,
		"/src//checkout/pay.js": 3,
		"src/checkout/repay.js": 0,
	} {
		if got := score(components(file), components(`C:\src\checkout\pay.js`)); got != want {
			t.Errorf("%s: got %d, want %d", file, got, want)
		}
	}
}

func FuzzScore(f *testing.F) {
	f.Add("src/pay.js", `C:\src\pay.js`)
	f.Fuzz(func(t *testing.T, path, frame string) {
		a, b := components(path), components(frame)
		n := score(a, b)
		if n > min(len(a), len(b)) || n == 1 && len(a) > 1 {
			t.Fatalf("invalid suffix length %d for %q and %q", n, path, frame)
		}
	})
}
