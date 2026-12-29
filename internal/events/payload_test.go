package events

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

const frames = `"stacktrace":{"frames":[{"module":"app.cart","function":"load","in_app":true},{"module":"lib.http","function":"send","in_app":false}]}`

func read(t *testing.T, text string) Summary {
	t.Helper()
	payload, err := Read([]byte(text))
	if err != nil {
		t.Fatalf("%s: %v", text, err)
	}
	return payload.Summary()
}

func TestFingerprintRules(t *testing.T) {
	event := func(value, extra string) string {
		return `{"exception":{"values":[{"type":"ValueError","value":"` + value + `",` + frames + `}]}` + extra + `}`
	}
	base := event("Bad cart", "")
	tests := map[string]struct {
		one, two string
		same     bool
	}{
		"equal errors":                          {base, base, true},
		"other data does not matter":            {base, event("Bad cart", `,"release":"2.0","user":{"id":"7"},"level":"fatal"`), true},
		"the list format is equal":              {base, `{"exception":[{"type":"ValueError","value":"Bad cart",` + frames + `}]}`, true},
		"different text":                        {base, event("Bad order", ""), true},
		"different type":                        {base, strings.Replace(base, "ValueError", "TypeError", 1), false},
		"different function of the app":         {base, strings.Replace(base, `"load"`, `"save"`, 1), false},
		"different function of a library":       {base, strings.Replace(base, `"send"`, `"receive"`, 1), true},
		"different transaction":                 {event("Bad cart", `,"transaction":"/a"`), event("Bad cart", `,"transaction":"/b"`), true},
		"custom fingerprint joins":              {event("Bad cart", `,"fingerprint":["cart"]`), event("Bad order", `,"fingerprint":["cart"]`), true},
		"custom fingerprint splits":             {event("Bad cart", `,"fingerprint":["one"]`), event("Bad cart", `,"fingerprint":["two"]`), false},
		"default placeholder":                   {base, event("Bad cart", `,"fingerprint":["{{ default }}"]`), true},
		"default placeholder without spaces":    {base, event("Bad cart", `,"fingerprint":["{{default}}"]`), true},
		"default and more":                      {base, event("Bad cart", `,"fingerprint":["{{ default }}","tenant-7"]`), false},
		"default keeps errors apart":            {event("Bad cart", `,"fingerprint":["{{ default }}","a"]`), strings.Replace(event("Bad order", `,"fingerprint":["{{ default }}","a"]`), "ValueError", "Fault", 1), false},
		"the parts stay separate":               {event("Bad cart", `,"fingerprint":["ab","c"]`), event("Bad cart", `,"fingerprint":["a","bc"]`), false},
		"a number is equal to its text":         {event("Bad cart", `,"fingerprint":[404]`), event("Bad cart", `,"fingerprint":["404"]`), true},
		"an empty fingerprint is the default":   {base, event("Bad cart", `,"fingerprint":[]`), true},
		"an invalid fingerprint is the default": {base, event("Bad cart", `,"fingerprint":"cart"`), true},
		"messages with equal text":              {`{"message":"Stock is low"}`, `{"logentry":{"formatted":"Stock is low"},"level":"warning"}`, true},
		"messages with different parameters":    {`{"logentry":{"message":"Stock of %s","params":["pen"]}}`, `{"logentry":{"message":"Stock of %s","params":["book"]}}`, true},
		"synthetic, without a stack trace":      {synthetic("Stock is low", ""), synthetic("Stock is high", ""), false},
		"synthetic, equal place":                {synthetic("Stock is low", `{"filename":"/a.js","function":"check","lineno":3}`), synthetic("Stock is high", `{"filename":"/a.js","function":"check","lineno":5}`), true},
		"synthetic, different code":             {synthetic("Stock is low", `{"filename":"/a.js","function":"check","context_line":"  low()"}`), synthetic("Stock is low", `{"filename":"/a.js","function":"check","context_line":"high()"}`), false},
		"synthetic, different callers":          {synthetic("Stock is low", `{"filename":"/a.js","function":"one"},{"filename":"/a.js","function":"check"}`), synthetic("Stock is low", `{"filename":"/a.js","function":"two"},{"filename":"/a.js","function":"check"}`), false},
		"synthetic, different libraries":        {synthetic("Stock is low", `{"filename":"/v1.js","function":"x"},{"filename":"/a.js","function":"check","in_app":true}`), synthetic("Stock is low", `{"filename":"/v2.js","function":"y"},{"filename":"/a.js","function":"check","in_app":true}`), true},
		"synthetic, new host and version":       {synthetic("Stock is low", `{"filename":"https://a.example/a.js?v=1","function":"check"}`), synthetic("Stock is low", `{"filename":"https://b.example/a.js?v=2","function":"check"}`), true},
		"a message is not an error":             {`{"message":"ValueError: Bad cart"}`, `{"exception":[{"type":"ValueError","value":"Bad cart"}]}`, false},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			one, two := read(t, test.one), read(t, test.two)
			if (one.Fingerprint == two.Fingerprint) != test.same {
				t.Errorf("same = %v, want %v\n%+v\n%+v", !test.same, test.same, one, two)
			}
		})
	}
}

