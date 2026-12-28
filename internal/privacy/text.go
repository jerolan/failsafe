package privacy

import (
	"net/netip"
	"net/url"
	"regexp"
	"strings"
)

var (
	pem        = regexp.MustCompile(`(?is)-----BEGIN [^-\r\n]*PRIVATE KEY-----.*?(?:-----END [^-\r\n]*PRIVATE KEY-----|\z)`)
	bearer     = regexp.MustCompile(`(?i)\bBearer\s+[^\s\[\],;"'&]+`)
	jwt        = regexp.MustCompile(`\beyJ[\w-]+\.[\w-]+\.[\w-]+`)
	login      = regexp.MustCompile(`(://[^:/@\s]*:)[^/@\s\[]+@`)
	email      = regexp.MustCompile(`[\w.+%-]+@[\w-]+(?:\.[\w-]+)+`)
	card       = regexp.MustCompile(`\b[0-9](?:[ -]?[0-9]){12,18}\b`)
	ipv4       = regexp.MustCompile(`\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b`)
	ipv6       = regexp.MustCompile(`(?i)[a-f0-9:]*:[a-f0-9:]*:[a-f0-9:]+|(?i)[a-f0-9:]*::`)
	assignment = regexp.MustCompile(`[^/?#&;=\s]+=[^&#;\s]*`)
	component  = regexp.MustCompile(`[^/?#&;=\s]+`)
)

// Text filters one field, preserving useful text around credentials.
func (s Settings) Text(key, value string) string {
	if s.sensitive(key, false) {
		return filtered
	}
	return s.value(value, cookieField(key))
}

func (s Settings) value(text string, cookie bool) string {
	if text == "" {
		return text
	}
	if s.DataScrubber && s.DataScrubberDefaults && strings.Contains(text, "-----") {
		// A truncated block consumes the rest, including any apparent URL.
		text = pem.ReplaceAllString(text, "[pemkey]")
	}
	if strings.Contains(text, "=") && (s.DataScrubber || s.ScrubIPAddresses) {
		text = assignment.ReplaceAllStringFunc(text, func(pair string) string {
			key, _, _ := strings.Cut(pair, "=")
			name, err := url.QueryUnescape(key)
			if err == nil && s.sensitive(name, cookie) {
				return key + "=" + filtered
			}
			return pair
		})
	}
	if strings.Contains(text, "%") || strings.Contains(text, "+") {
		// Decode only for detection. Re-encoding the whole URL changes paths,
		// duplicate parameters and the meaning of escaped delimiters.
		text = component.ReplaceAllStringFunc(text, func(part string) string {
			if !strings.Contains(part, "%") && !strings.Contains(part, "+") {
				return part
			}
			decoded, err := url.QueryUnescape(part)
			if err != nil {
				return part
			}
			if s.DataScrubber && s.DataScrubberDefaults && pem.MatchString(decoded) {
				return "[pemkey]"
			}
			if clean := s.patterns(decoded); clean != decoded {
				switch clean {
				case "[ip]", "[email]", "[creditcard]", "[jwt]":
					return clean
				}
				return filtered
			}
			if key, _, ok := strings.Cut(decoded, "="); ok && s.sensitive(key, cookie) {
				return filtered
			}
			return part
		})
	}
	return s.patterns(text)
}

func (s Settings) patterns(text string) string {
	if s.DataScrubber && s.DataScrubberDefaults {
		if strings.Contains(text, "://") && strings.Contains(text, "@") {
			text = login.ReplaceAllString(text, "${1}[password]@")
		}
		if strings.ContainsAny(text, "Bb") {
			text = bearer.ReplaceAllString(text, "Bearer [token]")
		}
		if strings.Contains(text, "eyJ") {
			text = jwt.ReplaceAllString(text, "[jwt]")
		}
		if len(text) >= 13 && strings.ContainsAny(text, "0123456789") {
			text = card.ReplaceAllStringFunc(text, func(number string) string {
				if validCard(number) {
					return "[creditcard]"
				}
				return number
			})
		}
	}
	if s.ScrubEmails && strings.Contains(text, "@") {
		text = email.ReplaceAllString(text, "[email]")
	}
	if s.ScrubIPAddresses {
		text = strings.ReplaceAll(text, "{{auto}}", "[ip]")
		mask := func(candidate string) string {
			if len(candidate) <= 39 {
				if _, err := netip.ParseAddr(candidate); err == nil {
					return "[ip]"
				}
			}
			return candidate
		}
		if strings.Contains(text, ".") {
			text = ipv4.ReplaceAllStringFunc(text, mask)
		}
		if strings.Count(text, ":") >= 2 {
			text = ipv6.ReplaceAllStringFunc(text, mask)
		}
	}
	return text
}
