package sourcemaps

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"
	"time"
)

func readTestFile(t testing.TB, name string, into any) []byte {
	t.Helper()
	data, err := os.ReadFile("testdata/" + name)
	if err != nil {
		t.Fatal(err)
	}
	if into != nil {
		if err := json.Unmarshal(data, into); err != nil {
			t.Fatal(err)
		}
	}
	return data
}

// The stacks are from a browser that ran the output of four build tools. The
// expected places are from GlitchTip.
func TestPlacesAreTheSameAsInGlitchTip(t *testing.T) {
	var stacks, reference map[string]map[string][][]any
	readTestFile(t, "stacks.json", &stacks)
	readTestFile(t, "reference.json", &reference)
	// Failsafe gives the more exact name here on purpose.
	decisions := map[string]string{
		"webpack generator 1": "cases.generator",
		"webpack nested 1":    "cases.nested",
		"webpack callback 0":  "<anonymous>", // the function in list.map, not the one that calls it
		"rolldown nested 1":   "outer",
		"esbuild field 0":     "Checkout.handler",
		"terser field 0":      "Checkout.handler",
		"webpack field 0":     "Checkout.handler",
		"rolldown field 0":    "Checkout.handler",
	}
	frames := 0
	for tool, cases := range stacks {
		m, err := parseMap(readTestFile(t, tool+".js.map", nil))
		if err != nil {
			t.Fatal(err)
		}
		all := scanFunctions(string(readTestFile(t, tool+".js", nil)))
		for name, stack := range cases {
			for i, frame := range stack {
				frames++
				at := position{int32(frame[1].(float64)) - 1, int32(frame[2].(float64)) - 1}
				o, _ := m.lookup(at)
				function := ""
				if f := all.find(at); f != nil {
					function = f.name(m)
				}
				want := reference[tool][name][i]
				key := fmt.Sprint(tool, " ", name, " ", i)
				if decided, ok := decisions[key]; ok {
					if want[0] == decided {
						t.Errorf("%s is not a difference anymore", key)
					}
					want[0] = decided
				}
				code, _ := want[4].(string) // The map from terser has no content.
				got := fmt.Sprintln(function, o.source, o.line+1, o.column+1, strings.TrimSpace(o.code))
				if got != fmt.Sprintln(want[0], want[1], want[2], want[3], strings.TrimSpace(code)) {
					t.Errorf("%s: got %s, want %v", key, got, want)
				}
			}
		}
	}
	if frames != 158 {
		t.Errorf("%d frames", frames)
	}
}

