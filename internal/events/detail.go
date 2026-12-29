package events

import (
	"bytes"
	"encoding/json"
	"errors"
	"math"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/mileusna/useragent"
)

// Detail is an event in the form that a person reads. Each value is text, so
// large numbers stay exact, and unusual data from an SDK still has a place.
// Exceptions, frames, and breadcrumbs have the most recent one first.
type Detail struct {
	TraceID     *[16]byte    `json:"-"`
	Level       string       `json:"level"`
	Message     string       `json:"message"`
	Timestamp   *time.Time   `json:"timestamp"`
	Platform    string       `json:"platform"`
	SDK         string       `json:"sdk"`
	Exceptions  []Raised     `json:"exceptions"`
	Breadcrumbs []Breadcrumb `json:"breadcrumbs"`
	Tags        []Field      `json:"tags"`
	User        []Field      `json:"user"`
	Request     *Request     `json:"request"`
	Contexts    []Group      `json:"contexts"`
	Extra       []Field      `json:"extra"`
	CSP         []Field      `json:"csp"`
	Packages    []Field      `json:"packages"`
	// The page has these in other places. The public API returns them.
	Title       string  `json:"-"`
	Culprit     string  `json:"-"`
	Transaction string  `json:"-"`
	Release     string  `json:"-"`
	Environment string  `json:"-"`
	Dist        string  `json:"-"`
	Library     []Field `json:"-"`
}

// Field is one name with its value.
type Field struct {
	Key   string `json:"key"`
	Value string `json:"value"`
	raw   string // the JSON of a value that is not a text
}

// JSON returns the value with the type that the SDK sent.
func (f Field) JSON() any {
	if f.raw != "" {
		return json.RawMessage(f.raw)
	}
	return f.Value
}

func newField(key string, value json.RawMessage) Field {
	f := Field{Key: key, Value: show(value)}
	if len(value) > 0 && value[0] != '"' {
		f.raw = string(value)
	}
	return f
}

// Group is a set of fields with a name.
type Group struct {
	Name   string  `json:"name"`
	Fields []Field `json:"fields"`
}

// Raised is an exception with its calls. The type and the value are empty if
// the SDK sent only a stack trace.
type Raised struct {
	Type      string `json:"type"`
	Value     string `json:"value"`
	Mechanism string `json:"mechanism"`
	Handled   *bool  `json:"handled"`
	Frames    []Call `json:"frames"`
}

// Call is one frame of a stack trace.
type Call struct {
	SourceURL string `json:"source_url,omitempty"`
	Package   string `json:"-"`

	File     string   `json:"file"`
	Path     string   `json:"path"`
	Module   string   `json:"module"`
	Function string   `json:"function"`
	Line     int64    `json:"line"`
	Column   int64    `json:"column"`
	InApp    bool     `json:"in_app"`
	Before   []string `json:"before"`
	Code     string   `json:"code"`
	After    []string `json:"after"`
	Vars     []Field  `json:"vars"`
	// Generated is the place that the SDK sent, if the others come from a
	// source map. Problem tells why they do not.
	Generated string `json:"generated"`
	Problem   string `json:"problem"`
}

// Breadcrumb is something that happened before the error.
type Breadcrumb struct {
	Timestamp *time.Time `json:"timestamp"`
	Type      string     `json:"type"`
	Category  string     `json:"category"`
	Level     string     `json:"level"`
	Message   string     `json:"message"`
	Data      []Field    `json:"data"`
}

// Request is the HTTP request that the application worked on.
type Request struct {
	Method  string  `json:"method"`
	URL     string  `json:"url"`
	Query   []Field `json:"query"`
	Headers []Field `json:"headers"`
	Cookies []Field `json:"cookies"`
	Env     []Field `json:"env"`
	Data    string  `json:"data"`
	raw     json.RawMessage
}

// Body returns the data with the type that the SDK sent.
func (r Request) Body() any {
	if len(r.raw) == 0 {
		return nil
	}
	return r.raw
}

// labels are the fields that become tags.
type labels struct {
	Release     text   `json:"release"`
	Environment text   `json:"environment"`
	ServerName  text   `json:"server_name"`
	Tags        fields `json:"tags"`
	User        fields `json:"user"`
	Request     struct {
		Method  text            `json:"method"`
		URL     text            `json:"url"`
		Query   json.RawMessage `json:"query_string"`
		Headers fields          `json:"headers"`
		Cookies json.RawMessage `json:"cookies"`
		Env     fields          `json:"env"`
		Data    json.RawMessage `json:"data"`
	} `json:"request"`
	Contexts map[string]json.RawMessage `json:"contexts"`
}

