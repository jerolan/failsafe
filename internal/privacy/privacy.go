// Package privacy filters SDK data before it reaches storage.
package privacy

import (
	"bytes"
	"encoding/json"
	"net/netip"
	"net/url"
	"regexp"
	"slices"
	"strings"
)

type Settings struct {
	DataScrubber         bool     `json:"dataScrubber"`
	DataScrubberDefaults bool     `json:"dataScrubberDefaults"`
	SensitiveFields      []string `json:"sensitiveFields"`
	SafeFields           []string `json:"safeFields"`
	ScrubIPAddresses     bool     `json:"scrubIPAddresses"`
	ScrubEmails          bool     `json:"scrubEmails"`
}

const filtered = "[Filtered]"

func (s Settings) Enabled() bool {
	return s.DataScrubber || s.ScrubEmails || s.ScrubIPAddresses
}

var (
	secret = regexp.MustCompile(`password|passwd|passphrase|secret|token|auth|credentials?|(?:api|private)[-_ ]?key|session|^sid$|^phpsessid$|csrf|xsrf|^((mysql_)?pwd|pin|otp|cvv|cvc|ssn|two[-_]factor)$`)
	card   = regexp.MustCompile(`\b[0-9](?:[ -]?[0-9]){12,18}\b`)
	email  = regexp.MustCompile(`[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+`)
	login  = regexp.MustCompile(`://[^/@\s]*:[^/@\s]+@`)
	token  = regexp.MustCompile(`(?i)\bbearer\s+\S+|-----begin [^\r\n-]*private key-----|\beyJ[\w-]+\.[\w-]+\.[\w-]+`)
	ipv4   = regexp.MustCompile(`(?:[0-9]{1,3}\.){3}[0-9]{1,3}`)
)

func (s Settings) sensitive(key string) bool {
	if key == "" {
		return false
	}
	k := strings.ToLower(key)
	if s.ScrubIPAddresses {
		switch k {
		case "ip_address", "remote_addr", "client_ip", "forwarded", "x-forwarded-for", "x-real-ip", "http_x_forwarded_for", "client.address", "user.ip":
			return true
		}
	}
	if !s.DataScrubber || slices.ContainsFunc(s.SafeFields, func(field string) bool { return strings.EqualFold(field, key) }) {
		return false
	}
	return s.DataScrubberDefaults && secret.MatchString(k) || slices.ContainsFunc(s.SensitiveFields, func(field string) bool {
		return strings.Contains(k, strings.ToLower(field))
	})
}

func validCard(number string) bool {
	sum, double := 0, false
	for i := len(number) - 1; i >= 0; i-- {
		if number[i] < '0' || number[i] > '9' {
			continue
		}
		n := int(number[i] - '0')
		if double {
			n *= 2
			if n > 9 {
				n -= 9
			}
		}
		sum += n
		double = !double
	}
	return sum%10 == 0
}

// Drop the whole scalar: a token or a PEM block may contain delimiters.
// Never splice together surviving pieces that could form a new match.
func (s Settings) Text(key, value string) string {
	if s.sensitive(key) {
		return filtered
	}
	return s.value(value)
}