func TestSourceMapsThatAreNotUsual(t *testing.T) {
	const simple = `{"version":3,"sources":["a.js"],"sourcesContent":["one\ntwo\nthree"],"names":[],"mappings":"AACA,CAAC;AACD"}`
	for name, c := range map[string]struct {
		data   string
		at     position
		source string
		line   int32
		code   string
	}{
		"simple":              {simple, position{0, 0}, "a.js", 1, "two"},
		"between two places":  {simple, position{0, 500}, "a.js", 1, "two"},
		"protection line":     {")]}'\n" + simple, position{1, 0}, "a.js", 2, "three"},
		"source root":         {strings.Replace(simple, `"names"`, `"sourceRoot":"/src/","names"`, 1), position{0, 0}, "/src/a.js", 1, "two"},
		"no content":          {strings.Replace(simple, `"sourcesContent"`, `"other"`, 1), position{0, 0}, "a.js", 1, ""},
		"section":             {`{"version":3,"sections":[{"offset":{"line":4,"column":10},"map":` + simple + `}]}`, position{4, 11}, "a.js", 1, "two"},
		"line after the map":  {simple, position{9, 0}, "", 0, ""},
		"before the sections": {`{"version":3,"sections":[{"offset":{"line":4,"column":10},"map":` + simple + `}]}`, position{4, 9}, "", 0, ""},
		// The second segment is before the first one.
		"not in order": {`{"version":3,"sources":["a.js"],"sourcesContent":["one\ntwo"],"mappings":"UAAA,VACA"}`, position{0, 5}, "a.js", 1, "two"},
	} {
		m, err := parseMap([]byte(c.data))
		if err != nil {
			t.Errorf("%s: %v", name, err)
			continue
		}
		o, ok := m.lookup(c.at)
		if ok != (c.source != "") || o.source != c.source || o.line != c.line || o.code != c.code {
			t.Errorf("%s: %+v %t", name, o, ok)
		}
	}
	for name, data := range map[string]string{
		"not JSON":            "<!doctype html>",
		"empty":               "",
		"version 2":           `{"version":2,"mappings":""}`,
		"no mappings":         `{"version":3}`,
		"wrong character":     `{"version":3,"mappings":"A!"}`,
		"incomplete number":   `{"version":3,"mappings":"g"}`,
		"two numbers":         `{"version":3,"mappings":"AA"}`,
		"column before 0":     `{"version":3,"mappings":"D"}`,
		"section without map": `{"version":3,"sections":[{}]}`,
		"many small values":   `{"version":3,"mappings":"","names":[0` + strings.Repeat(",0", maxValues) + `]}`,
	} {
		if _, err := parseMap([]byte(data)); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
	if _, err := parseMap([]byte(`{"version":3,"mappings":"","names":["\"` + strings.Repeat(",", maxValues+1) + `"]}`)); err != nil {
		t.Errorf("commas in a text: %v", err)
	}
}

// FuzzSourceMap compares each lookup with a search through all segments.
func FuzzSourceMap(f *testing.F) {
	for _, tool := range []string{"esbuild", "webpack"} {
		f.Add(readTestFile(f, tool+".js.map", nil), string(readTestFile(f, tool+".js", nil)), uint16(0), uint16(300))
	}
	f.Add([]byte(`{"version":3,"sources":["a"],"mappings":"UAAA,VACA"}`), "`${{a:()=>1}}`/a/;class A{b=()=>{}}", uint16(0), uint16(5))
	f.Add([]byte(`{"version":3,"sections":[{"offset":{"line":0,"column":3},"map":{"version":3,"sources":["a"],"mappings":"AAAA"}}]}`), "a=>{", uint16(0), uint16(5))
	f.Fuzz(func(t *testing.T, data []byte, code string, line, column uint16) {
		all := scanFunctions(code)
		for _, f := range all {
			if f.to.compare(f.from) < 0 {
				t.Fatalf("a function ends before its start: %+v", f)
			}
		}
		m, err := parseMap(data)
		if err != nil {
			return
		}
		at := position{int32(line), int32(column)}
		_, _ = m.lookup(at)
		if f := all.find(at); f != nil {
			_ = f.name(m)
		}
		if m.sections != nil {
			return
		}
		var want segment
		found := false
		reader := segments{text: m.mappings}
		for {
			next, ok, _ := reader.next()
			if !ok {
				break
			}
			if next.at.line == at.line && next.at.column <= at.column && (!found || next.at.column >= want.at.column) {
				want, found = next, true
			}
		}
		found = found && want.source >= 0 && int(want.source) < len(m.sources)
		if _, got, ok := m.find(at); ok != found || ok && got != want {
			t.Fatalf("got %+v %t, want %+v %t", got, ok, want, found)
		}
	})
}

func TestWrongCodeDoesNotStopIngestion(t *testing.T) {
	for _, part := range []string{"/[", "a=>", "`${", "a.b=", "class A{", "async(", "/*", "\"", "=/[\n"} {
		start := time.Now()
		scanFunctions(strings.Repeat(part, 8<<20/len(part)))
		if used := time.Since(start); used > 5*time.Second {
			t.Errorf("%q: %s", part, used)
		}
	}
}

func archive(t testing.TB, files map[string]string) []byte {
	var out bytes.Buffer
	out.WriteString("SYSB\x02\x00\x00\x00")
	w := zip.NewWriter(&out)
	w.SetOffset(8)
	for _, name := range slices.Sorted(maps.Keys(files)) {
		f, err := w.Create(name)
		if err == nil {
			_, err = f.Write([]byte(files[name]))
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return out.Bytes()
}

func read(data []byte) (all []sourceFile, err error) {
	u, err := openUpload(bytes.NewReader(data), int64(len(data)))
	if err == nil {
		err = u.each(func(f sourceFile) error { all = append(all, f); return nil })
	}
	return all, err
}

func TestUploads(t *testing.T) {
	all, err := read(archive(t, map[string]string{
		"manifest.json": `{"files":{
			"files/a.js":{"type":"minified_source","url":"~/js/a.js?","headers":{"Sourcemap":"../maps/a%20b.map?v=1"}},
			"files/b.js":{"type":"minified_source","url":"~/b.js","headers":{"sourcemap":"data:application/json;base64,e30="}},
			"files/a.map":{"type":"source_map","url":"~/maps/a b.map","headers":{"debug-id":"5DD5F98E-b7a8-4e3a-9d5c-0a1b2c3d4e5f"}},
			"files/other":{"type":"source","url":"~/other"}}}`,
		"files/a.js": "a", "files/b.js": "b", "files/a.map": "{}", "files/other": "",
	}))
	if err != nil {
		t.Fatal(err)
	}
	got := []string{}
	for _, f := range all {
		got = append(got, fmt.Sprint(f.name, " ", f.isMap, " ", f.mapName, " ", f.debugID != nil, " ", string(f.content)))
	}
	slices.Sort(got)
	want := []string{"~/b.js false ~/b.js.map false b", "~/b.js.map true  false {}", "~/js/a.js? false ~/maps/a b.map false a", "~/maps/a b.map true  true {}"}
	if !slices.Equal(got, want) {
		t.Errorf("got %q", got)
	}

	const one = `{"files":{"a":{"type":"source_map","url":"~/a"}}}`
	good := archive(t, map[string]string{"manifest.json": one, "a": "{}"})
	many := slices.Clone(good)
	binary.LittleEndian.PutUint16(many[len(many)-12:], maxFiles+2)
	for name, c := range map[string]struct {
		data []byte
		want string
	}{
		"text": {[]byte("this is not a ZIP file, only a long text"), "not a complete ZIP"},
		"cut":  {good[:len(good)-1], "not a complete ZIP"},
		"wrong data": {bytes.Replace(good, good[39:43], []byte("xxxx"), 1), // the content of the first file
			"not a complete ZIP"},
		"no manifest":    {archive(t, map[string]string{"a": ""}), "does not contain"},
		"wrong manifest": {archive(t, map[string]string{"manifest.json": "[]"}), "manifest.json is not valid"},
		"missing file":   {archive(t, map[string]string{"manifest.json": one}), "does not contain"},
		"large file":     {archive(t, map[string]string{"manifest.json": one, "a": strings.Repeat("a", maxFile+1)}), "larger than 64 MB"},
		"many files":     {many, "more than 20000 files"},
		"long name":      {archive(t, map[string]string{"manifest.json": strings.Replace(one, "~/a", strings.Repeat("a", maxName+1), 1), "a": ""}), "is not possible"},
	} {
		if _, err := read(c.data); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func FuzzUpload(f *testing.F) {
	f.Add(archive(f, map[string]string{
		"manifest.json": `{"files":{"a":{"type":"minified_source","url":"~/a","headers":{"sourcemap":"b"}},"b":{"type":"source_map","url":"~/b"}}}`, "a": "a", "b": "{}",
	}))
	f.Fuzz(func(t *testing.T, data []byte) {
		all, _ := read(data)
		for _, f := range all {
			if f.name == "" || len(f.name) > maxName+len(".map") || len(f.content) > maxFile {
				t.Fatalf("%q with %d bytes", f.name, len(f.content))
			}
		}
	})
}

func TestCacheKeepsTheLastFiles(t *testing.T) {
	c := newCache(10)
	for id := range int64(3) {
		c.drop(4)
		c.put(&parsed{id: id, size: 4})
		c.get(0)
	}
	if c.get(0) == nil || c.get(1) != nil || c.get(2) == nil || c.size != 8 {
		t.Errorf("the cache has %d bytes in %d files", c.size, len(c.files))
	}
}
