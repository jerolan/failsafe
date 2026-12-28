package ingest

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/privacy"
)

var defaults = privacy.Settings{DataScrubber: true, DataScrubberDefaults: true}

func FuzzPrivacy(f *testing.F) {
	f.Add([]byte(`{"message":"Bearer hello","fingerprint":["Bearer val"],"request":{"data":"{\"password\":\"secret\"}"}}`))
	f.Add([]byte(`{"exception":{"values":[{"value":"4111 1111 1111 1111"}]},"tags":[["token","one"]]}`))
	f.Add([]byte(`{"user":{"ip_address":"{{auto}}"},"request":{"data":"{\"token\":\"raw\"}","headers":[{"key":"authorization","value":"hidden"}]}}`))
	f.Fuzz(func(t *testing.T, data []byte) {
		p, err := events.Read(data)
		if err != nil {
			return
		}
		want := p.Summary()
		rules := defaults
		rules.ScrubIPAddresses, rules.ScrubEmails = true, true
		out, got, err := prepare(data, &p, nil, rules)
		if err != nil || !json.Valid(out) || want.Fingerprint != got.Fingerprint || want.System != got.System || want.Variants != got.Variants {
			t.Fatal("invalid event or changed grouping", err)
		}
		detail, err := events.ReadDetail(out, nil)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := json.Marshal(detail); err != nil {
			t.Fatal(err)
		}
		if again := rules.Event(out); !bytes.Equal(out, again) {
			t.Fatalf("%s -> %s", out, again)
		}
	})
}

func BenchmarkPrivacy(b *testing.B) {
	for _, fill := range []string{"x", "9", ":", "@", "-----BEGIN PRIVATE KEY-----", "a@b.com ", "password=abc&", "aaaa%40a.com/", "127.0.0.1 "} {
		data := append([]byte(`{"message":"`), bytes.Repeat([]byte(fill), (maxEvent-14)/len(fill))...)
		data = append(data, '"', '}')
		for name, rules := range map[string]privacy.Settings{"off": {}, "defaults": defaults, "all": {DataScrubber: true, DataScrubberDefaults: true, ScrubEmails: true, ScrubIPAddresses: true}} {
			b.Run(name+"/"+fill, func(b *testing.B) {
				for b.Loop() {
					p, _ := events.Read(data)
					if _, _, err := prepare(data, &p, nil, rules); err != nil {
						b.Fatal(err)
					}
				}
			})
		}
	}
}

func TestPrivacy(t *testing.T) {
	rules := defaults
	rules.ScrubIPAddresses, rules.ScrubEmails = true, true
	rules.SafeFields = []string{"token_count"}
	rules.SensitiveFields = []string{"account"}
	data := []byte(`{
		"event_id":"ffeeddccbbaa99887766554433221100","release":"shop@1.0",
		"request":{"query_string":[["AccountNumber","remove1"]],"cookies":{"sessionid":"remove2"},
		"headers":{"X-API-KEY":"remove3"},"data":"{\"secret\":\"remove4\",\"name\":\"keep\"}"},
		"user":{"id":"member","ip_address":"{{auto}}"},"extra":{"items":[{"key":"Password","value":"remove5"}],
		"token_COUNT":"ok","num":4111111111111111,"ip":"[2001:db8::1]","invalid":"4111111111111112"},
		"exception":{"values":[{"value":"Bearer remove6","stacktrace":{"frames":[{"function":"login","filename":"app.js","vars":{"credentials":"remove7"}}]}}]}
	}`)
	out := rules.Event(data)
	for _, value := range []string{"remove", "{{auto}}", "4111111111111111", "2001:db8"} {
		if bytes.Contains(out, []byte(value)) {
			t.Errorf("leak: %s", value)
		}
	}
	for _, value := range []string{"member", "login", "app.js", "shop@1.0", "keep", "4111111111111112", `"token_COUNT":"ok"`} {
		if !bytes.Contains(out, []byte(value)) {
			t.Errorf("lost: %s", value)
		}
	}
	rules.DataScrubberDefaults = false
	if rules.Text("password", "visible") != "visible" || rules.Text("myAccount", "hidden") != "[Filtered]" {
		t.Fatal("custom fields must work independently of defaults")
	}
}

func TestFilteredOriginals(t *testing.T) {
	data := []byte(`{"platform":"javascript","stacktrace":{"frames":[{"filename":"a.js"}]}}`)
	p, err := events.Read(data)
	if err != nil {
		t.Fatal(err)
	}
	originals := events.Originals{"": {0: {
		File: "https://example.com/app.ts?token=needleURL", Function: "pay",
		Code: "password = request.form[x]", Before: []string{"if password:"},
		After: []string{"return password"}, Problem: "Bearer needleProblem",
	}}}
	_, summary, err := prepare(data, &p, originals, defaults)
	if err != nil {
		t.Fatal(err)
	}
	stored, err := json.Marshal([]any{summary, originals})
	if err != nil || bytes.Contains(stored, []byte("needle")) || !bytes.Contains(stored, []byte("pay")) || !bytes.Contains(stored, []byte("password = request.form[x]")) {
		t.Fatalf("wrong source context: %s (%v)", stored, err)
	}
}
