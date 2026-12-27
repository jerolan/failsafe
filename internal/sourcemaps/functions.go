package sourcemaps

import (
	"slices"
	"strings"
)

// identifier is a name in a generated file.
type identifier struct {
	text string
	at   position
}

// function is a function in a generated file, with the names that lead to it,
// for example a class and a method.
type function struct {
	from, to    position
	path        []identifier
	constructor bool
	parent      int32
}

// functions has all functions of a file in the order of their start.
type functions []function

const (
	// Real files stay far below these limits.
	maxDepth     = 10_000
	maxFunctions = 1_000_000
	// maxWasted limits the text to read again after a "/" that starts no regular
	// expression. Correct code almost never has one.
	maxWasted = 64 << 20
)

// size is about the memory that the functions need.
func (all functions) size() int64 {
	size := int64(0)
	for _, f := range all {
		size += 64
		for _, id := range f.path {
			size += 32 + int64(len(id.text))
		}
	}
	return size
}

// find returns the innermost function at a place.
func (all functions) find(at position) *function {
	i, _ := slices.BinarySearchFunc(all, at, func(f function, at position) int {
		if f.from.compare(at) <= 0 {
			return -1
		}
		return 1
	})
	for i--; i >= 0; i = int(all[i].parent) {
		if at.compare(all[i].to) < 0 {
			return &all[i]
		}
	}
	return nil
}

// name returns the original name of a function.
func (f *function) name(m *sourceMap) string {
	parts := make([]string, len(f.path))
	for i, id := range f.path {
		parts[i] = m.name(id)
	}
	name := strings.Join(parts, ".")
	switch {
	case name == "":
		return "<anonymous>"
	case f.constructor:
		return "new " + name
	}
	return name
}

type kind uint8

const (
	none kind = iota
	word
	literal // a number, text, or regular expression
	sign
)

type token struct {
	kind    kind
	text    string
	at      position
	newline bool // a line break is before it
}

func (t token) is(text string) bool { return t.kind != literal && t.text == text }

type shape uint8

const (
	block shape = iota
	object
	class
	body  // of a function
	group // ( or [
	template
)

// bracket is an open bracket and what the scanner knows about its inside.
type bracket struct {
	shape shape
	path  []identifier // the name of an object or a class
	// opened is the function whose body this is, or -1.
	opened int
	// arrows are the functions without braces that are still open here.
	arrows []arrow
	// questions counts the conditions that wait for their colon.
	questions int
	// class is a class whose body is not open yet.
	class   *head
	control bool // of an if, for, while, or with
	head    *head
}

type arrow struct{ function, questions int }

// head is the start of a function, before its body.
type head struct {
	from        position
	path        []identifier
	constructor bool
	function    bool // not possible as an arrow function
}

// scanner finds functions without a complete parser. It must accept each file,
// also files that are not JavaScript. A wrong guess only gives a wrong name.
type scanner struct {
	wasted int // see maxWasted
	text   string
	offset int
	at     position

	// recent has the last tokens, with the newest at index count-1.
	recent [16]token
	count  int
	stack  []bracket
	closed bracket // the bracket that closed last
	arrow  *head   // an arrow whose body starts now
	found  functions
}

// scanFunctions finds the functions of a generated file.
func scanFunctions(text string) functions {
	s := &scanner{text: text, stack: []bracket{{opened: -1}}}
	if strings.HasPrefix(text, "#!") {
		s.move(max(strings.IndexByte(text, '\n'), 0))
	}
	for s.step() {
		if len(s.stack) > maxDepth || len(s.found) > maxFunctions {
			return nil
		}
	}
	for len(s.stack) > 0 {
		s.close(s.at)
	}
	slices.SortStableFunc(s.found, func(a, b function) int {
		if order := a.from.compare(b.from); order != 0 {
			return order
		}
		return b.to.compare(a.to)
	})
	var open []int32
	for i := range s.found {
		for len(open) > 0 && s.found[open[len(open)-1]].to.compare(s.found[i].from) <= 0 {
			open = open[:len(open)-1]
		}
		s.found[i].parent = -1
		if len(open) > 0 {
			s.found[i].parent = open[len(open)-1]
		}
		open = append(open, int32(i))
	}
	return slices.Clip(s.found)
}

