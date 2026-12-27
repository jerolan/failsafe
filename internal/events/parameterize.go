package events

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// Match larger tokens before the numbers inside them. RE2 scans each input
// once per rule; never start a new search at every possible token boundary.
var parameters = []struct {
	pattern *regexp.Regexp
	kind    string
}{
	{regexp.MustCompile(`[\w.+%-]+@[\w.-]+`), "email"},
	{regexp.MustCompile(`(?i)\b[a-z][a-z0-9+.-]*://[^\s<>"']+`), "url"},
	{regexp.MustCompile(`(?i)\b(?:[\w-]+\.)+(?:com|io|org|net|edu|gov|app|info|co|uk|de|fr|jp|au|ca|us|me|xyz|dev)\b`), "host"},
	{regexp.MustCompile(`(?i)\b[\da-f]{2}-[\da-f]{32}-[\da-f]{16}-[\da-f]{2}\b`), "trace"},
	{regexp.MustCompile(`(?i)\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b`), "uuid"},
	{regexp.MustCompile(`(?i)\b[\da-f]{40}\b`), "sha1"},
	{regexp.MustCompile(`(?i)\b[\da-f]{32}\b`), "md5"},
	{regexp.MustCompile(`\b\d{4}[-/]\d\d?[-/]\d\d?(?:[T ]\d\d?:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?\b`), "date"},
	{regexp.MustCompile(`\b\d+(?:\.\d+)?m?s\b`), "duration"},
	{regexp.MustCompile(`(?i)\b(?:[a-f\d]{2}[:-]){5}[a-f\d]{2}\b`), "mac"},
	{regexp.MustCompile(`(?i)(?:\b(?:\d{1,3}\.){3}\d{1,3}\b|(?:[a-f\d]{0,4}:){2,7}[a-f\d]{0,4})(?:/\d+)?`), "ip"},
	{regexp.MustCompile(`(?i)\btx[\da-f]{21}-[\da-f]+\b`), "swift"},
	{regexp.MustCompile(`(?i)\b(?:0x[\da-f]+|[\da-f]{8,})\b`), "hex"},
	{regexp.MustCompile(`(?:-|\b)\d+\.\d+\b`), "float"},
}

var quoted = regexp.MustCompile(`=(?:"[^"\n]+"|'[^'\n]+')`)
var boolean = regexp.MustCompile(`=(?:[Tt]rue|[Ff]alse)\b`)
var identifier = regexp.MustCompile(`-?[a-zA-Z0-9]+`)

func parameterize(value string) string {
	if value == "" || utf8.RuneCountInString(value) > 8192 {
		return value
	}
	value = quoted.ReplaceAllString(value, "=<quoted>")
	value = boolean.ReplaceAllString(value, "=<bool>")
	for _, rule := range parameters {
		value = rule.pattern.ReplaceAllString(value, "<"+rule.kind+">")
	}
	return identifier.ReplaceAllStringFunc(value, func(word string) string {
		if !strings.ContainsAny(word, "0123456789") {
			return word
		}
		if strings.Trim(strings.TrimPrefix(word, "-"), "0123456789") == "" {
			return "<int>"
		}
		if len(word) >= 4 && strings.Trim(word, "0123456789abcdefABCDEF") == "" {
			if len(word) == 7 {
				return "<git>"
			}
			return "<hex>"
		}
		switches := 0
		for i := 1; i < len(word); i++ {
			if (word[i] <= '9') != (word[i-1] <= '9') {
				switches++
			}
		}
		if switches >= 3 && (len(word) >= 6 || strings.ContainsAny(word, "ABCDEFGHIJKLMNOPQRSTUVWXYZ") && strings.ContainsAny(word, "abcdefghijklmnopqrstuvwxyz")) {
			return "<id>"
		}
		return word
	})
}

func normalized(value string) string {
	value = parameterize(value)
	if !strings.ContainsAny(value, "\r\n") {
		return value
	}
	var lines []string
	for line := range strings.SplitSeq(value, "\n") {
		if strings.TrimSpace(line) != "" {
			lines = append(lines, strings.TrimSuffix(line, "\r"))
			if len(lines) == 2 {
				break
			}
		}
	}
	if result := strings.Join(lines, "\n"); result != value {
		return result + "..."
	}
	return value
}
