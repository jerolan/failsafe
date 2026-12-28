package events

import (
	"net/url"
	"strings"
)

// Directive prefers the effective directive over the older policy fragment.
func Directive(values ...string) string {
	for _, value := range values {
		name, _, _ := strings.Cut(strings.TrimSpace(value), " ")
		switch name {
		case "script-src", "script-src-elem", "script-src-attr", "style-src", "style-src-elem", "style-src-attr",
			"img-src", "connect-src", "worker-src", "object-src", "media-src", "font-src", "manifest-src",
			"frame-src", "child-src", "default-src", "prefetch-src", "fenced-frame-src", "frame-ancestors",
			"base-uri", "form-action", "trusted-types", "require-trusted-types-for", "sandbox", "navigate-to",
			"block-all-mixed-content", "upgrade-insecure-requests", "require-sri-for", "plugin-types", "referrer", "report-uri", "report-to":
			return name
		}
	}
	return ""
}

func blockedOrigin(value string) string {
	switch value {
	case "", "self", "'self'":
		return "'self'"
	}
	if !strings.Contains(value, ":") {
		return value + ":"
	}
	u, err := url.Parse(value)
	if err != nil {
		return value
	}
	host := strings.ToLower(u.Host)
	switch u.Scheme {
	case "http":
		return strings.TrimSuffix(host, ":80")
	case "https":
		return strings.TrimSuffix(host, ":443")
	}
	if host == "" {
		return u.Scheme + ":"
	}
	return u.Scheme + "://" + host
}

func (p Payload) cspKey() string {
	origin := blockedOrigin(p.CSP.Blocked)
	if origin == "'self'" && p.CSP.Directive == "script-src" {
		for _, local := range []string{"'unsafe-inline'", "'unsafe-eval'"} {
			if strings.Contains(p.CSP.Violated, local) {
				return local
			}
		}
	}
	return origin
}

// CSPCulprit is the violated policy, with the document host written as 'self'.
func CSPCulprit(violated, document string) string {
	parts := strings.Fields(violated)
	host := blockedOrigin(document)
	for i, part := range parts {
		if i > 0 && (part == host || blockedOrigin(part) == host) {
			parts[i] = "'self'"
		}
	}
	return strings.Join(parts, " ")
}

// CSPTitle describes the blocked resource without its path or query.
func CSPTitle(directive, blocked string) string {
	origin := blockedOrigin(blocked)
	name := directive
	switch directive {
	case "img-src":
		name = "image"
	case "script-src-elem", "style-src-elem":
		name, _, _ = strings.Cut(directive, "-")
	case "script-src", "style-src", "child-src", "connect-src", "font-src", "manifest-src", "media-src", "object-src":
		name = strings.TrimSuffix(directive, "-src")
	}
	if origin == "'self'" {
		switch directive {
		case "script-src":
			return "Blocked unsafe (eval() or inline) 'script'"
		case "script-src-attr":
			return "Blocked unsafe 'script' element"
		case "script-src-elem":
			return "Blocked inline script attribute"
		case "style-src-attr":
			return "Blocked style attribute"
		case "style-src-elem":
			return "Blocked 'style' or 'link' element"
		}
		return "Blocked inline '" + name + "'"
	}
	resource := "'" + name + "'"
	switch directive {
	case "script-src":
		switch blocked {
		case "inline":
			return "Blocked unsafe inline 'script'"
		case "eval":
			return "Blocked unsafe eval() 'script'"
		}
	case "script-src-attr":
		resource = "inline script attribute"
	case "style-src-attr":
		resource = "style attribute"
	case "form-action":
		return "Blocked 'form' action to '" + origin + "'"
	}
	return "Blocked " + resource + " from '" + origin + "'"
}
