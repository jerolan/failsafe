package ingest

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"mime"
	"net/http"
	"net/url"
	"strings"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/httpapi"
)

var (
	errFiltered = errors.New("filtered CSP source")
	errOther    = errors.New("unsupported browser report")
)

func (s *Service) security(r *http.Request, b *body, project destination) (upload, error) {
	if project.id == 0 {
		return upload{}, errDenied
	}
	kind, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	switch kind {
	case "application/csp-report", "application/reports+json", "application/json":
	default:
		return upload{}, httpapi.Fail(415, "Expected a browser security report")
	}
	data, err := b.take(rest, 4*maxEvent)
	if err != nil {
		return upload{}, err
	}
	reports := splitReports(data)
	if len(reports) == 0 || len(reports) > 100 {
		return upload{}, httpapi.Fail(400, "Send between 1 and 100 browser reports")
	}
	sent := upload{project: project}
	var filtered, refused int64
	for _, raw := range reports {
		payload, err := parseCSP(raw)
		switch err {
		case errOther:
			continue
		case errFiltered:
			filtered++
		case nil:
			if err := b.claim.set(b.claim.size + int64(cap(payload))); err != nil {
				return upload{}, err
			}
			sent.events = append(sent.events, item{kind: "event", data: payload})
		default:
			refused++
		}
	}
	s.outcomes.record(project.id, 0, refused, filtered)
	return sent, nil
}

// Keep slices of the bounded request. A syntax error inside a balanced item
// must not stop a browser batch at the first bad report.
func splitReports(data []byte) [][]byte {
	data = bytes.TrimSpace(data)
	if len(data) == 0 || data[0] != '[' {
		return [][]byte{data}
	}
	if data[len(data)-1] != ']' {
		return nil
	}
	data = bytes.TrimSpace(data[1 : len(data)-1])
	if len(data) == 0 {
		return nil
	}
	var reports [][]byte
	start, depth := 0, 0
	quoted := false
	for i := 0; i < len(data); i++ {
		if quoted {
			if data[i] == '\\' {
				i++
			} else if data[i] == '"' {
				quoted = false
			}
			continue
		}
		switch data[i] {
		case '"':
			quoted = true
		case '{', '[':
			depth++
		case '}', ']':
			depth--
		case ',':
			if depth == 0 {
				reports = append(reports, bytes.TrimSpace(data[start:i]))
				if len(reports) == 100 {
					return nil
				}
				start = i + 1
			}
		}
	}
	return append(reports, bytes.TrimSpace(data[start:]))
}

// Only retain browser fields. Never let a report set an event ID or fingerprint.
type violation struct {
	Document    string      `json:"document-uri"`
	DocumentURL string      `json:"documentURL"`
	Blocked     string      `json:"blocked-uri"`
	BlockedURL  string      `json:"blockedURL"`
	Effective   string      `json:"effective-directive"`
	Directive   string      `json:"effectiveDirective"`
	Violated    string      `json:"violated-directive"`
	Policy      string      `json:"original-policy"`
	Original    string      `json:"originalPolicy"`
	Sample      string      `json:"sample"`
	Script      string      `json:"script-sample"`
	Source      string      `json:"source-file"`
	File        string      `json:"sourceFile"`
	Line        json.Number `json:"line-number"`
	Row         json.Number `json:"lineNumber"`
	Column      json.Number `json:"column-number"`
	Col         json.Number `json:"columnNumber"`
	Status      json.Number `json:"status-code"`
	Code        json.Number `json:"statusCode"`
	Disposition string      `json:"disposition"`
	Referrer    string      `json:"referrer"`
}

func parseCSP(raw []byte) ([]byte, error) {
	if len(raw) > maxEvent {
		return nil, errTooLarge
	}
	var report struct {
		Legacy *violation `json:"csp-report"`
		Type   string     `json:"type"`
		Body   *violation `json:"body"`
		URL    string     `json:"url"`
	}
	if json.Unmarshal(raw, &report) != nil {
		return nil, errEvent
	}
	v := report.Legacy
	if report.Type == "csp-violation" {
		v = report.Body
	} else if report.Type != "" {
		return nil, errOther
	}
	if v == nil {
		return nil, errEvent
	}
	directive := events.Directive(v.Effective, v.Directive, v.Violated)
	if directive == "" {
		return nil, errEvent
	}
	blocked := cmp.Or(v.Blocked, v.BlockedURL, "self")
	document := cmp.Or(v.Document, v.DocumentURL, report.URL)
	source := cmp.Or(v.Source, v.File)
	if noise(blocked) || noise(document) || noise(source) {
		return nil, errFiltered
	}
	fields := map[string]string{
		"effective_directive": directive, "blocked_uri": blocked, "document_uri": document,
		"violated_directive": v.Violated, "original_policy": cmp.Or(v.Policy, v.Original),
		"source_file": source, "script_sample": cmp.Or(v.Sample, v.Script),
		"referrer": v.Referrer, "disposition": v.Disposition,
		"line_number": string(cmp.Or(v.Line, v.Row)), "column_number": string(cmp.Or(v.Column, v.Col)),
		"status_code": string(cmp.Or(v.Status, v.Code)),
	}
	for name, value := range fields {
		if value == "" {
			delete(fields, name)
		}
	}
	tags := map[string]string{"effective-directive": directive, "blocked-uri": blocked}
	if u, err := url.Parse(blocked); err == nil && (u.Scheme == "http" || u.Scheme == "https") {
		tags["blocked-host"] = u.Hostname()
	}
	payload, err := json.Marshal(map[string]any{
		"type": "csp", "csp": fields, "tags": tags,
		"message": events.CSPTitle(directive, blocked), "culprit": events.CSPCulprit(v.Violated, document),
	})
	if err != nil || len(payload) > maxEvent {
		return nil, errTooLarge
	}
	return payload, nil
}

func noise(value string) bool {
	value = strings.ToLower(strings.TrimSpace(value))
	scheme, _, _ := strings.Cut(value, ":")
	if strings.HasSuffix(scheme, "-extension") || value == "data:text/html,chromewebdata" {
		return true
	}
	switch scheme {
	case "chrome", "about", "resource", "jar", "mxaddon-pkg", "webviewprogressproxy":
		return true
	}
	u, err := url.Parse(value)
	if err != nil {
		return false
	}
	host := strings.TrimSuffix(cmp.Or(u.Hostname(), value), ".")
	switch host {
	case "localhost", "addons.mozilla.org", "injections.adguard.com", "static.image2play.com":
		return true
	}
	return strings.HasSuffix(host, ".superfish.com") || strings.HasSuffix(host, ".metrext.com") || strings.HasSuffix(host, ".tlscdn.com")
}