// move goes forward and counts lines and columns.
func (s *scanner) move(n int) {
	for _, c := range []byte(s.text[s.offset : s.offset+n]) {
		switch {
		case c == '\n':
			s.at = position{line: s.at.line + 1}
		case c < 0x80 || c >= 0xC0:
			s.at.column++
			if c >= 0xF0 {
				s.at.column++
			}
		}
	}
	s.offset += n
}

// last returns a recent token. Zero is the newest one.
func (s *scanner) last(back int) token {
	if back >= s.count || back >= len(s.recent) {
		return token{}
	}
	return s.recent[(s.count-1-back)%len(s.recent)]
}

func (s *scanner) push(t token) {
	s.recent[s.count%len(s.recent)] = t
	s.count++
}

func (s *scanner) top() *bracket { return &s.stack[len(s.stack)-1] }

func isWord(c byte) bool {
	return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '$' || c >= 0x80
}

// step reads one token. It returns false at the end.
func (s *scanner) step() bool {
	newline := false
	for s.offset < len(s.text) {
		rest := s.text[s.offset:]
		switch c := rest[0]; {
		case c == '\n':
			newline = true
			s.move(1)
			continue
		case c <= ' ':
			s.move(1)
			continue
		case strings.HasPrefix(rest, "//"):
			s.move(until(rest, "\n", 0))
			continue
		case strings.HasPrefix(rest, "/*"):
			s.move(until(rest[2:], "*/", 2) + 2)
			continue
		}
		break
	}
	if s.offset >= len(s.text) {
		return false
	}
	rest := s.text[s.offset:]
	t := token{at: s.at, newline: newline, kind: sign}
	n := 1
	switch c := rest[0]; {
	case isWord(c) || c == '#' || c == '@' || c == '\\':
		for n < len(rest) && (isWord(rest[n]) || rest[n] == '\\') {
			n++
		}
		t.kind = word
		if c >= '0' && c <= '9' {
			t.kind = literal
		}
	case c == '"' || c == '\'':
		t.kind, n = literal, quoted(rest, c)
	case c == '`':
		s.before(t)
		s.template(1)
		return true
	case c == '/' && s.regularExpression():
		if end := s.regexEnd(rest); end > 0 {
			t.kind, n = literal, end
		}
	case strings.HasPrefix(rest, "=>") || strings.HasPrefix(rest, "??") || strings.HasPrefix(rest, "=="):
		n = 2
	case strings.HasPrefix(rest, "..."):
		n = 3
	case strings.HasPrefix(rest, "?.") && !(len(rest) > 2 && rest[2] >= '0' && rest[2] <= '9'):
		n = 2
	case strings.IndexByte("<>!+-*/%&|^", c) >= 0:
		// Together with a following "=", so that "=" is always an assignment.
		for n < len(rest) && n < 4 && (rest[n] == c || rest[n] == '=') {
			n++
		}
	}
	t.text = rest[:n]
	s.before(t)
	s.token(t)
	s.move(n)
	s.push(t)
	return true
}

func until(text, end string, extra int) int {
	if at := strings.Index(text, end); at >= 0 {
		return at + extra
	}
	return len(text)
}

func quoted(text string, quote byte) int {
	for i := 1; i < len(text); i++ {
		switch text[i] {
		case '\\':
			i++
		case quote:
			return i + 1
		case '\n':
			return i
		}
	}
	return len(text)
}

func (s *scanner) regexEnd(text string) int {
	if s.wasted > maxWasted {
		return 0
	}
	set := false
	for i := 1; i < len(text); i++ {
		switch text[i] {
		case '\\':
			i++
		case '[':
			set = true
		case ']':
			set = false
		case '\n':
			s.wasted += i
			return 0
		case '/':
			if !set {
				for i++; i < len(text) && isWord(text[i]); i++ {
				}
				return i
			}
		}
	}
	s.wasted += len(text)
	return 0
}

// template reads the text of a template up to its end or up to "${".
func (s *scanner) template(from int) {
	rest := s.text[s.offset:]
	for i := from; i < len(rest); i++ {
		switch {
		case rest[i] == '\\':
			i++
		case rest[i] == '`':
			s.push(token{kind: literal, at: s.at})
			s.move(i + 1)
			return
		case rest[i] == '$' && i+1 < len(rest) && rest[i+1] == '{':
			s.move(i + 2)
			s.stack = append(s.stack, bracket{shape: template, opened: -1})
			s.push(token{kind: sign, text: "(", at: s.at})
			return
		}
	}
	s.move(len(rest))
}

// These words do not end an expression.
var operators = set("return typeof case in of delete void throw new else do instanceof yield await extends default")

