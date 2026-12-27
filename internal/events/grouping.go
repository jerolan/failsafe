package events

import (
	"cmp"
	"crypto/sha256"
	"encoding/binary"
	"slices"
	"strings"
)

// Keep the original length-delimited encoding for SDK fingerprints.
func digest(parts ...string) [16]byte {
	var input []byte
	for _, part := range parts {
		input = binary.AppendUvarint(input, uint64(len(part)))
		input = append(input, part...)
	}
	sum := sha256.Sum256(input)
	return [16]byte(sum[:16])
}

func key(parts ...string) string {
	h := digest(parts...)
	return string(h[:])
}

func (p Payload) thread() Stacktrace {
	for _, matches := range []func(Thread) bool{
		func(t Thread) bool { return t.Crashed },
		func(t Thread) bool { return t.Current },
		func(t Thread) bool { return true },
	} {
		var stack Stacktrace
		n := 0
		for _, t := range p.Threads {
			if matches(t) {
				n++
				stack = t.Stacktrace
			}
		}
		if n == 1 {
			return stack
		}
	}
	return Stacktrace{}
}

func (p Payload) group(s *Summary, message string) int {
	main := len(p.Exceptions) - 1
	var last Exception
	var app, system string
	if main >= 0 {
		last = p.Exceptions[main]
		// Some SDKs put the crash stack only on the associated thread.
		if len(last.Stacktrace.Frames) == 0 {
			stack := p.thread()
			for _, t := range p.Threads {
				if last.ThreadID != "" && last.ThreadID == t.ID {
					stack = t.Stacktrace
					break
				}
			}
			last.Stacktrace = stack
			p.Exceptions[main] = last
		}
		var hasApp, hasSystem bool
		app, hasApp, main = p.chain(true)
		system, hasSystem, _ = p.chain(false)
		if !hasApp && hasSystem {
			app = ""
		}
	} else {
		for _, stack := range []Stacktrace{p.thread(), p.Stacktrace} {
			if parts := stack.group(p.Platform, false); len(parts) > 0 {
				system = key(parts...)
				if calls := stack.group(p.Platform, true); len(calls) > 0 {
					app = key(calls...)
				}
				last.Stacktrace = stack
				break
			}
		}
	}
	switch {
	case app == "" && system == "":
		s.Variants = "default"
		switch {
		case p.Template.File != "" || p.Template.Code != "":
			app = key("template", p.Template.File, p.Template.Code)
		case p.CSP.Directive != "":
			app = key("csp", p.CSP.Directive, p.CSP.Blocked)
		case p.HPKP.Host != "":
			app = key("hpkp", p.HPKP.Host)
		case p.ExpectStaple.Host != "":
			app = key("expect-staple", p.ExpectStaple.Host)
		case p.ExpectCT.Host != "":
			app = key("expect-ct", p.ExpectCT.Host)
		case message != "":
			app = key("message", normalized(cmp.Or(p.LogEntry.Message, p.Message.Message, message)))
		default:
			s.Variants, app = "fallback", key("empty")
		}
		system = app
	case app == "":
		s.Variants, app = "system", system
	case app == system:
		s.Variants = "app"
	default:
		s.Variants = "app,system"
	}
	if last.Type == "ChunkLoadError" && (p.Platform == "javascript" || p.Platform == "node") {
		s.Variants, app = "built_in_fingerprint", key("ChunkLoadError")
		system = app
	}
	s.Fingerprint, s.System = digest("group", app), digest("group", system)
	if len(p.Fingerprint) > 0 {
		p.custom(s, last, message)
	}
	return main
}

func (p Payload) chain(app bool) (string, bool, int) {
	var parts []string
	stacked := false
	main := len(p.Exceptions) - 1
	ids := make(map[text]int)
	for i, e := range p.Exceptions {
		if e.Mechanism.ID != "" {
			ids[e.Mechanism.ID] = i
		}
		kind := string(e.Type)
		if e.Mechanism.Synthetic {
			kind = ""
		}
		calls := e.Stacktrace.group(p.Platform, app)
		ns := e.Mechanism.Meta.Error
		value := ""
		if len(calls) > 0 {
			stacked = true
		} else if ns.Domain == "" && ns.Code == "" {
			value = normalized(string(e.Value))
		}
		parts = append(parts, key(kind, value, ns.Domain, string(ns.Code), key(calls...)))
	}
	if len(ids) == len(parts) && !(p.Platform == "python" && strings.HasPrefix(p.SDK.Version, "3")) {
		parts, main = p.distinct(parts, ids)
	}
	return key(parts...), stacked, main
}

