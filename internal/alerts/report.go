package alerts

import (
	"bytes"
	"context"
	_ "embed"
	"encoding/json"
	"fmt"
	html "html/template"
	text "text/template"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/email"
	"github.com/jerolan/failsafe/internal/issues"
)

// report is what an alert tells about the issues of a project. A test has no
// rule, and it can have no issues.
type report struct {
	Uptime   bool
	Org      string
	Project  string
	Slug     string
	Total    int64
	Issues   []reported
	Rule     string
	RuleLink string
	Settings string
}

type reported struct {
	Title, Culprit, Level, Link string
	Fields                      []field
}

type field struct {
	Title string `json:"title"`
	Value string `json:"value"`
	Short bool   `json:"short"`
}

var colors = map[string]string{"info": "#4b60b4", "warning": "#e9b949", "error": "#e52b50", "fatal": "#e52b50"}

// Color is the color of the level, or empty.
func (r reported) Color() string { return colors[r.Level] }

var standardTags = []struct{ key, title string }{{"environment", "Environment"}, {"server_name", "Server Name"}, {"release", "Release"}}

// report reads the issues. The selection continues "from issues i".
func (s *Service) report(ctx context.Context, project int64, tags []string, selection string, argument any) (report, error) {
	var about report
	if err := s.db.QueryRow(ctx, "select p.name, p.slug, o.slug from active_projects p join organizations o on o.id = p.organization_id where p.id = $1", project).Scan(&about.Project, &about.Slug, &about.Org); err != nil {
		return about, err
	}
	shown := standardTags[:len(standardTags):len(standardTags)]
	keys := []string{}
	for _, tag := range tags {
		shown = append(shown, struct{ key, title string }{tag, tag})
	}
	for _, tag := range shown {
		keys = append(keys, tag.key)
	}
	rows, err := s.db.Query(ctx, `
		select i.id, (select number from issue_numbers where issue_id = i.id), i.title, i.culprit, i.level, count(*) over (), (
			select coalesce(jsonb_object_agg(key, value), '{}')
			from (select distinct on (key) key, value from issue_tags where issue_id = i.id and key = any($2) order by key, day desc, value) t
		)
		from issues i `+selection+fmt.Sprintf(" limit %d", maxIssues), argument, keys)
	if err != nil {
		return about, err
	}
	var id, number int64
	var issue reported
	var values map[string]string
	_, err = pgx.ForEachRow(rows, []any{&id, &number, &issue.Title, &issue.Culprit, &issue.Level, &about.Total, &values}, func() error {
		issue.Link = fmt.Sprintf("%s/organizations/%s/issues/%d", s.publicURL, about.Org, id)
		issue.Fields = []field{{"Project", about.Project, true}, {"Issue", issues.ShortID(about.Slug, number), true}}
		for _, tag := range shown {
			if value := values[tag.key]; value != "" {
				issue.Fields = append(issue.Fields, field{tag.title, value, tag.key == "environment" || tag.key == "server_name"})
				delete(values, tag.key)
			}
		}
		about.Issues = append(about.Issues, issue)
		values = nil
		return nil
	})
	return about, err
}

// More is how many issues the message does not show.
func (r report) More() int64 { return r.Total - int64(len(r.Issues)) }

// TestText is the message of a test without issues.
func (r report) TestText() string {
	return "The alerts of the project " + r.Project + " can reach this address."
}

type attachment struct {
	Title  string  `json:"title"`
	Link   string  `json:"title_link,omitempty"`
	Text   string  `json:"text"`
	Color  string  `json:"color,omitempty"`
	Fields []field `json:"fields,omitempty"`
}

// webhook is the message in the format of Slack, which many other programs
// accept.
func (r report) webhook() ([]byte, error) {
	title := "Failsafe alert"
	if r.Total > 1 {
		title += fmt.Sprintf(" (%d issues)", r.Total)
	}
	attachments := []attachment{}
	for _, issue := range r.Issues {
		attachments = append(attachments, attachment{issue.Title, issue.Link, issue.Culprit, issue.Color(), issue.Fields})
	}
	if len(attachments) == 0 {
		title = "Failsafe test"
		attachments = append(attachments, attachment{Title: title, Text: r.TestText()})
	}
	return json.Marshal(map[string]any{"text": title, "attachments": attachments})
}

//go:embed email.html
var emailHTML string

//go:embed email.txt
var emailText string

var (
	htmlTemplate = html.Must(html.New("html").Parse(emailHTML))
	textTemplate = text.Must(text.New("text").Parse(emailText))
)

func (r report) email() (email.Message, error) {
	message := email.Message{Subject: "[" + r.Project + "] "}
	switch len(r.Issues) {
	case 0:
		message.Subject += "Failsafe test"
	case 1:
		message.Subject += r.Issues[0].Title
	default:
		message.Subject += fmt.Sprintf("%d issues", r.Total)
	}
	var page, plain bytes.Buffer
	if err := htmlTemplate.Execute(&page, r); err != nil {
		return message, err
	}
	if err := textTemplate.Execute(&plain, r); err != nil {
		return message, err
	}
	message.HTML, message.Text = page.String(), plain.String()
	return message, nil
}
