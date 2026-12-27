package events

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"
)

// ErrNotObject means that the data is not a JSON object.
var ErrNotObject = errors.New("the event is not a JSON object")

// Payload has the fields of an event that Failsafe uses. SDKs also send
// unusual data, so a field that has a wrong type is empty.
type Payload struct {
	EventID     string          `json:"event_id"`
	Platform    string          `json:"platform"`
	Level       string          `json:"level"`
	Transaction string          `json:"transaction"`
	Culprit     string          `json:"culprit"` // the old name of the transaction
	Message     Message         `json:"message"`
	LogEntry    Message         `json:"logentry"`
	Exceptions  list[Exception] `json:"exception"`
	Threads     list[Thread]    `json:"threads"`
	Stacktrace  Stacktrace      `json:"stacktrace"`
	Fingerprint []text          `json:"fingerprint"`
	Dist        text            `json:"dist"`
	DebugMeta   struct {
		Images []Image `json:"images"`
	} `json:"debug_meta"`
	labels
}

// Exception is one error. The last one in an event is the one that the
// application saw, and the ones before it are its causes.
type Exception struct {
	Type       text       `json:"type"`
	Value      text       `json:"value"`
	Module     string     `json:"module"`
	ThreadID   text       `json:"thread_id"`
	Stacktrace Stacktrace `json:"stacktrace"`
	Mechanism  struct {
		// The SDK made this exception only to get a stack trace.
		Synthetic bool `json:"synthetic"`
	} `json:"mechanism"`
}

// Thread is one thread of the application.
type Thread struct {
	ID         text       `json:"id"`
	Current    bool       `json:"current"`
	Stacktrace Stacktrace `json:"stacktrace"`
}

// Stacktrace has the most recent call last.
type Stacktrace struct {
	Frames []Frame `json:"frames"`
}

// Image connects a generated file to its debug ID.
type Image struct {
	Type     string `json:"type"`
	CodeFile string `json:"code_file"`
	DebugID  string `json:"debug_id"`
}

// Frame is one call.
type Frame struct {
	Path     string `json:"abs_path"`
	Line     number `json:"lineno"`
	Column   number `json:"colno"`
	Platform string `json:"platform"`
	Module   string `json:"module"`
	Filename string `json:"filename"`
	Function string `json:"function"`
	Code     string `json:"context_line"`
	InApp    bool   `json:"in_app"`
}

// Read decodes an event.
func Read(data []byte) (Payload, error) {
	var payload Payload
	if !bytes.HasPrefix(bytes.TrimLeft(data, " \t\r\n"), []byte("{")) {
		return payload, ErrNotObject
	}
	err := json.Unmarshal(data, &payload)
	var wrongType *json.UnmarshalTypeError
	if err != nil && !errors.As(err, &wrongType) {
		return Payload{}, ErrNotObject
	}
	return payload, nil
}

// addThreadStacks gives an exception the stack trace of its thread. Some SDKs
// send it only there.
func (p *Payload) addThreadStacks() {
	for i := range p.Exceptions {
		exception := &p.Exceptions[i]
		if len(exception.Stacktrace.Frames) > 0 {
			continue
		}
		at := slices.IndexFunc(p.Threads, func(t Thread) bool { return exception.ThreadID != "" && t.ID == exception.ThreadID })
		if at < 0 {
			at = slices.IndexFunc(p.Threads, func(t Thread) bool { return t.Current })
		}
		if at >= 0 {
			exception.Stacktrace = p.Threads[at].Stacktrace
		}
	}
}

// Summary is what an issue shows about its events, and the fingerprint that
// decides which issue an event belongs to.
type Summary struct {
	Title, Culprit, Level string
	// Search is the text that a search finds, in lowercase.
	Search      string
	Fingerprint [16]byte
}