func (s Settings) value(value string) string {
	text := value
	if strings.Contains(value, "%") {
		if decoded, err := url.QueryUnescape(value); err == nil {
			text = decoded
		} else if strings.Contains(value, "=") {
			// A bad escape in one parameter must not expose another.
			return filtered
		}
	}
	if s.ScrubEmails && strings.Contains(text, "@") && email.MatchString(text) {
		return filtered
	}
	if s.ScrubIPAddresses {
		if strings.Contains(text, "{{auto}}") || strings.Contains(text, ".") && ipv4.MatchString(text) {
			return filtered
		}
		if strings.Count(text, ":") >= 2 {
			for candidate := range strings.FieldsFuncSeq(text, func(r rune) bool {
				return !(r >= '0' && r <= '9' || r >= 'A' && r <= 'F' || r >= 'a' && r <= 'f' || r == ':')
			}) {
				if len(candidate) < 2 || len(candidate) > 39 {
					continue
				}
				if _, err := netip.ParseAddr(candidate); err == nil {
					return filtered
				}
			}
		}
	}
	if s.DataScrubber && s.DataScrubberDefaults {
		if (strings.ContainsAny(text, "BbEe-") && token.MatchString(text)) ||
			(strings.Contains(text, "://") && login.MatchString(text)) {
			return filtered
		}
		if len(text) >= 13 && strings.ContainsAny(text, "0123456789") && slices.ContainsFunc(card.FindAllString(text, -1), validCard) {
			return filtered
		}
	}
	if (s.DataScrubber || s.ScrubIPAddresses) && strings.Contains(text, "=") {
		for part := range strings.FieldsFuncSeq(text, func(r rune) bool { return strings.ContainsRune("?&#;\n", r) }) {
			if name, _, ok := strings.Cut(part, "="); ok && s.sensitive(strings.TrimSpace(name)) {
				return filtered
			}
		}
	}
	return value
}

func decode(data []byte) (any, bool) {
	var root any
	d := json.NewDecoder(bytes.NewReader(data))
	d.UseNumber()
	err := d.Decode(&root)
	return root, err == nil
}

// Event receives a complete JSON object already accepted by the SDK reader.
func (s Settings) Event(data []byte) []byte {
	root, ok := decode(data)
	if !ok {
		return nil
	}
	out, _ := json.Marshal(s.walk("", root, 0))
	return out
}

func (s Settings) walk(key string, v any, depth int) any {
	if depth > 64 || s.sensitive(key) {
		return filtered
	}
	switch x := v.(type) {
	case map[string]any:
		// SDK pair objects use both "key" and "name". Inspect them before
		// changing any values so map iteration order cannot affect the result.
		mask := false
		for k, item := range x {
			if strings.EqualFold(k, "key") || strings.EqualFold(k, "name") {
				name, _ := item.(string)
				mask = mask || s.sensitive(name)
			}
		}
		if key == "message" || key == "logentry" {
			// A template like "Bearer %s" would otherwise leave the credential
			// in params even though the rendered title has been filtered.
			for _, field := range []string{"message", "formatted"} {
				if text, ok := x[field].(string); ok && s.Text(field, text) == filtered {
					delete(x, "params")
				}
			}
		}
		for k, item := range x {
			if _, scalar := item.(string); scalar && depth == 0 && (k == "event_id" || k == "release") {
				continue
			}
			if s.ScrubIPAddresses && (strings.EqualFold(k, "ip_address") || strings.EqualFold(k, "REMOTE_ADDR") || strings.EqualFold(k, "client_ip")) {
				delete(x, k)
				continue
			}
			if strings.EqualFold(k, "value") && mask {
				x[k] = filtered
			} else {
				x[k] = s.walk(k, item, depth+1)
			}
		}
	case []any:
		for i, item := range x {
			if pair, ok := item.([]any); ok && len(pair) == 2 {
				if k, ok := pair[0].(string); ok && s.sensitive(k) {
					pair[1] = filtered
				}
			}
			x[i] = s.walk("", item, depth+1)
		}
	case string:
		trim := strings.TrimSpace(x)
		if (strings.EqualFold(key, "data") || strings.EqualFold(key, "body")) && (strings.HasPrefix(trim, "{") || strings.HasPrefix(trim, "[")) {
			if !json.Valid([]byte(trim)) {
				return filtered
			}
			inner, ok := decode([]byte(trim))
			if !ok {
				return filtered
			}
			out, _ := json.Marshal(s.walk("", inner, depth+1))
			return string(out)
		}
		return s.value(x)
	case json.Number:
		if s.value(string(x)) == filtered {
			return filtered
		}
	}
	return v
}