// details are the fields that only a reader needs. Payload has the others.
type details struct {
	Timestamp  moment `json:"timestamp"`
	Exceptions list[struct {
		Type      text `json:"type"`
		Value     text `json:"value"`
		Mechanism struct {
			Type    text  `json:"type"`
			Handled *bool `json:"handled"`
		} `json:"mechanism"`
		Stacktrace stack `json:"stacktrace"`
		ThreadID   text  `json:"thread_id"`
	}] `json:"exception"`
	Threads list[struct {
		ID         text  `json:"id"`
		Current    bool  `json:"current"`
		Stacktrace stack `json:"stacktrace"`
	}] `json:"threads"`
	Stacktrace  stack `json:"stacktrace"`
	Breadcrumbs list[struct {
		Timestamp moment `json:"timestamp"`
		Type      text   `json:"type"`
		Category  text   `json:"category"`
		Level     text   `json:"level"`
		Message   text   `json:"message"`
		Data      fields `json:"data"`
	}] `json:"breadcrumbs"`
	Extra     fields `json:"extra"`
	CSP       fields `json:"csp"`
	Modules   fields `json:"modules"`
	SDK       fields `json:"sdk"`
	originals Originals
}

type stack struct {
	Frames []struct {
		Filename text       `json:"filename"`
		AbsPath  text       `json:"abs_path"`
		Package  text       `json:"package"`
		Module   text       `json:"module"`
		Function text       `json:"function"`
		Line     number     `json:"lineno"`
		Column   number     `json:"colno"`
		InApp    bool       `json:"in_app"`
		Before   list[text] `json:"pre_context"`
		Code     text       `json:"context_line"`
		After    list[text] `json:"post_context"`
		Vars     fields     `json:"vars"`
	} `json:"frames"`
}

// ReadDetail decodes a stored event for a reader.
func ReadDetail(data, originals []byte) (Detail, error) {
	payload, err := Read(data)
	if err != nil {
		return Detail{}, err
	}
	var d details
	var wrongType *json.UnmarshalTypeError
	if err := json.Unmarshal(data, &d); err != nil && !errors.As(err, &wrongType) {
		return Detail{}, err
	}
	if len(originals) > 0 {
		if err := json.Unmarshal(originals, &d.originals); err != nil {
			return Detail{}, err
		}
	}
	result := Detail{
		Level:      level(payload.Level),
		Message:    payload.message(),
		Timestamp:  d.Timestamp.pointer(),
		Platform:   payload.Platform,
		SDK:        strings.TrimSpace(find(d.SDK, "name") + " " + find(d.SDK, "version")),
		Exceptions: d.raised(),
		User:       payload.User,
		Request:    payload.request(),
		TraceID:    payload.TraceID(),
		Contexts:   payload.contexts(),
		Extra:      d.Extra,
		CSP:        d.CSP,
		Packages:   d.Modules,

		Transaction: payload.Transaction,
		Release:     string(payload.Release),
		Environment: string(payload.Environment),
		Dist:        string(payload.Dist),
		// Sentry also removes the address of the client.
		Library: slices.DeleteFunc(d.SDK, func(f Field) bool { return f.Key == "client_ip" }),
	}
	for _, b := range slices.Backward(d.Breadcrumbs) {
		result.Breadcrumbs = append(result.Breadcrumbs, Breadcrumb{
			Timestamp: b.Timestamp.pointer(), Type: string(b.Type), Category: string(b.Category),
			Level: string(b.Level), Message: string(b.Message), Data: b.Data,
		})
	}
	result.Tags = payload.tags(result.Contexts)
	payload.Apply(d.originals)
	summary := payload.Summary()
	result.Title, result.Culprit = summary.Title, summary.Culprit
	return result, nil
}

func (d details) raised() []Raised {
	var all []Raised
	for i, e := range slices.Backward(d.Exceptions) {
		frames := e.Stacktrace.calls(d.originals[exceptionKey(i)])
		if len(frames) == 0 && (e.ThreadID != "" || i == len(d.Exceptions)-1) {
			frames = d.thread(e.ThreadID)
		}
		if e.Type == "" && e.Value == "" && len(frames) == 0 {
			continue
		}
		all = append(all, Raised{Type: string(e.Type), Value: string(e.Value), Mechanism: string(e.Mechanism.Type), Handled: e.Mechanism.Handled, Frames: frames})
	}
	if len(all) == 0 {
		// An SDK can send a message with a stack trace.
		frames := d.Stacktrace.calls(d.originals[""])
		if len(frames) == 0 {
			frames = d.thread("")
		}
		if len(frames) > 0 {
			all = append(all, Raised{Frames: frames})
		}
	}
	return all
}