// Summary finds the title and the place of the problem. Events that have the
// same title, place, and kind belong to the same issue. A synthetic error
// belongs to the issue of its stack trace. An SDK can send its own fingerprint.
func (p Payload) Summary() Summary {
	p.addThreadStacks()
	kind, title := "error", ""
	var stack []string
	exceptions := slices.DeleteFunc(slices.Clone(p.Exceptions), func(e Exception) bool { return e.Type == "" && e.Value == "" && len(e.Stacktrace.Frames) == 0 })
	if len(exceptions) > 0 {
		last := exceptions[len(exceptions)-1]
		title = last.title()
		if last.Mechanism.Synthetic {
			// This is how JavaScript SDKs send a message.
			stack = last.Stacktrace.group()
		}
	} else {
		kind = "message"
		title = p.message()
	}
	s := Summary{Title: short(title, 100), Culprit: short(p.culprit(exceptions), 200), Level: level(p.Level)}
	if s.Title == "" {
		s.Title = "<untitled>"
	}
	found := []string{s.Title, s.Culprit}
	for _, exception := range slices.Backward(exceptions) {
		found = append(found, clean(string(exception.Type+": "+exception.Value)))
	}
	s.Search = strings.ToLower(short(strings.Join(append(found, clean(p.message())), "\n"), 4000))

	own := []string{kind, s.Title, s.Culprit}
	if len(stack) > 0 {
		own = append([]string{"stack"}, stack...)
	}
	parts := []string{}
	for _, part := range p.Fingerprint {
		if defaultPart.MatchString(string(part)) {
			parts = append(parts, own...)
		} else {
			parts = append(parts, string(part))
		}
	}
	if len(parts) == 0 {
		parts = own
	}
	var input []byte
	for _, part := range parts {
		input = binary.AppendUvarint(input, uint64(len(part)))
		input = append(input, part...)
	}
	hash := sha256.Sum256(input)
	copy(s.Fingerprint[:], hash[:])
	return s
}

func (p Payload) message() string {
	if message := p.Message.text(); message != "" {
		return message
	}
	return p.LogEntry.text()
}

var defaultPart = regexp.MustCompile(`^\{\{\s*default\s*\}\}$`)

func (e Exception) title() string {
	value := firstLine(string(e.Value))
	if e.Mechanism.Synthetic {
		// The type is an invention of the SDK. Sentry and GlitchTip both prefer
		// the function to the message.
		if frame := e.Stacktrace.find(func(f Frame) string { return f.Function }); frame != "" {
			return frame
		}
	}
	kind := string(e.Type)
	if kind == "" {
		kind = "Error"
	}
	if value == "" {
		return kind
	}
	return kind + ": " + value
}

func (p Payload) culprit(exceptions []Exception) string {
	for _, name := range []string{p.Transaction, p.Culprit} {
		if name = clean(name); name != "" {
			return name
		}
	}
	if len(exceptions) > 0 && exceptions[len(exceptions)-1].Mechanism.Synthetic {
		return ""
	}
	for _, exception := range slices.Backward(exceptions) {
		if len(exception.Stacktrace.Frames) == 0 {
			continue
		}
		if place := exception.Stacktrace.find(func(f Frame) string { return f.place(p.Platform) }); place != "" {
			return place
		}
		break
	}
	return string(p.Request.URL)
}

// find returns the text of the last call in the application, or else of the
// last call in a library.
func (s Stacktrace) find(text func(Frame) string) string {
	library := ""
	for _, frame := range slices.Backward(s.Frames) {
		found := text(frame)
		if found != "" && frame.InApp {
			return found
		}
		if library == "" {
			library = found
		}
	}
	return library
}

// group returns what identifies the calls in the application, or else all
// calls. Line numbers change too often. The code of a line tells two calls in
// one function apart, if it is not a complete generated file.
func (s Stacktrace) group() []string {
	inApp := slices.ContainsFunc(s.Frames, func(f Frame) bool { return f.InApp })
	var parts []string
	for _, frame := range s.Frames {
		if inApp && !frame.InApp {
			continue
		}
		file, code := frame.Module, clean(frame.Code)
		if file == "" {
			file = withoutHost(frame.Filename)
		}
		if utf8.RuneCountInString(code) > maxCode {
			code = ""
		}
		if file != "" || frame.Function != "" || code != "" {
			parts = append(parts, file, frame.Function, code)
		}
	}
	return parts
}

