package alerts

import (
	"net/http"
	"strings"
	"testing"
	"unicode/utf8"
)

func FuzzChatReply(f *testing.F) {
	f.Add(`{"code":19024,"msg":"Key Words Not Found"}`)
	f.Add(`{"StatusCode":0}`)
	f.Add("/pathSecret?key=querySecret" + strings.Repeat("🐛", 500))
	f.Fuzz(func(t *testing.T, body string) {
		to := Recipient{Kind: "feishu", Address: "https://example.org/pathSecret?key=querySecret"}
		req, err := http.NewRequest(http.MethodPost, to.Address, nil)
		if err != nil {
			t.Fatal(err)
		}
		if accepted(to.Kind, []byte(body)) {
			if !strings.Contains(body, "0") {
				t.Fatal("accepted without a success code")
			}
			return
		}
		text := answer(to, req, []byte(body))
		if !utf8.ValidString(text) || len(text) > 514 || strings.Contains(text, "pathSecret") || strings.Contains(text, "querySecret") {
			t.Fatal("unsafe refusal")
		}
	})
}

func TestChatTextLimits(t *testing.T) {
	issue := reported{Title: strings.Repeat("🐛", 3000), Link: "https://example.org/issues/4"}
	for range 25 {
		issue.Fields = append(issue.Fields, field{Title: "region", Value: strings.Repeat("🌏", 200)})
	}
	r := report{Total: 20, RuleLink: "https://example.org/alerts/1"}
	for range 20 {
		r.Issues = append(r.Issues, issue)
	}
	for kind, budget := range budgets {
		_, text := r.chatText(kind)
		if !utf8.ValidString(text) || len(text) > budget || !strings.Contains(text, issue.Link) || !strings.Contains(text, "🌏") {
			t.Errorf("%s lost the link or a character, or exceeded the budget", kind)
		}
	}
}

func TestChatTitles(t *testing.T) {
	ordinary := "TypeError: user_id is undefined (app/checkout.py) [a|b] * 2 <T>"
	hostile := `@everyone @**all** <!channel> <users/all> <at user_id="all"> [x](https://evil.example) <https://evil.example|here> &` + "\n\u202e~~~"
	for kind := range budgets {
		for _, title := range []string{ordinary, hostile} {
			r := report{Issues: []reported{{Title: title, Link: "https://example.org/issues/4"}}}
			_, text := r.chatText(kind)
			want := strings.ReplaceAll(title, "\n\u202e", "  ")
			switch kind {
			case "discord":
				if title == ordinary {
					want = `TypeError: user\_id is undefined (app/checkout.py) \[a\|b\] \* 2 \<T\>`
				} else {
					want = `@everyone @\*\*all\*\* \<!channel\> \<users/all\> \<at user\_id="all"\> \[x\](https://evil.example) \<https://evil.example\|here\> &  \~\~\~`
				}
			case "zulip":
				want = "~~~text\nIssue: " + want + "\n~~~\nhttps://example.org/issues/4"
			case "googlechat":
				want = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;").Replace(want)
			}
			if !strings.Contains(text, want) {
				t.Errorf("%s: got %q, want %q", kind, text, want)
			}
		}
	}
}

func TestChatEscapeBoundaries(t *testing.T) {
	r := report{Project: "@**all**", Issues: []reported{{Title: strings.Repeat("&", 481), Link: "https://example.org/issues/4"}}}
	for range 25 {
		r.Issues[0].Fields = append(r.Issues[0].Fields, field{Title: "name", Value: strings.Repeat("<", 200)})
	}
	for range 3 {
		r.Issues = append(r.Issues, r.Issues[0])
	}
	for kind, size := range map[string]int{"feishu": 20000, "teams": 28000, "googlechat": 32000} {
		req, _ := http.NewRequest(http.MethodPost, "https://example.org", nil)
		body, err := r.body(Recipient{Kind: kind}, req)
		if err != nil || len(body) > size {
			t.Errorf("%s sent %d bytes: %v", kind, len(body), err)
		}
	}
	_, google := r.chatText("googlechat")
	if !strings.Contains(google, strings.Repeat("&amp;", 477)+"…") {
		t.Error("Google Chat cut an entity")
	}
	r.Issues[0].Title = strings.Repeat("*", 481)
	_, discord := r.chatText("discord")
	if !strings.Contains(discord, strings.Repeat(`\*`, 477)+"…") {
		t.Error("Discord cut an escape")
	}
	r.Issues = nil
	_, zulip := r.chatText("zulip")
	if !strings.Contains(zulip, "~~~text\n"+r.TestText()+"\n~~~") {
		t.Error("unprotected project name in test message")
	}
}
