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
