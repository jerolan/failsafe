package identity

import (
	_ "embed"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"
)

// See common-passwords.LICENSE for provenance and redistribution terms.
//
//go:embed common-passwords.txt
var commonPasswords string

var commonList = strings.Split(strings.TrimSuffix(commonPasswords, "\n"), "\n")

// Only check newly set passwords. A policy change must never prevent login.
func passwordProblem(password, email, name string) string {
	n := utf8.RuneCountInString(password)
	if n < minPassword || n > maxPassword {
		return "Use a password of 8 to 256 characters"
	}
	if strings.IndexFunc(password, func(r rune) bool { return !unicode.IsNumber(r) }) == -1 {
		return "Use more than just numbers"
	}
	lower := strings.ToLower(password)
	if _, common := slices.BinarySearch(commonList, strings.TrimSpace(lower)); common {
		return "Choose a less common password"
	}
	if similar(lower, email) {
		return "Choose a password less similar to your email address"
	}
	if similar(lower, name) {
		return "Choose a password less similar to your name"
	}
	return ""
}

// Django compares the whole attribute and its word parts. SequenceMatcher's
// quick_ratio is twice the multiset intersection divided by the combined length.
func similar(password, attribute string) bool {
	n := utf8.RuneCountInString(password)
	matches := func(part string) bool {
		m := utf8.RuneCountInString(part)
		// Skip impossible matches before counting. Each remaining part is
		// comparable in length to the password, keeping total work linear.
		threshold := 7 * (n + m)
		if 20*min(n, m) < threshold {
			return false
		}
		counts := make(map[rune]int)
		for _, r := range part {
			counts[r]++
		}
		shared := 0
		for _, r := range password {
			if counts[r] > 0 {
				counts[r]--
				shared++
			}
		}
		return 20*shared >= threshold
	}
	lower := strings.ToLower(attribute)
	if matches(lower) {
		return true
	}
	start := 0
	for i, r := range lower {
		if r == '_' || unicode.IsLetter(r) || unicode.IsNumber(r) {
			continue
		}
		if matches(lower[start:i]) {
			return true
		}
		start = i + utf8.RuneLen(r)
	}
	return start > 0 && matches(lower[start:])
}
