package sourcemaps

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
)

// position is a place in a file. Both numbers start at 0, and a column counts
// UTF-16 units, the same as in JavaScript.
type position struct{ line, column int32 }

func (p position) compare(other position) int {
	return cmp.Or(cmp.Compare(p.line, other.line), cmp.Compare(p.column, other.column))
}

// segment connects a place in the generated file to its original place. The
// source is -1 if the place has no original, and the name is -1 without a name.
type segment struct {
	at           position
	original     position
	source, name int32
}

// mark is a segment and the offset of the text after it.
type mark struct {
	segment
	state  segment // the values that the next segment is relative to
	offset int32
}

// marksEvery is a balance. A lookup decodes up to this number of segments, and
// a mark needs about as much memory as the text of 10 segments.
const marksEvery = 64

// sourceMap finds original places. It keeps the text of the mappings and
// decodes only a small part of it for a lookup, because decoded segments need
// about 5 times more memory than the file.
type sourceMap struct {
	sources  []string
	contents []string
	names    []string
	ignored  map[int32]bool
	mappings string
	marks    []mark
	// unsorted has all segments, if the file does not have them in order.
	unsorted []segment
	sections []section
}

// section is a part of a map that has its own sources.
type section struct {
	from position
	*sourceMap
}

type mapFile struct {
	Version        json.Number `json:"version"`
	Sources        []*string   `json:"sources"`
	SourceRoot     *string     `json:"sourceRoot"`
	SourcesContent []*string   `json:"sourcesContent"`
	Names          []any       `json:"names"`
	Mappings       *string     `json:"mappings"`
	IgnoreList     []int32     `json:"ignoreList"`
	OldIgnoreList  []int32     `json:"x_google_ignoreList"`
	Sections       []struct {
		Offset struct {
			Line   int32 `json:"line"`
			Column int32 `json:"column"`
		} `json:"offset"`
		Map *mapFile `json:"map"`
	} `json:"sections"`
}

// parseMap reads a source map, version 3.
func parseMap(data []byte) (*sourceMap, error) {
	// Some servers add this line so that the file cannot run as a script.
	if text := string(data[:min(len(data), 4)]); strings.HasPrefix(text, ")]}") {
		_, data, _ = bytes.Cut(data, []byte("\n"))
	}
	if countValues(data) > maxValues {
		return nil, errors.New("it has too many values")
	}
	var file mapFile
	if err := json.Unmarshal(data, &file); err != nil {
		return nil, errors.New("it is not JSON in the format of a source map")
	}
	return file.read(true)
}

// maxValues limits the memory for a map of many very small values. Each of them
// needs much more memory than its text. The mappings are only one value.
const maxValues = 2_000_000

func countValues(data []byte) int {
	count := 0
	text := false
	for i := 0; i < len(data); i++ {
		switch data[i] {
		case '"':
			text = !text
		case '\\':
			i++
		case ',':
			if !text {
				count++
			}
		}
	}
	return count
}

func (f *mapFile) read(outer bool) (*sourceMap, error) {
	if f.Version != "3" {
		return nil, fmt.Errorf("its version is %q, not 3", f.Version)
	}
	if f.Sections != nil {
		if !outer {
			return nil, errors.New("a section has sections")
		}
		m := &sourceMap{}
		for _, s := range f.Sections {
			from := position{s.Offset.Line, s.Offset.Column}
			if s.Map == nil {
				return nil, errors.New("a section has no map")
			}
			if len(m.sections) > 0 && m.sections[len(m.sections)-1].from.compare(from) > 0 {
				return nil, errors.New("its sections are not in order")
			}
			part, err := s.Map.read(false)
			if err != nil {
				return nil, err
			}
			m.sections = append(m.sections, section{from, part})
		}
		return m, nil
	}
	if f.Mappings == nil {
		return nil, errors.New("it has no mappings")
	}
	if len(*f.Mappings) > math.MaxInt32 {
		return nil, errors.New("it is too large")
	}
	m := &sourceMap{mappings: *f.Mappings, ignored: map[int32]bool{}}
	for i, source := range f.Sources {
		name, content := "", ""
		if source != nil {
			name = *source
		}
		if f.SourceRoot != nil && *f.SourceRoot != "" && !strings.Contains(name, "://") && !strings.HasPrefix(name, "/") {
			name = strings.TrimSuffix(*f.SourceRoot, "/") + "/" + name
		}
		if i < len(f.SourcesContent) && f.SourcesContent[i] != nil {
			content = *f.SourcesContent[i]
		}
		m.sources, m.contents = append(m.sources, name), append(m.contents, content)
	}
	for _, name := range f.Names {
		text, _ := name.(string)
		m.names = append(m.names, text)
	}
	for _, source := range append(f.IgnoreList, f.OldIgnoreList...) {
		m.ignored[source] = true
	}
	return m, m.index()
}

