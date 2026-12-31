package issues

import "testing"

func FuzzLogSearch(f *testing.F) {
	for _, q := range []string{`"paid today" !region:[west,east]`, `amount:>=42`, `message:*%_*`, `a OR b`, `a:"`} {
		f.Add(q)
	}
	f.Fuzz(func(t *testing.T, q string) {
		var args logArgs
		_, _ = args.search(q)
	})
}
