package alerts

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"unicode"
	"unicode/utf8"
)

type zulip struct {
	Email   string `json:"email"`
	Key     string `json:"key"`
	Channel string `json:"channel"`
}

// Use byte budgets, conservative even for clients counting UTF-16 units.
// Leave space for JSON escaping and the card envelope in byte-limited APIs.
var budgets = map[string]int{
	"slack": 3000, "discord": 2000, "ntfy": 4096, "zulip": 9000,
	"googlechat": 14000, "teams": 12000, "feishu": 9000,
}

func cut(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	end := limit - len("…")
	for !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end] + "…"
}

// Even plain text can turn into mentions or automatic links. Use visible
// equivalents for markup delimiters; only Failsafe supplies links and lines.
func literal(s string) string {
	return strings.Map(func(r rune) rune {
		switch {
		case unicode.IsControl(r), unicode.Is(unicode.Cf, r), r == '\u2028', r == '\u2029':
			return ' '
		case strings.ContainsRune("@<>[](){}*_~`|&\\#", r):
			return r + 0xfee0
		case r == '.':
			return '․'
		case r == ':':
			return '∶'
		}
		return r
	}, s)
}

func (r report) chatText(kind string) (string, string) {
	limit := budgets[kind]
	title := "Failsafe alert"
	if r.RuleLink == "" {
		title = "Failsafe test"
	} else if r.Total > 1 {
		title += fmt.Sprintf(" (%d issues)", r.Total)
	}
	if len(r.Issues) == 0 {
		return title, cut(title+"\n"+literal(r.TestText()), limit)
	}
	text := title
	for _, issue := range r.Issues {
		link := issue.Link
		if kind == "slack" {
			link = "<" + link + "|View issue>"
		}
		line := "\n\n" + cut(literal(issue.Title), 480) + "\n" + link
		if issue.Culprit != "" {
			line += "\n" + cut(literal(issue.Culprit), 240)
		}
		for _, f := range issue.Fields {
			line += "\n" + cut(literal(f.Title), 64) + ": " + cut(literal(f.Value), 160)
		}
		if len(text)+len(line) > limit && text != title {
			break
		}
		text += line
	}
	return title, cut(text, limit)
}

func (r report) body(to Recipient, req *http.Request) ([]byte, error) {
	req.Header.Set("Content-Type", "application/json")
	if to.Kind == "webhook" {
		return r.webhook()
	}
	title, text := r.chatText(to.Kind)
	type object = map[string]any
	switch to.Kind {
	case "slack":
		return json.Marshal(object{"text": title, "blocks": []object{{"type": "section", "text": object{"type": "mrkdwn", "text": text, "verbatim": true}}}})
	case "discord":
		// Without wait, Discord can acknowledge a message it did not save.
		query := req.URL.Query()
		query.Set("wait", "true")
		req.URL.RawQuery = query.Encode()
		return json.Marshal(object{"content": text, "allowed_mentions": object{"parse": []string{}}})
	case "googlechat":
		return json.Marshal(object{"text": text})
	case "teams":
		card := object{
			"$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
			"type":    "AdaptiveCard", "version": "1.4",
			"body": []object{{"type": "TextBlock", "text": text, "wrap": true}},
		}
		return json.Marshal(object{"type": "message", "attachments": []object{{
			"contentType": "application/vnd.microsoft.card.adaptive", "contentUrl": nil, "content": card,
		}}})
	case "feishu":
		return json.Marshal(object{"msg_type": "text", "content": object{"text": text}})
	case "ntfy":
		req.Header.Set("Content-Type", "text/plain; charset=utf-8")
		req.Header.Set("Title", title)
		req.Header.Set("Tags", "warning")
		if len(r.Issues) > 0 {
			req.Header.Set("Click", r.Issues[0].Link)
		}
		return []byte(text), nil
	case "zulip":
		req.URL.Path = strings.TrimRight(req.URL.Path, "/") + "/api/v1/messages"
		req.SetBasicAuth(to.Zulip.Email, to.Zulip.Key)
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		data := url.Values{"type": {"channel"}, "to": {to.Zulip.Channel}, "topic": {"Failsafe alerts"}, "content": {text}}
		return []byte(data.Encode()), nil
	}
	return nil, fmt.Errorf("unknown webhook format")
}