// index checks all segments and puts a mark at some of them.
func (m *sourceMap) index() error {
	reader := segments{text: m.mappings}
	count, sorted := 0, true
	var last position
	for {
		found, ok, err := reader.next()
		if err != nil {
			return err
		}
		if !ok {
			break
		}
		if count > 0 && last.compare(found.at) > 0 {
			sorted = false
		}
		last = found.at
		if count%marksEvery == 0 {
			m.marks = append(m.marks, mark{segment: found, state: reader.state, offset: int32(reader.offset)})
		}
		count++
	}
	if sorted {
		return nil
	}
	m.marks = nil
	m.unsorted = make([]segment, 0, count)
	reader = segments{text: m.mappings}
	for {
		found, ok, _ := reader.next()
		if !ok {
			break
		}
		m.unsorted = append(m.unsorted, found)
	}
	slices.SortStableFunc(m.unsorted, func(a, b segment) int { return a.at.compare(b.at) })
	return nil
}

// find returns the last segment at the place or before it in the same line,
// and the map that has its source.
func (m *sourceMap) find(at position) (*sourceMap, segment, bool) {
	if m.sections != nil {
		i, exact := slices.BinarySearchFunc(m.sections, at, func(s section, at position) int { return s.from.compare(at) })
		if !exact {
			i--
		}
		if i < 0 {
			return nil, segment{}, false
		}
		from := m.sections[i].from
		inner := position{at.line - from.line, at.column}
		if inner.line == 0 {
			inner.column -= from.column
		}
		part, found, ok := m.sections[i].find(inner)
		if found.at.line == 0 {
			found.at.column += from.column
		}
		found.at.line += from.line
		return part, found, ok
	}
	var found segment
	if m.unsorted != nil {
		i, _ := slices.BinarySearchFunc(m.unsorted, at, func(s segment, at position) int {
			if s.at.compare(at) <= 0 {
				return -1
			}
			return 1
		})
		if i == 0 {
			return m, found, false
		}
		found = m.unsorted[i-1]
	} else {
		i, _ := slices.BinarySearchFunc(m.marks, at, func(k mark, at position) int {
			if k.at.compare(at) <= 0 {
				return -1
			}
			return 1
		})
		if i == 0 {
			return m, found, false
		}
		start := m.marks[i-1]
		found = start.segment
		reader := segments{text: m.mappings, offset: int(start.offset), state: start.state}
		for {
			next, ok, _ := reader.next()
			if !ok || next.at.compare(at) > 0 {
				break
			}
			found = next
		}
	}
	ok := found.at.line == at.line && found.source >= 0 && int(found.source) < len(m.sources)
	return m, found, ok
}

// segments decodes the text of the mappings.
type segments struct {
	text   string
	offset int
	state  segment
}