// synthetic is a message from a JavaScript SDK.
func synthetic(message, frames string) string {
	return `{"platform":"javascript","message":"` + message + `","exception":[{"value":"` + message + `","mechanism":{"synthetic":true},"stacktrace":{"frames":[` + frames + `]}}]}`
}

func TestSummary(t *testing.T) {
	tests := map[string]struct{ event, title, culprit, level string }{
		"error": {`{"platform":"python","exception":{"values":[{"type":"KeyError","value":"a"},{"type":"ValueError","value":"Bad cart\nLine 2",` + frames + `}]}}`,
			"ValueError: Bad cart", "app.cart in load", "error"},
		"javascript": {`{"platform":"node","exception":{"values":[{"type":"Error","value":"x","stacktrace":{"frames":[{"filename":"/app.js","function":"run"},{"filename":"/b.js"}]}}]}}`,
			"Error: x", "?(/b.js)", "error"},
		"transaction":            {`{"transaction":"/pay","exception":{"values":[{"type":"Error",` + frames + `}]}}`, "Error", "/pay", "error"},
		"no type":                {`{"exception":{"values":[{"value":"lost"}]}}`, "Error: lost", "", "error"},
		"synthetic":              {`{"exception":{"values":[{"type":"Error","value":"Stock is low","mechanism":{"synthetic":true},` + frames + `}]}}`, "load", "", "error"},
		"synthetic, no function": {synthetic("Stock is low", `{"filename":"/a.js"}`), "Error: Stock is low", "", "error"},
		"synthetic, empty":       {`{"exception":{"values":[{"type":"Error","mechanism":{"synthetic":true},` + frames + `}]}}`, "load", "", "error"},
		"stack in the thread": {`{"platform":"go","exception":[{"type":"Error","value":"x"}],"threads":{"values":[{"id":1},{"id":2,"current":true,` + frames + `}]}}`,
			"Error: x", "", "error"},
		"message":               {`{"message":"Stock is low","level":"warning","request":{"url":"https://a.example/x"}}`, "Stock is low", "https://a.example/x", "warning"},
		"message with values":   {`{"logentry":{"message":"%s has %d of %s","params":["Shop",3]}}`, "%s has %d of %s", "", "error"},
		"message with a list":   {`{"message":{"message":"%s has %d","params":["Shop",3]}}`, "Shop has 3", "", "error"},
		"message with names":    {`{"logentry":{"message":"{shop} has {n}","params":{"shop":"One","n":3}}}`, "One has 3", "", "error"},
		"nothing":               {`{}`, "<unlabeled event>", "", "error"},
		"empty exception":       {`{"exception":{"values":[]},"message":"m"}`, "m", "", "error"},
		"empty exception entry": {`{"exception":{"values":[null,{}]},"message":"m"}`, "m", "", "error"},
		"value is not text":     {`{"exception":[{"type":"Error","value":{"code":7}}]}`, `Error: {"code":7}`, "", "error"},
		"wrong types":           {`{"exception":[{"type":"Error","value":"x","stacktrace":7},{"type":"E","stacktrace":{"frames":[1,null,{"function":"f","lineno":"z","filename":"a"}]}}],"level":5,"transaction":[],"message":7}`, "E", "a in f", "error"},
		"NUL":                   {`{"message":"a\u0000b","transaction":"\u0000"}`, "ab", "", "error"},
		"unknown level":         {`{"message":"m","level":"LOUD"}`, "m", "", "error"},
		"long":                  {`{"message":"` + strings.Repeat("ñ", 300) + `"}`, strings.Repeat("ñ", 99) + "…", "", "error"},
	}
	for name, test := range tests {
		t.Run(name, func(t *testing.T) {
			got := read(t, test.event)
			if got.Title != test.title || got.Culprit != test.culprit || got.Level != test.level {
				t.Errorf("got %q, %q, %q\nwant %q, %q, %q", got.Title, got.Culprit, got.Level, test.title, test.culprit, test.level)
			}
		})
	}
}

