package events

import (
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestSentryGrouping(t *testing.T) {
	data, err := os.ReadFile("testdata/sentry.json")
	if err != nil {
		t.Fatal(err)
	}
	var pairs []struct {
		Name    string
		Events  [2]json.RawMessage
		Same    bool
		Answers [2]struct {
			Title, Culprit string
			Variants       []string
		}
	}
	if err := json.Unmarshal(data, &pairs); err != nil {
		t.Fatal(err)
	}
	if len(pairs) < 50 {
		t.Fatal("incomplete recording")
	}
	for _, pair := range pairs {
		t.Run(pair.Name, func(t *testing.T) {
			var summaries [2]Summary
			for i, event := range pair.Events {
				s := read(t, string(event))
				summaries[i] = s
				want := pair.Answers[i]
				if s.Title != want.Title || s.Culprit != want.Culprit || s.Variants != strings.Join(want.Variants, ",") {
					t.Errorf("event %d: got %q %q %q, want %+v", i, s.Title, s.Culprit, s.Variants, want)
				}
			}
			a, b := summaries[0], summaries[1]
			same := a.Fingerprint == b.Fingerprint || a.Fingerprint == b.System || a.System == b.Fingerprint || a.System == b.System
			if same != pair.Same {
				t.Errorf("same issue = %v, want %v", same, pair.Same)
			}
		})
	}
}

func FuzzGrouping(f *testing.F) {
	f.Add("payment 123 at 10.34.2.1", "javascript", "app.run")
	f.Add("a.b.c.d", "java", "lambda$1")
	f.Fuzz(func(t *testing.T, message, platform, function string) {
		p := Payload{Platform: platform, Message: Message{Formatted: message}}
		if p.Summary() != p.Summary() || parameterize(message) != parameterize(message) {
			t.Fatal("unstable message")
		}
		p.Stacktrace.Frames = []Frame{{Function: function, Filename: message, InApp: true}}
		if p.Summary() != p.Summary() {
			t.Fatal("unstable stack")
		}
	})
}

func TestLargeGroupingInputs(t *testing.T) {
	// Include many partial hostname matches and variable references to a
	// single long message. Neither may multiply the input size without bound.
	message := strings.Repeat("a.", 10000)
	if parameterize(message) != message {
		t.Fatal("messages above the parameterization limit must stay intact")
	}
	p := Payload{Message: Message{Formatted: message}}
	for range 20000 {
		p.Fingerprint = append(p.Fingerprint, "{{ raw_message }}")
	}
	if p.Summary() != p.Summary() {
		t.Fatal("unstable expanded fingerprint")
	}
}
