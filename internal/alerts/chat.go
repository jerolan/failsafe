package alerts

import (
	"bytes"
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
	"googlechat": 15000, "teams": 12000, "feishu": 9000,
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

// Keep each event field on one line, including inside Zulip code fences.
func literal(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) || r == '\u2028' || r == '\u2029' {
			return ' '
		}
		return r
	}, s)
}

var cardHTML = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", "\n", "<br>")

func chatEscape(kind, text string) string {
	switch kind {
	case "googlechat":
		return cardHTML.Replace(text)
	case "discord":
		var escaped strings.Builder
		for _, r := range text {
			if strings.ContainsRune("\\*_~`[]<>|#", r) {
				escaped.WriteByte('\\')
			}
			escaped.WriteRune(r)
		}
		return escaped.String()
	}
	return text
}

func (r report) chatText(kind string) (string, string) {
	limit := budgets[kind]
	// Cut the original text before inserting escapes. Discord can double it;
	// a Google Chat card can encode one & as the five bytes &amp;.
	switch kind {
	case "discord":
		limit /= 2
	case "googlechat":
		limit /= 5
	}
	title := "Failsafe alert"
	if r.RuleLink == "" {
		title = "Failsafe test"
	} else if r.Total > 1 {
		title += fmt.Sprintf(" (%d issues)", r.Total)
	}
	if len(r.Issues) == 0 {
		sample := literal(r.TestText())
		if kind == "zulip" {
			sample = "~~~text\n" + sample + "\n~~~"
		}
		return title, chatEscape(kind, cut(title+"\n"+sample, limit))
	}
	text := title
	subject, detail := "Issue: ", "Culprit: "
	if r.Uptime {
		subject, detail = "Monitor: ", "Reason: "
	}
	for _, issue := range r.Issues {
		line := subject + cut(literal(issue.Title), 480)
		if issue.Culprit != "" {
			line += "\n" + detail + cut(literal(issue.Culprit), 240)
		}
		for _, f := range issue.Fields {
			line += "\n• " + cut(literal(f.Title), 64) + ": " + cut(literal(f.Value), 160)
		}
		prefix, suffix := "\n\n", "\n"+issue.Link
		if kind == "zulip" {
			// Zulip disables backslash escaping. No user text starts a line.
			prefix, suffix = "\n\n~~~text\n", "\n~~~"+suffix
		}
		room := limit - len(text) - len(prefix) - len(suffix)
		if room < len(line) && text != title {
			break
		}
		if room < len("…") {
			suffix = ""
			if kind == "zulip" {
				suffix = "\n~~~"
			}
			room = limit - len(text) - len(prefix) - len(suffix)
		}
		text += prefix + cut(line, room) + suffix
	}
	return title, chatEscape(kind, text)
}

// The request is JSON, never inline HTML. Keep literal angle brackets and
// ampersands within the byte budgets even when they fill the entire message.
func chatJSON(payload any) ([]byte, error) {
	var body bytes.Buffer
	encoder := json.NewEncoder(&body)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(payload)
	return body.Bytes(), err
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
		blocks := []object{{"type": "section", "text": object{"type": "plain_text", "text": text}}}
		if len(r.Issues) > 0 {
			label := "View issue"
			if r.Uptime {
				label = "View monitor"
			}
			link := "<" + r.Issues[0].Link + "|" + label + ">"
			blocks = append(blocks, object{"type": "section", "text": object{"type": "mrkdwn", "text": link, "verbatim": true}})
		}
		return chatJSON(object{"text": title, "blocks": blocks})
	case "discord":
		// Without wait, Discord can acknowledge a message it did not save.
		query := req.URL.Query()
		query.Set("wait", "true")
		req.URL.RawQuery = query.Encode()
		return chatJSON(object{"content": text, "allowed_mentions": object{"parse": []string{}}})
	case "googlechat":
		widget := object{"textParagraph": object{"text": text}}
		card := object{"sections": []object{{"widgets": []object{widget}}}}
		return chatJSON(object{"cardsV2": []object{{"cardId": "alert", "card": card}}})
	case "teams":
		card := object{
			"$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
			"type":    "AdaptiveCard", "version": "1.4",
			"body": []object{{"type": "RichTextBlock", "inlines": []object{{"type": "TextRun", "text": text}}}},
		}
		return chatJSON(object{"type": "message", "attachments": []object{{
			"contentType": "application/vnd.microsoft.card.adaptive", "contentUrl": nil, "content": card,
		}}})
	case "feishu":
		paragraph := []object{{"tag": "text", "text": text}}
		post := object{"zh_cn": object{"title": title, "content": [][]object{paragraph}}}
		return chatJSON(object{"msg_type": "post", "content": object{"post": post}})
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