// maxCode is the longest line of code that a person writes.
const maxCode = 120

// withoutHost shortens the web address of a script to its path. The same error
// on two hosts, or after a new "?v=", is one issue.
func withoutHost(file string) string {
	if !strings.HasPrefix(file, "https://") && !strings.HasPrefix(file, "http://") {
		return file
	}
	if u, err := url.Parse(file); err == nil && u.Path != "" {
		return u.Path
	}
	return file
}

func (f Frame) place(platform string) string {
	if f.Platform != "" {
		platform = f.Platform
	}
	file, function := f.Module, f.Function
	if file == "" {
		file = withoutHost(f.Filename)
	}
	if function == "" {
		function = "?"
	}
	switch {
	case platform == "native" || platform == "cocoa" || platform == "objc":
		return function
	case file == "":
		return ""
	case platform == "javascript" || platform == "node":
		return function + "(" + file + ")"
	}
	return file + " in " + function
}

// Message is a text, which can have parameters.
type Message struct {
	Formatted string          `json:"formatted"`
	Message   string          `json:"message"`
	Params    json.RawMessage `json:"params"`
}

// UnmarshalJSON also accepts a plain text.
func (m *Message) UnmarshalJSON(data []byte) error {
	if data[0] == '"' {
		return json.Unmarshal(data, &m.Formatted)
	}
	type object Message
	return json.Unmarshal(data, (*object)(m))
}

var placeholder = regexp.MustCompile(`%[a-z%]|\{\w+\}`)

// text puts the parameters in the message. If they do not match, the message
// stays as it is.
func (m Message) text() string {
	if m.Formatted != "" {
		return m.Formatted
	}
	var values []text
	var names map[string]text
	if json.Unmarshal(m.Params, &values) != nil && json.Unmarshal(m.Params, &names) != nil {
		return m.Message
	}
	used, matches := 0, true
	result := placeholder.ReplaceAllStringFunc(m.Message, func(found string) string {
		switch {
		case found[0] == '{':
			if value, ok := names[found[1:len(found)-1]]; ok {
				return string(value)
			}
			return found
		case names != nil:
			return found
		case found == "%%":
			return "%"
		case used == len(values):
			matches = false
			return found
		}
		used++
		return string(values[used-1])
	})
	if !matches || used != len(values) {
		return m.Message
	}
	return result
}

// text accepts each JSON value. A value that is not a string keeps its JSON.
type text string

func (t *text) UnmarshalJSON(data []byte) error {
	switch data[0] {
	case '"':
		return json.Unmarshal(data, (*string)(t))
	case 'n':
		return nil
	}
	*t = text(data)
	return nil
}

// list accepts a list and an object that has the list in "values".
type list[T any] []T

func (l *list[T]) UnmarshalJSON(data []byte) error {
	if data[0] == '{' {
		var object struct {
			Values []T `json:"values"`
		}
		err := json.Unmarshal(data, &object)
		*l = object.Values
		return err
	}
	return json.Unmarshal(data, (*[]T)(l))
}

func level(name string) string {
	switch name = strings.ToLower(name); name {
	case "debug", "info", "warning", "fatal":
		return name
	case "log":
		return "info"
	}
	return "error"
}

func firstLine(value string) string {
	value = strings.TrimSpace(value)
	if at := strings.IndexAny(value, "\r\n"); at >= 0 {
		value = value[:at]
	}
	return value
}

// clean removes what PostgreSQL cannot store or a list cannot show.
func clean(value string) string {
	value = strings.ReplaceAll(strings.ToValidUTF8(value, "\uFFFD"), "\x00", "")
	return strings.Join(strings.Fields(value), " ")
}

func short(value string, limit int) string {
	value = clean(value)
	if utf8.RuneCountInString(value) <= limit {
		return value
	}
	return string([]rune(value)[:limit-1]) + "…"
}