// thread returns the calls of a thread, or else of the current thread.
func (d details) thread(id text) []Call {
	for i, t := range d.Threads {
		if id != "" && t.ID == id {
			return t.Stacktrace.calls(d.originals[threadKey(i)])
		}
	}
	for i, t := range d.Threads {
		if t.Current {
			return t.Stacktrace.calls(d.originals[threadKey(i)])
		}
	}
	return nil
}

func (s stack) calls(originals map[int]Original) []Call {
	var calls []Call
	for i, f := range slices.Backward(s.Frames) {
		call := Call{
			Package: string(f.Package), File: string(f.Filename), Path: string(f.AbsPath), Module: string(f.Module), Function: string(f.Function),
			Line: int64(f.Line), Column: int64(f.Column), InApp: f.InApp,
			Before: plain(f.Before), Code: string(f.Code), After: plain(f.After), Vars: f.Vars,
		}
		if file := withoutHost(call.File); file != call.File {
			if call.Path == "" {
				call.Path = call.File
			}
			call.File = file
		}
		originals[i].show(&call)
		if library(call.File, call.Path, call.Module) {
			call.InApp = false
		}
		calls = append(calls, call)
	}
	return calls
}

func plain(lines []text) []string {
	var all []string
	for _, line := range lines {
		all = append(all, string(line))
	}
	return all
}

func (d labels) request() *Request {
	r := Request{
		Method: string(d.Request.Method), URL: string(d.Request.URL), Query: readFields(d.Request.Query, "&"),
		Headers: d.Request.Headers, Cookies: readFields(d.Request.Cookies, ";"), Env: d.Request.Env, Data: show(d.Request.Data), raw: d.Request.Data,
	}
	if r.Method == "" && r.URL == "" && r.Data == "" && len(r.Query)+len(r.Headers)+len(r.Cookies)+len(r.Env) == 0 {
		return nil
	}
	return &r
}

// contexts returns the contexts of the SDK. SDKs for browsers send only the
// user agent, so the browser and the operating system come from it.
func (d labels) contexts() []Group {
	var groups []Group
	for name, value := range d.Contexts {
		all := readFields(value, "")
		if len(all) == 0 {
			if value := show(value); value != "" && value != "{}" && value != "[]" {
				all = []Field{{Key: "value", Value: value}}
			} else {
				continue
			}
		}
		groups = append(groups, Group{Name: name, Fields: all})
	}
	add := func(name string, all ...Field) {
		all = slices.DeleteFunc(all, func(f Field) bool { return f.Value == "" })
		if len(all) > 0 && !slices.ContainsFunc(groups, func(g Group) bool { return g.Name == name }) {
			groups = append(groups, Group{Name: name, Fields: all})
		}
	}
	for _, header := range d.Request.Headers {
		if strings.EqualFold(header.Key, "User-Agent") {
			agent := useragent.Parse(header.Value)
			// Three parts of the version, the same as in Sentry.
			version := strings.Split(agent.Version, ".")
			add("browser", Field{Key: "name", Value: agent.Name}, Field{Key: "version", Value: strings.Join(version[:min(3, len(version))], ".")})
			add("os", Field{Key: "name", Value: agent.OS}, Field{Key: "version", Value: agent.OSVersion})
			add("device", Field{Key: "model", Value: agent.Device})
		}
	}
	slices.SortFunc(groups, func(a, b Group) int { return strings.Compare(a.Name, b.Name) })
	return groups
}

// tags adds what a developer searches for to the tags of the SDK. The names are
// the same as in Sentry.
func (d labels) tags(contexts []Group) []Field {
	all := map[string]string{}
	for _, tag := range d.Tags {
		all[tag.Key] = tag.Value
	}
	for _, c := range contexts {
		name := find(c.Fields, "name")
		switch c.Name {
		case "browser":
			all["browser.name"] = name
			all["browser"] = strings.TrimSpace(name + " " + find(c.Fields, "version"))
		case "os":
			all["os.name"] = name
		case "device":
			all["device"] = find(c.Fields, "model")
		}
	}
	for _, key := range []string{"id", "email", "username"} {
		if value := find(d.User, key); value != "" {
			all["user."+key] = value
		}
	}
	for key, value := range map[string]text{"environment": d.Environment, "release": d.Release, "server_name": d.ServerName} {
		if value != "" {
			all[key] = string(value)
		}
	}
	var tags []Field
	for key, value := range all {
		if key != "" && value != "" && value != "null" {
			tags = append(tags, Field{Key: key, Value: value})
		}
	}
	slices.SortFunc(tags, func(a, b Field) int { return strings.Compare(a.Key, b.Key) })
	return tags
}