// A group with one distinct cause represents that cause. Keep the original
// order for ordinary chains and fall back to it for malformed parent links.
func (p Payload) distinct(parts []string, ids map[text]int) ([]string, int) {
	main := len(parts) - 1
	children := make([][]int, len(parts))
	root := -1
	for i, e := range p.Exceptions {
		if e.Mechanism.Parent == "" {
			if root >= 0 {
				return parts, main
			}
			root = i
			continue
		}
		parent, ok := ids[e.Mechanism.Parent]
		if !ok || parent == i {
			return parts, main
		}
		children[parent] = append(children[parent], i)
		wrapper := p.Exceptions[parent]
		if wrapper.Module == "io.reactivex.rxjava3.exceptions" && (wrapper.Type == "OnErrorNotImplementedException" || wrapper.Type == "CompositeException" || wrapper.Type == "UndeliverableException") {
			main = i
		}
		if e.Module == "kotlinx.coroutines.internal" && e.Type == "DiagnosticCoroutineContextException" || e.Module == "androidx.compose.runtime.tooling" && e.Type == "DiagnosticComposeException" {
			main = parent
		}
	}
	if root < 0 || !p.Exceptions[root].Mechanism.Group {
		return parts, main
	}
	// Walk iteratively: exception depth is controlled by the sender. Each
	// child has just one parent, so cycles cannot be reached from a root.
	pending := []int{root}
	unique := make(map[string]int)
	var path []string
	for len(pending) > 0 {
		i := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		if p.Exceptions[i].Mechanism.Group {
			pending = append(pending, children[i]...)
		} else if _, seen := unique[parts[i]]; !seen {
			unique[parts[i]] = i
			path = append(path, parts[i])
		}
	}
	switch len(path) {
	case 0:
		return parts, main
	case 1:
		main = unique[path[0]]
		for i := main; len(children[i]) > 0; {
			i = children[i][len(children[i])-1]
			path = append(path, parts[i])
		}
		slices.Reverse(path)
	default:
		slices.Sort(path)
		path = append(path, parts[root])
	}
	return path, main
}

func (p Payload) custom(s *Summary, last Exception, message string) {
	var f Frame
	if frames := last.Stacktrace.Frames; len(frames) > 0 {
		f = frames[len(frames)-1]
	}
	vars := map[string]string{
		"type": cmp.Or(string(last.Type), "<no-type>"), "value": cmp.Or(string(last.Value), "<no-value>"),
		"transaction": cmp.Or(p.Transaction, "<no-transaction>"), "function": cmp.Or(f.Function, "<no-function>"),
		"module": cmp.Or(f.Module, "<no-module>"), "package": cmp.Or(basename(f.Package), "<no-package>"),
		"path": cmp.Or(f.Path, f.Filename, "<no-abs-path>"), "stack.filename": cmp.Or(f.Filename, f.Path, "<no-filename>"),
		"level": s.Level, "logger": cmp.Or(p.Logger, "<no-logger>"), "message": cmp.Or(message, "<no-message>"),
	}
	for _, tag := range p.Tags {
		vars["tags."+tag.Key] = tag.Value
	}
	vars["raw_value"] = vars["value"]
	vars["raw_message"] = cmp.Or(message, string(last.Value), "<no-message>")
	vars["message"] = parameterize(vars["raw_message"])
	vars["value"] = parameterize(vars["raw_value"])
	// A short variable can refer to the entire message many times. Bound
	// expansion to the event limit, leaving excess references literal.
	remaining := 1 << 20
	var a, b []string
	hybrid := false
	for _, part := range p.Fingerprint {
		v := string(part)
		if len(v) >= 4 && strings.HasPrefix(v, "{{") && strings.HasSuffix(v, "}}") {
			name := strings.TrimSpace(v[2 : len(v)-2])
			if name == "default" {
				if len(p.Fingerprint) == 1 {
					return
				}
				hybrid = true
				a, b = append(a, string(s.Fingerprint[:])), append(b, string(s.System[:]))
				continue
			}
			switch name {
			case "error.type":
				name = "type"
			case "error.value":
				name = "value"
			case "error.raw_value":
				name = "raw_value"
			case "stack.abs_path":
				name = "path"
			case "stack.module", "stack.package", "stack.function":
				name = name[6:]
			}
			if value, ok := vars[name]; ok && len(value) <= remaining {
				remaining -= len(value)
				v = value
			} else if strings.HasPrefix(name, "tags.") {
				v = "<no-value-for-tag-" + name[5:] + ">"
			}
		}
		a, b = append(a, v), append(b, v)
	}
	if !hybrid {
		s.Variants = "custom_client_fingerprint"
	}
	s.Fingerprint, s.System = digest(a...), digest(b...)
}
