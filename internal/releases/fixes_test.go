package releases

import "testing"

func FuzzFixes(f *testing.F) {
	f.Add("Fixes SHOP-1K")
	f.Add("resolved: a-b-2, other-3")
	f.Fuzz(func(t *testing.T, message string) {
		for ref := range fixes(message) {
			if ref.slug == "" || ref.number <= 0 {
				t.Fatal(ref)
			}
		}
	})
}

func TestFixes(t *testing.T) {
	for _, verb := range []string{"Fix", "FIXES", "fixed", "Close", "closes", "CLOSED", "resolve", "Resolves", "resolved"} {
		refs := fixes("prefix SHOP-9. " + verb + ": [SHOP-1K](url), a-b-2 and shop-1k. OTHER-1")
		if len(refs) != 2 || !refs[reference{"shop", 51}] || !refs[reference{"a-b", 2}] {
			t.Fatalf("%s: %v", verb, refs)
		}
	}
}
