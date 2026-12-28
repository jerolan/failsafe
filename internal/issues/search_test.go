package issues

import (
	"slices"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestSplit(t *testing.T) {
	for query, want := range map[string][]word{
		"":                             nil,
		"  two   words ":               {{text: "two"}, {text: "words"}},
		`"two words"`:                  {{text: "two words"}},
		"release:shop@1.0":             {{"release:shop@1.0", "release", "shop@1.0"}},
		`"payment card":"visa gold" x`: {{"payment card:visa gold", "payment card", "visa gold"}, {text: "x"}},
		"TypeError: x":                 {{"TypeError:", "TypeError", ""}, {text: "x"}},
		`"Error: no lines"`:            {{text: "Error: no lines"}},
		"url:https://a.example":        {{"url:https://a.example", "url", "https://a.example"}},
		`release:"a \"b\" c" d`:        {{`release:a "b" c`, "release", `a "b" c`}, {text: "d"}},
		`C:\temp "a\b"`:                {{`C:\temp`, "C", `\temp`}, {text: `a\b`}},
		`it's "open`:                   {{text: "it's"}, {text: "open"}},
		"nul\x00 \xff":                 {{text: "nul"}},
	} {
		if got := split(query); !slices.Equal(got, want) {
			t.Errorf("split(%q) = %q, want %q", query, got, want)
		}
	}
}

// PostgreSQL can read each part of the search text.
func FuzzSplit(f *testing.F) {
	f.Add(`a "b c" d:e "f g":"h" "`)
	f.Fuzz(func(t *testing.T, query string) {
		for _, w := range split(query) {
			if w.text == "" || strings.ContainsRune(w.text, 0) || !utf8.ValidString(w.text) {
				t.Fatalf("split(%q) has %q", query, w)
			}
			if (w.key != "" || w.value != "") && w.key+":"+w.value != w.text {
				t.Fatalf("%q does not agree with its tag", w)
			}
		}
	})
}