// reserved words cannot be the name of a variable or a function.
var reserved = set("async await break case catch class const continue debugger default delete do else export extends finally for function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield")

var control = set("if for while with switch catch")

func set(words string) map[string]bool {
	all := map[string]bool{}
	for _, word := range strings.Fields(words) {
		all[word] = true
	}
	return all
}

// regularExpression tells whether a slash can start a regular expression here.
func (s *scanner) regularExpression() bool {
	last := s.last(0)
	switch last.kind {
	case none:
		return true
	case literal:
		return false
	case word:
		return operators[last.text] && !s.last(1).is(".")
	}
	switch last.text {
	case ")":
		return s.closed.control
	case "]", "++", "--":
		return false
	case "}":
		return s.closed.shape == block || s.closed.shape == body
	}
	return true
}

// before ends what the next token ends.
func (s *scanner) before(t token) {
	if s.arrow != nil {
		if !t.is("{") {
			top := s.top()
			top.arrows = append(top.arrows, arrow{s.open(s.arrow), top.questions})
			s.arrow = nil
		}
		return
	}
	// The line can end a statement that has no semicolon.
	if top := s.top(); len(top.arrows) > 0 && t.newline && t.kind == word && (top.shape == block || top.shape == body) && reserved[t.text] && !operators[t.text] {
		s.endArrows(top, 0, t.at)
	}
}

func (s *scanner) endArrows(b *bracket, keep int, at position) {
	for _, a := range b.arrows[keep:] {
		s.found[a.function].to = at
	}
	b.arrows = b.arrows[:keep]
}

// open adds a function. Its end is not known yet.
func (s *scanner) open(h *head) int {
	// A copy, because a part of the text keeps all of it in memory.
	path := slices.Clone(h.path)
	for i := range path {
		path[i].text = strings.Clone(path[i].text)
	}
	s.found = append(s.found, function{from: h.from, path: path, constructor: h.constructor})
	return len(s.found) - 1
}

func (s *scanner) close(at position) {
	top := s.top()
	s.endArrows(top, 0, at)
	if top.opened >= 0 {
		s.found[top.opened].to = at
	}
	s.closed = *top
	s.stack = s.stack[:len(s.stack)-1]
}

func (s *scanner) token(t token) {
	top := s.top()
	switch {
	case t.kind == word:
		if t.text == "class" && !s.last(0).is(".") && !s.last(0).is("?.") {
			top.class = &head{from: t.at, path: s.target(0)}
		} else if top.class != nil && s.last(0).is("class") && t.text != "extends" {
			top.class.path = []identifier{named(t)}
		}
	case t.kind != sign:
	case t.text == "(":
		h, isControl := s.head()
		if s.last(0).is("class") {
			top.class = nil // a method with the name "class"
		}
		s.stack = append(s.stack, bracket{shape: group, opened: -1, head: h, control: isControl})
	case t.text == "[":
		s.stack = append(s.stack, bracket{shape: group, opened: -1})
	case t.text == "{":
		s.brace()
	case t.text == ")" || t.text == "]" || t.text == "}":
		if len(s.stack) == 1 {
			return
		}
		s.close(t.at)
		if s.closed.shape == template {
			s.template(1)
			// The caller moves over one more character.
			s.offset--
			if s.at.column > 0 {
				s.at.column--
			}
		}
	case t.text == "=>":
		if last := s.last(0); last.is(")") && s.closed.head != nil {
			s.arrow = s.closed.head
		} else if last.kind == word {
			h := &head{from: last.at}
			back := 1
			if s.last(1).is("async") {
				h.from, back = s.last(1).at, 2
			}
			h.path = s.target(back)
			s.arrow = h
		}
	case t.text == ",":
		s.endArrows(top, 0, t.at)
	case t.text == ";":
		s.endArrows(top, 0, t.at)
		top.questions, top.class = 0, nil
	case t.text == "?":
		top.questions++
	case t.text == ":":
		top.class = nil // a property with the name "class"
		if top.questions > 0 {
			top.questions--
			// An arrow function in a condition ends at the colon.
			for i, a := range top.arrows {
				if a.questions > top.questions {
					s.endArrows(top, i, t.at)
					break
				}
			}
		}
	}
}

func named(t token) identifier { return identifier{strings.Clone(t.text), t.at} }

