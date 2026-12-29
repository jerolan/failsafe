package events

import (
	"net/netip"
	"net/url"
	"regexp"
	"strings"

	"github.com/jerolan/failsafe/internal/privacy"
)

var assetID = regexp.MustCompile(`(?i)[a-f0-9]{8,}|[0-9]{2,}`)

func spanDescription(op, text, system string, rules privacy.Settings) string {
	text = strings.TrimSpace(text)
	prefix, _, _ := strings.Cut(op, ".")
	result := "*"
	switch {
	case prefix == "cache" || strings.HasPrefix(op, "db.redis"):
		command, _, more := strings.Cut(text, " ")
		switch command = strings.ToUpper(command); command {
		case "GET", "SET", "MGET", "MSET", "HGET", "HSET", "HGETALL", "HMGET", "DEL", "EXISTS", "EXPIRE", "INCR", "DECR", "SETEX", "LPUSH", "RPUSH", "LPOP", "RPOP", "SADD", "ZADD", "TTL", "PING":
			result = command
			if more {
				result += " *"
			}
		}
	case prefix == "db" || sqlStart.MatchString(text):
		result = sqlDescription(text, system)
	case prefix == "http" || prefix == "resource":
		method := ""
		if prefix == "http" {
			method, text, _ = strings.Cut(text, " ")
			switch strings.ToUpper(method) {
			case "GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS", "CONNECT", "TRACE":
				method = strings.ToUpper(method) + " "
			default:
				return "*"
			}
		}
		result = method + "*"
		if u, err := url.Parse(text); err == nil {
			host := ""
			if u.Scheme == "http" || u.Scheme == "https" {
				host = u.Scheme + "://" + spanHost(u.Hostname())
				if port := u.Port(); port != "" {
					host += ":" + port
				}
				result = method + host
			}
			if prefix == "resource" && (host != "" || u.Scheme == "") {
				result = host + assetPath(u.EscapedPath(), op == "resource.img")
			}
		}
	default:
		if u, err := url.Parse(text); err == nil && u.IsAbs() && u.Host != "" {
			return spanText(rules, "description", u.Scheme+"://"+spanHost(u.Hostname()), 200)
		}
		result, _, _ = strings.Cut(text, "?")
		result, _, _ = strings.Cut(result, "#")
	}
	return rules.Text("description", strings.ReplaceAll(strings.ToValidUTF8(result, ""), "\x00", ""))
}

func spanHost(host string) string {
	if ip, err := netip.ParseAddr(host); err == nil {
		if host == "127.0.0.1" || host == "::1" {
			return host
		}
		if ip.Is4() {
			return "*.*.*.*"
		}
		return "*:*:*:*:*:*:*:*"
	}
	parts := strings.Split(strings.ToLower(host), ".")
	if len(parts) > 2 {
		return "*." + strings.Join(parts[len(parts)-2:], ".")
	}
	return strings.ToLower(host)
}

var assetExtension = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9]{0,7}$`)

func assetPath(path string, image bool) string {
	parts := strings.Split(path, "/")
	out := parts[:0]
	for i, part := range parts[:len(parts)-1] {
		switch part {
		case "_app", "_next", "_nuxt", "assets", "build", "cdn", "chunks", "dist", "files", "icons", "images", "img", "js", "lib", "media", "node_modules", "static", "svg", "webfonts", "webpack":
		default:
			if i != 0 || part != "" {
				part = "*"
			}
		}
		if part != "*" || len(out) == 0 || out[len(out)-1] != "*" {
			out = append(out, part)
		}
	}
	file := parts[len(parts)-1]
	var ext string
	if i := strings.LastIndexByte(file, '.'); i >= 0 && assetExtension.MatchString(file[i+1:]) {
		file, ext = file[:i], file[i:]
	}
	file = assetID.ReplaceAllString(file, "*")
	if image || len(file) > 25 || strings.ContainsAny(file, "0123456789&%#=+@") {
		file = "*"
	}
	return strings.Join(append(out, file+ext), "/")
}
