// Package sourcelinks builds links without contacting the repository.
package sourcelinks

import (
	"net/url"
	"strconv"
	"strings"
	"unicode"
)

type Rule struct {
	ID         int64  `json:"id"`
	Repository string `json:"repository"`
	URL        string `json:"url"`
	Provider   string `json:"provider"`
	Branch     string `json:"branch"`
	Stack      string `json:"stack"`
	Source     string `json:"source"`
	Revision   string `json:"-"`
}

func stackPath(file string) string {
	file = strings.ReplaceAll(file, `\`, "/")
	for _, prefix := range []string{"webpack:///", "app:///"} {
		file = strings.TrimPrefix(file, prefix)
	}
	return strings.TrimPrefix(file, "./")
}

// Check encoded separators and dot segments too. A proxy may decode them
// before the repository router does. Never clean a path across a root.
func safe(path string) bool {
	for range 4 {
		if strings.ContainsFunc(path, unicode.IsControl) || strings.Contains(path, `\`) {
			return false
		}
		for part := range strings.SplitSeq(path, "/") {
			if part == ".." || part == "." {
				return false
			}
		}
		decoded, err := url.PathUnescape(path)
		if err != nil || decoded == path {
			return true
		}
		path = decoded
	}
	return false
}

func (r *Rule) Normalize() bool {
	r.Stack = stackPath(r.Stack)
	if r.Stack != "" && !strings.HasSuffix(r.Stack, "/") {
		r.Stack += "/"
	}
	r.Source = strings.Trim(stackPath(r.Source), "/")
	r.URL = strings.TrimRight(r.URL, "/")
	u, err := url.Parse(r.URL)
	if err != nil || u.Hostname() == "" || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") ||
		strings.ContainsAny(r.URL, `?#\`) || !safe(u.Path) || !safe(r.Source) || !safe(r.Branch) || strings.TrimSpace(r.Branch) == "" {
		return false
	}
	r.URL = u.String()
	switch r.Provider {
	case "GitHub", "GitLab", "Bitbucket", "Gitea":
		return true
	}
	return false
}

// Link consumes the configured prefix before checking the remainder: source
// maps often start with a fixed number of ../ segments from the build folder.
func (r Rule) Link(file string, line int64) string {
	rest, ok := strings.CutPrefix(stackPath(file), r.Stack)
	rest = strings.TrimLeft(rest, "/")
	if !ok || line <= 0 || rest == "" || strings.HasSuffix(rest, "/") || !safe(rest) {
		return ""
	}
	if r.Source != "" {
		rest = r.Source + "/" + rest
	}
	ref := r.Revision
	if ref == "" {
		ref = r.Branch
	}
	if ref == "" || !safe(ref) {
		return ""
	}
	escapedRef := url.PathEscape(ref)
	if r.Revision == "" {
		escapedRef = escapeSegments(ref)
	}
	route, anchor := "blob/", "#L"
	switch r.Provider {
	case "GitHub":
	case "GitLab":
		route = "-/blob/"
	case "Bitbucket":
		route, anchor = "src/", "#lines-"
		if r.Revision == "" {
			escapedRef = "HEAD"
			anchor = "?at=" + url.QueryEscape(ref) + anchor
		}
	case "Gitea":
		route = "src/commit/"
		if r.Revision == "" {
			route = "src/branch/"
		}
	default:
		return ""
	}
	return strings.TrimRight(r.URL, "/") + "/" + route + escapedRef + "/" + escapeSegments(rest) + anchor + strconv.FormatInt(line, 10)
}

func escapeSegments(path string) string {
	parts := strings.Split(path, "/")
	for i, part := range parts {
		parts[i] = url.PathEscape(part)
	}
	return strings.Join(parts, "/")
}

// FramePath recovers directories carried separately by some SDKs.
func FramePath(platform, sdk, module, pkg, path, file string) string {
	if path == "" {
		return file
	}
	switch platform {
	case "java":
		if i := strings.LastIndexByte(module, '.'); i > 0 {
			if strings.Contains(path, "$") || !strings.Contains(path, ".") {
				class, _, _ := strings.Cut(module, "$")
				return strings.ReplaceAll(class, ".", "/")
			}
			return strings.ReplaceAll(module[:i], ".", "/") + "/" + path
		}
	case "cocoa":
		if pkg != "" {
			if _, tail, ok := strings.Cut("/"+path, "/"+pkg+"/"); ok {
				return pkg + "/" + tail
			}
		}
	case "other":
		name, _, _ := strings.Cut(sdk, " ")
		if name == "sentry.dart.flutter" && pkg != "" {
			if tail, ok := strings.CutPrefix(path, "package:"+pkg+"/"); ok {
				return tail
			}
		}
	}
	return file
}