// brace finds out what a "{" opens.
func (s *scanner) brace() {
	top, last := s.top(), s.last(0)
	b := bracket{opened: -1}
	switch {
	case s.arrow != nil:
		b.shape, b.opened = body, s.open(s.arrow)
		s.arrow = nil
	case top.class != nil:
		b.shape, b.path = class, top.class.path
		top.class = nil
	case last.is(")"):
		if h := s.closed.head; h != nil && h.function {
			b.shape, b.opened = body, s.open(h)
		}
	case last.kind == none || last.kind == literal:
	case last.kind == word:
		if operators[last.text] && last.text != "else" && last.text != "do" {
			b.shape = object
		}
	case last.is(":"):
		// The other possibility is a label, or a case of a switch.
		if top.shape != block && top.shape != body || s.condition() {
			b.shape, b.path = object, s.target(0)
		}
	case !last.is(";") && !last.is("{") && !last.is("}") && !last.is("]"):
		b.shape, b.path = object, s.target(0)
	}
	s.stack = append(s.stack, b)
}

// condition tells whether the newest colon belongs to a condition. A case has
// its keyword before the value.
func (s *scanner) condition() bool {
	for back := 1; back < len(s.recent); back++ {
		switch t := s.last(back); {
		case t.is("case") || t.is("default") || t.kind == none || t.is(";") || t.is("{") || t.is("}"):
			return false
		case t.is("?"):
			return true
		}
	}
	return false
}

// head describes the function that can start at a "(". The second result tells
// whether the parentheses belong to a statement, for example an if.
func (s *scanner) head() (*head, bool) {
	top, last := s.top(), s.last(0)
	keyword := func(back int) (int, bool) { // finds "function" or "function*"
		if s.last(back).is("*") {
			back++
		}
		return back, s.last(back).is("function") && !s.last(back+1).is(".")
	}
	start := func(back int) (position, int) { // includes "async"
		if s.last(back + 1).is("async") {
			back++
		}
		return s.last(back).at, back + 1
	}
	if back, ok := keyword(0); ok {
		from, before := start(back)
		return &head{from: from, path: s.target(before), function: true}, false
	}
	if last.kind == word {
		if back, ok := keyword(1); ok {
			from, _ := start(back)
			return &head{from: from, path: []identifier{named(last)}, function: true}, false
		}
	}
	if (top.shape == class || top.shape == object) && (last.kind == word || last.kind == literal || last.is("]")) {
		// The name of a method is the first thing in its place.
		back := 1
		for back < 4 && (s.last(back).is("async") || s.last(back).is("get") || s.last(back).is("set") || s.last(back).is("static") || s.last(back).is("*")) {
			back++
		}
		first := s.last(back)
		if last.is("]") || first.is("{") || first.is(",") || first.is(";") || first.is("}") || first.newline && top.shape == class {
			h := &head{from: s.last(back - 1).at, function: true}
			if last.is("]") {
				h.from = s.at
				return h, false
			}
			h.path = append(slices.Clip(top.path), property(last))
			if top.shape == class && last.is("constructor") {
				h.path, h.constructor = top.path, true
			}
			return h, false
		}
	}
	if last.kind == word && control[last.text] && !s.last(1).is(".") {
		return nil, true
	}
	h, before := &head{from: s.at}, 0
	if last.is("async") {
		h.from, before = last.at, 1
	}
	h.path = s.target(before)
	return h, false
}

// property returns the name of a property, which can have quotes.
func property(t token) identifier {
	id := named(t)
	if t.kind == literal && len(id.text) > 1 && (id.text[0] == '"' || id.text[0] == '\'') {
		id.text = id.text[1 : len(id.text)-1]
	}
	return id
}

// target returns the name that a value gets, from the tokens before it: a
// variable, a property, or a field of a class.
func (s *scanner) target(back int) []identifier {
	top := s.top()
	switch t := s.last(back); {
	case t.is(":") && top.shape == object:
		key, first := s.last(back+1), s.last(back+2)
		if (key.kind == word || key.kind == literal) && (first.is("{") || first.is(",")) {
			return append(slices.Clip(top.path), property(key))
		}
	case t.is("="):
		back++
		if name := s.last(back); top.shape == class && (name.kind == word || name.kind == literal) {
			return append(slices.Clip(top.path), property(name))
		}
		var path []identifier
		for len(path) < 5 && s.last(back).kind == word && !reserved[s.last(back).text] {
			path = append(path, named(s.last(back)))
			if !s.last(back + 1).is(".") {
				break
			}
			back += 2
		}
		slices.Reverse(path)
		return path
	}
	return nil
}