func TestReadRejectsWhatIsNotAnObject(t *testing.T) {
	for _, text := range []string{"", "null", "[]", `"a"`, "{", `{"a":1}x`} {
		if _, err := Read([]byte(text)); err == nil {
			t.Errorf("%q has no error", text)
		}
	}
}

// Every JSON object is an event, and PostgreSQL can store its summary.
func FuzzSummary(f *testing.F) {
	f.Add([]byte(`{"contexts":{"trace":{"trace_id":"aa112233445566778899001122334455"}}}`))
	f.Add([]byte(`{"contexts":{"trace":{"trace_id":"00000000000000000000000000000000"}}}`))
	f.Add([]byte(`{"exception":{"values":[{"type":"E","value":"v","mechanism":{"synthetic":true},` + frames + `}]},"fingerprint":["{{ default }}",7,null]}`))
	f.Add([]byte(`{"logentry":{"message":"%s {a} %%","params":["x"]},"threads":[{"id":1,"current":true}]}`))
	f.Add([]byte(`{"message":{"message":"{a}","params":{"a":"\u0000"}},"level":"warning","request":{"url":"u"}}`))
	f.Add([]byte(`{"timestamp":"2026-01-02T03:04:05Z","breadcrumbs":[{"timestamp":1e9,"data":[["a",1],{"key":"b","value":{}}]}],"request":{"query_string":"?a=%20b&c","cookies":"a=b; c","headers":{"User-Agent":"Mozilla/5.0 (X11; Linux x86_64) Chrome/1.0"}},"contexts":{"x":7,"os":{"name":"Linux"}},"tags":{"a":null}}`))
	f.Fuzz(func(t *testing.T, text []byte) {
		payload, err := Read(text)
		var object map[string]json.RawMessage
		if (err == nil) != (json.Unmarshal(text, &object) == nil && object != nil) {
			t.Fatalf("error = %v", err)
		}
		if err != nil {
			return
		}
		if id := payload.TraceID(); id != nil && *id == [16]byte{} {
			t.Fatal("all-zero trace would join unrelated errors")
		}
		if detail, err := ReadDetail(text, nil); err != nil {
			t.Fatalf("a reader cannot open the event: %v", err)
		} else if _, err := json.Marshal(detail); err != nil {
			t.Fatalf("the detail is not JSON: %v", err)
		}
		one, two := payload.Summary(), payload.Summary()
		if one != two {
			t.Fatal("the summary is not stable")
		}
		for _, value := range []string{one.Title, one.Culprit, one.Level} {
			if strings.ContainsRune(value, 0) || strings.ToValidUTF8(value, "") != value || len([]rune(value)) > 200 {
				t.Fatalf("cannot store %q", value)
			}
		}
		stored := []Field{{Key: "search", Value: one.Search}}
		for _, tag := range payload.SearchTags() {
			if tag.Key == "" || tag.Value == "" || len([]rune(tag.Key)) > 200 || len([]rune(tag.Value)) > 200 {
				t.Fatalf("cannot index %q", tag)
			}
			stored = append(stored, tag)
		}
		for _, field := range stored {
			if text := field.Key + field.Value; strings.ContainsRune(text, 0) || strings.ToValidUTF8(text, "") != text {
				t.Fatalf("cannot store %q", field)
			}
		}
		if one.Title == "" || one.Level == "" {
			t.Fatalf("empty: %+v", one)
		}
	})
}

func TestSince(t *testing.T) {
	now := time.Date(2026, 3, 10, 12, 0, 0, 0, time.UTC)
	for text, want := range map[string]string{
		`{}`:                                     "0001-01-01",
		`{"timestamp":"soon"}`:                   "0001-01-01",
		`{"timestamp":{"at":1}}`:                 "0001-01-01",
		`{"timestamp":"2026-03-10T12:00:00Z"}`:   "2026-03-09",
		`{"timestamp":"2026-03-11T11:00:00Z"}`:   "2026-03-10",
		`{"timestamp":"2026-03-12T00:00:00Z"}`:   "0001-01-01",
		`{"timestamp":1767225600}`:               "2025-12-31",
		`{"timestamp":"2026-01-01T01:00+02:00"}`: "0001-01-01",
	} {
		payload, err := Read([]byte(text))
		if err != nil {
			t.Fatal(err)
		}
		if got := payload.Since(now).Format(time.DateOnly); got != want {
			t.Errorf("%s: got %s, want %s", text, got, want)
		}
	}
}