func (s *segments) next() (segment, bool, error) {
	for s.offset < len(s.text) {
		switch s.text[s.offset] {
		case ';':
			s.offset++
			if s.state.at.line == math.MaxInt32 {
				return segment{}, false, errors.New("its mappings are not valid")
			}
			s.state.at = position{line: s.state.at.line + 1}
			continue
		case ',':
			s.offset++
			continue
		}
		var values [5]*int32
		values = [5]*int32{&s.state.at.column, &s.state.source, &s.state.original.line, &s.state.original.column, &s.state.name}
		n := 0
		for ; s.offset < len(s.text) && s.text[s.offset] != ',' && s.text[s.offset] != ';'; n++ {
			value, ok := s.number()
			if !ok || n == len(values) {
				return segment{}, false, errors.New("its mappings are not valid")
			}
			sum := int64(*values[n]) + value
			if sum < 0 || sum > math.MaxInt32 {
				return segment{}, false, errors.New("its mappings are not valid")
			}
			*values[n] = int32(sum)
		}
		found := s.state
		switch n {
		case 1:
			found.source, found.name = -1, -1
		case 4:
			found.name = -1
		case 5:
		default:
			return segment{}, false, errors.New("its mappings are not valid")
		}
		return found, true, nil
	}
	return segment{}, false, nil
}

var digits = func() (all [256]int8) {
	for i := range all {
		all[i] = -1
	}
	for i, c := range []byte("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/") {
		all[c] = int8(i)
	}
	return all
}()

// number reads one value in the VLQ format with base 64.
func (s *segments) number() (int64, bool) {
	var value int64
	for shift := 0; s.offset < len(s.text) && shift <= 30; shift += 5 {
		digit := digits[s.text[s.offset]]
		if digit < 0 {
			return 0, false
		}
		s.offset++
		value |= int64(digit&31) << shift
		if digit&32 == 0 {
			if value&1 == 1 {
				return -(value >> 1), true
			}
			return value >> 1, true
		}
	}
	return 0, false
}

// original is a place in the source code with the lines around it.
type original struct {
	source  string
	ignored bool
	position
	before []string
	code   string
	after  []string
}

const (
	contextLines = 5
	maxLineText  = 300
)

// lookup returns the original place.
func (m *sourceMap) lookup(at position) (original, bool) {
	part, found, ok := m.find(at)
	if !ok {
		return original{}, false
	}
	o := original{source: part.sources[found.source], ignored: part.ignored[found.source], position: found.original}
	line := int32(0)
	for text := range strings.Lines(part.contents[found.source]) {
		if line > o.line+contextLines {
			break
		}
		if line >= o.line-contextLines {
			text = short(strings.TrimRight(text, "\r\n"))
			switch {
			case line < o.line:
				o.before = append(o.before, text)
			case line == o.line:
				o.code = text
			default:
				o.after = append(o.after, text)
			}
		}
		line++
	}
	return o, true
}

// name returns the original name of an identifier in the generated file.
func (m *sourceMap) name(id identifier) string {
	part, found, ok := m.find(id.at)
	if !ok || found.at != id.at {
		return id.text
	}
	if found.name >= 0 && int(found.name) < len(part.names) && part.names[found.name] != "" {
		return part.names[found.name]
	}
	// Not all tools write the names, but the source code has them.
	line := int32(0)
	for text := range strings.Lines(part.contents[found.source]) {
		if line == found.original.line {
			if name := identifierAt(text, found.original.column); name != "" {
				return name
			}
			break
		}
		line++
	}
	return id.text
}

func identifierAt(line string, column int32) string {
	units := int32(0)
	for i, r := range line {
		if units >= column {
			end := i
			for end < len(line) && isWord(line[end]) {
				end++
			}
			if name := line[i:end]; name != "" && !(name[0] >= '0' && name[0] <= '9') && !reserved[name] {
				return name
			}
			return ""
		}
		units++
		if r > 0xFFFF {
			units++
		}
	}
	return ""
}

func short(line string) string {
	if len(line) <= maxLineText {
		return line
	}
	runes := []rune(line[:min(len(line), 4*maxLineText)])
	if len(runes) <= maxLineText {
		return line
	}
	return string(runes[:maxLineText]) + "…"
}
