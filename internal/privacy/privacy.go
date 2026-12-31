// Package privacy filters SDK data before it reaches storage.
package privacy

import (
	"bytes"
	"encoding/json"
	"regexp"
	"slices"
	"strings"
)

type Settings struct {
	FilterHealthChecks   bool     `json:"filterHealthChecks"`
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
	secret = regexp.MustCompile(`password|passwd|secret|token|auth|credentials|(?:api|private)[-_]?key|mysql_pwd|^(otp|two[-_]factor)$`)
	// Session and CSRF names identify credentials in cookies, but timing,
	// tracing and other contexts use the same words for ordinary metadata.
	cookieName = regexp.MustCompile(`^(?:.*session(?:id)?|.*[cx]srf|(?:connect\.|sentry)?sid|phpsessid|_vercel_jwt|su(?:do)?|symfony)$`)
)

func cookieField(key string) bool {
	switch strings.ToLower(key) {
	case "cookies", "cookie", "set-cookie", "http.request.header.cookie", "http.response.header.set-cookie":
		return true
	}
	return false
}

func (s Settings) sensitive(key string, cookie bool) bool {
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
	return s.DataScrubberDefaults && (secret.MatchString(k) || cookie && cookieName.MatchString(k)) || slices.ContainsFunc(s.SensitiveFields, func(field string) bool {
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
	out, _ := json.Marshal(s.walk("", root, 0, ""))
	return out
}

func (s Settings) walk(key string, v any, depth int, parent string) any {
	cookie := cookieField(parent)
	_, object := v.(map[string]any)
	if depth > 64 || !(parent == "contexts" && object) && s.sensitive(key, cookie) {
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
				mask = mask || s.sensitive(name, cookie)
			}
		}
		if key == "message" || key == "logentry" {
			// A template like "Bearer %s" would otherwise leave the credential
			// in params even though the rendered title has been filtered.
			for _, field := range []string{"message", "formatted"} {
				if text, ok := x[field].(string); ok && s.Text(field, text) != text {
					delete(x, "params")
				}
			}
		}
		for k, item := range x {
			if parent == "frames" {
				switch k {
				case "context_line", "pre_context", "post_context", "function", "raw_function":
					continue
				}
			}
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
				x[k] = s.walk(k, item, depth+1, key)
			}
		}
	case []any:
		for i, item := range x {
			if pair, ok := item.([]any); ok && len(pair) == 2 {
				if k, ok := pair[0].(string); ok {
					pair[0] = s.value(k, false)
					pair[1] = s.walk(k, pair[1], depth+1, key)
					continue
				}
			}
			x[i] = s.walk("", item, depth+1, key)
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
			out, _ := json.Marshal(s.walk("", inner, depth+1, ""))
			return string(out)
		}
		return s.value(x, cookie || cookieField(key))
	case json.Number:
		if clean := s.value(string(x), false); clean != string(x) {
			return clean
		}
	}
	return v
}

// Field scrubs an unwrapped SDK value under its original name.
func (s Settings) Field(key string, value any) any {
	if !s.Enabled() {
		return value
	}
	return s.walk(key, value, 1, "")
}