// maxTags is how many tags of one event a developer can search for.
const maxTags = 200

// SearchTags returns the tags in the form that a search uses.
func (p Payload) SearchTags() []Field {
	var tags []Field
	for _, tag := range p.tags(p.contexts()) {
		tag = Field{Key: TagText(tag.Key), Value: TagText(tag.Value)}
		if tag.Key != "" && tag.Value != "" && len(tags) < maxTags {
			tags = append(tags, tag)
		}
	}
	return tags
}

// TagText is the form of a key or a value in a search. An index of PostgreSQL
// has a size limit.
func TagText(text string) string {
	text = clean(text)
	if utf8.RuneCountInString(text) > 200 {
		return string([]rune(text)[:200])
	}
	return text
}

func find(all []Field, key string) string {
	if at := slices.IndexFunc(all, func(f Field) bool { return f.Key == key }); at >= 0 {
		return all[at].Value
	}
	return ""
}

// fields accepts an object, a list of pairs, and a list of objects that have a
// key and a value. SDKs use all of them.
type fields []Field

func (f *fields) UnmarshalJSON(data []byte) error {
	*f = readFields(data, "")
	return nil
}

// readFields also accepts a text with parts, if there is a separator.
func readFields(data json.RawMessage, separator string) []Field {
	if len(data) == 0 {
		return nil
	}
	var all []Field
	switch data[0] {
	case '{':
		var object map[string]json.RawMessage
		_ = json.Unmarshal(data, &object)
		for key, value := range object {
			all = append(all, newField(key, value))
		}
		slices.SortFunc(all, func(a, b Field) int { return strings.Compare(a.Key, b.Key) })
	case '[':
		var items []json.RawMessage
		_ = json.Unmarshal(data, &items)
		for _, item := range items {
			var pair []json.RawMessage
			var object struct {
				Key   *text           `json:"key"`
				Value json.RawMessage `json:"value"`
			}
			if json.Unmarshal(item, &pair) == nil && len(pair) == 2 {
				all = append(all, newField(show(pair[0]), pair[1]))
			} else if json.Unmarshal(item, &object) == nil && object.Key != nil {
				all = append(all, newField(string(*object.Key), object.Value))
			}
		}
	case '"':
		if separator == "" {
			break
		}
		for part := range strings.SplitSeq(strings.TrimPrefix(show(data), "?"), separator) {
			key, value, _ := strings.Cut(strings.TrimSpace(part), "=")
			if key != "" {
				all = append(all, Field{Key: decode(key), Value: decode(value)})
			}
		}
	}
	return all
}

func decode(value string) string {
	if decoded, err := url.QueryUnescape(value); err == nil {
		return decoded
	}
	return value
}

// show changes a JSON value into text.
func show(data json.RawMessage) string {
	if len(data) == 0 {
		return ""
	}
	switch data[0] {
	case '"':
		var value string
		_ = json.Unmarshal(data, &value)
		return value
	case '{', '[':
		var b bytes.Buffer
		if json.Indent(&b, data, "", "  ") == nil {
			return b.String()
		}
	}
	return string(data)
}

// number accepts a number and a text that has a number.
type number int64

func (n *number) UnmarshalJSON(data []byte) error {
	value, err := strconv.ParseFloat(strings.Trim(string(data), `"`), 64)
	if err == nil && value >= 0 && value < math.MaxInt32 {
		*n = number(value)
	}
	return nil
}

// moment accepts seconds and ISO 8601. A time without a zone is UTC.
type moment struct{ time.Time }

func (m *moment) UnmarshalJSON(data []byte) error {
	value := strings.Trim(string(data), `"`)
	if seconds, err := strconv.ParseFloat(value, 64); err == nil {
		// Until the year 9999, because JSON times cannot have more digits.
		if seconds > 0 && seconds < 253402300799 {
			m.Time = time.UnixMicro(int64(seconds * 1e6)).UTC()
		}
		return nil
	}
	for _, layout := range []string{time.RFC3339, "2006-01-02T15:04:05", "2006-01-02 15:04:05"} {
		if parsed, err := time.Parse(layout, value); err == nil {
			if parsed = parsed.UTC(); parsed.Year() > 0 && parsed.Year() < 10000 {
				m.Time = parsed
			}
			break
		}
	}
	return nil
}

func (m moment) pointer() *time.Time {
	if m.IsZero() {
		return nil
	}
	return &m.Time
}
