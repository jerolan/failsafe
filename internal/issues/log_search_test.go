package issues

import "testing"

func FuzzLogSearch(f *testing.F) {
	for _, q := range []string{`"paid today" !region:[west,east]`, `amount:>=42`, `message:*%_*`, `a OR b`, `a:"`} {
		f.Add(q)
	}
	for _, q := range []string{`!log.severity_number:>=17`, `severity_text:[warn,error] log.body:P*`, `!payload_size:1`, `log.custom:blue`} {
		f.Add(q)
	}
	f.Fuzz(func(t *testing.T, q string) {
		var args logArgs
		_, _ = args.search(q)
	})
}
