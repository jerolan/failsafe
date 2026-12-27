package events

import (
	"cmp"
	"regexp"
	"strings"
	"unicode/utf8"
)

// Keep this small: these paths identify dependencies even when an SDK
// labels everything in a bundle as application code.
var dependency = regexp.MustCompile(`(^|[/\\])(node_modules|bower_components|site-packages|dist-packages|vendor|gems|pkg[/\\]mod|\.nuget[/\\]packages)([/\\]|$)`)

func library(file, path, module string) bool {
	return dependency.MatchString(file) || dependency.MatchString(path) || dependency.MatchString(module) ||
		strings.HasPrefix(module, "node:internal/") || strings.HasPrefix(module, "java.") || strings.HasPrefix(module, "sun.reflect.")
}

var generated = regexp.MustCompile(`(GeneratedMethodAccessor|\$\$EnhancerBy\w+\$\$|\$\$FastClassBy\w+\$\$|\$HibernateProxy\$|_\$\$_javassist_)[a-zA-Z0-9]+`)
var erb = regexp.MustCompile(`_+\d+_\d+$`)

func basename(file string) string {
	return file[strings.LastIndexAny(file, `/\`)+1:]
}

func (f Frame) parts(platform string, single bool) (string, string, string) {
	platform = cmp.Or(f.Platform, platform)
	path := cmp.Or(f.Path, f.Filename)
	url := strings.HasPrefix(path, "http://") || strings.HasPrefix(path, "https://") || strings.HasPrefix(path, "blob:") || strings.HasPrefix(path, "applewebdata:")
	file := strings.ToLower(basename(f.Filename))
	if url || file == "<anonymous>" || file == "[native code]" {
		file = ""
	}
	module, fn, code := f.Module, cmp.Or(f.Function, f.Raw), ""
	switch platform {
	case "python", "javascript", "node", "ruby", "php":
		if utf8.RuneCountInString(f.Code) <= 120 {
			code = clean(f.Code)
		}
	}
	switch platform {
	case "javascript", "node":
		fn = fn[strings.LastIndexByte(fn, '.')+1:]
		if fn == "eval" || path == "[native code]" || path == "native code" || path == "eval code" || path == "<anonymous>" || single && f.Function == "" && !url && !strings.HasPrefix(path, "file:") {
			return "", "", ""
		}
		if url && f.Function == "" {
			code = ""
		}
		if fn == "?" || fn == "<anonymous>" || fn == "<anonymous function>" || fn == "Anonymous function" || strings.HasSuffix(fn, "/<") || code != "" && f.Data.SourceMap != "" {
			fn = ""
		}
		if platform == "javascript" && strings.Contains(module, "/") && strings.HasSuffix(path, module) {
			module = ""
		}
	case "java":
		if strings.Contains(module, "$$Lambda$") {
			module = ""
		}
		module = generated.ReplaceAllString(module, "$1")
		if strings.HasPrefix(fn, "lambda$") {
			fn = ""
		}
	case "ruby":
		fn = erb.ReplaceAllString(fn, "")
		if strings.HasPrefix(fn, "block ") {
			fn = "block"
		}
	case "php":
		if strings.HasPrefix(fn, "[Anonymous") || strings.HasPrefix(fn, "class@anonymous\x00") {
			fn = ""
		} else if i := strings.LastIndex(fn, "::"); i >= 0 && strings.HasPrefix(fn, "class@anonymous") {
			fn = fn[i+2:]
		}
	case "csharp":
		fn = cmp.Or(f.Raw, fn)
	}
	return cmp.Or(module, file), fn, code
}

func (s Stacktrace) group(platform string, app bool) []string {
	var parts []string
	var prev Frame
	for i, f := range s.Frames {
		repeated := i > 0 && f.Path == prev.Path && f.Package == prev.Package && f.Module == prev.Module && f.Filename == prev.Filename && f.Function == prev.Function && f.Line == prev.Line && f.Column == prev.Column
		prev = f
		if repeated || app && !f.InApp {
			continue
		}
		file, fn, code := f.parts(platform, len(s.Frames) == 1)
		if file != "" || fn != "" || code != "" {
			parts = append(parts, file, fn, code)
		}
	}
	return parts
}
