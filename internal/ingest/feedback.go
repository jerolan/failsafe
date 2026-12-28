package ingest

import (
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/json"
	"errors"
	"net/http"
	"net/mail"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/jerolan/failsafe/internal/httpapi"
)

type report struct {
	id     [16]byte
	event  *[16]byte
	legacy bool
	Name   string
	Email  string
	Text   string `json:"comments"`
}

var errReport = httpapi.Fail(400, "Check the feedback fields and event ID")

func (f *report) validate() error {
	for field, limit := range map[*string]int{&f.Name: 128, &f.Email: 75, &f.Text: 4096} {
		*field = strings.TrimSpace(*field)
		if !httpapi.IsText(*field) || utf8.RuneCountInString(*field) > limit {
			return errReport
		}
	}
	if f.Text == "" {
		return errReport
	}
	return nil
}

func parseReport(it item, envelope string) (report, error) {
	var input struct {
		report
		ID       string `json:"event_id"`
		Contexts struct {
			Feedback struct {
				Name    string
				Message string
				Email   string `json:"contact_email"`
				Event   string `json:"associated_event_id"`
			}
		}
	}
	if json.Unmarshal(it.data, &input) != nil {
		return report{}, errReport
	}
	f := input.report
	id, ok := parseID(input.ID)
	if it.kind == "user_report" {
		if !ok {
			return report{}, errReport
		}
		f.id, f.event, f.legacy = id, &id, true
	} else {
		if input.ID == "" {
			id, ok = parseID(envelope)
		}
		if !ok {
			if input.ID != "" || envelope != "" {
				return report{}, errReport
			}
			_, _ = rand.Read(id[:])
		}
		data := input.Contexts.Feedback
		f = report{id: id, Name: data.Name, Email: data.Email, Text: data.Message}
		if data.Event != "" {
			event, ok := parseID(data.Event)
			if !ok {
				return report{}, errReport
			}
			f.event = &event
		}
	}
	err := f.validate()
	return f, err
}

func (s *Service) saveReport(ctx context.Context, project destination, f report, dialog bool) error {
	rules := project.rules
	if rules.Enabled() {
		f.Name = rules.Text("name", f.Name)
		if rules.ScrubEmails {
			f.Email = ""
		} else {
			f.Email = rules.Text("contact_email", rules.Text("email", f.Email))
		}
		f.Text = rules.Text("message", rules.Text("comments", f.Text))
	}
	// Only the legacy protocol revises an answer. A widget submission has
	// its own identity, even if another submission names the same event.
	tag, err := s.db.Exec(ctx, `insert into feedback(project_id,legacy,report_id,event_id,name,email,message)
		select $1::bigint,$2::boolean,$3::uuid,$4::uuid,$5::text,$6::text,$7::text
		where $8 or not $2 or not exists (select from events where project_id=$1 and event_id=$4 and received_at < now()-interval '30 minutes')
		on conflict(project_id,legacy,report_id) do update set name=excluded.name,email=excluded.email,message=excluded.message
		where feedback.legacy and ($8 or feedback.created_at >= now()-interval '5 minutes')`,
		project.id, f.legacy, f.id, f.event, f.Name, f.Email, f.Text, dialog)
	if err == nil && tag.RowsAffected() == 0 && f.legacy {
		return httpapi.Fail(409, "Feedback for this event cannot be changed")
	}
	return err
}

//go:embed dialog.js
var script []byte

func (s *Service) dialog(w http.ResponseWriter, r *http.Request) error {
	h := w.Header()
	h.Set("Access-Control-Allow-Origin", "*")
	h.Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	h.Set("Access-Control-Allow-Headers", "Content-Type")
	h.Set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'")
	h.Set("X-Frame-Options", "DENY")
	if r.Method == "OPTIONS" {
		w.WriteHeader(204)
		return nil
	}
	if len(r.URL.RawQuery) > 16384 {
		return httpapi.Fail(414, "Dialog options are too long")
	}
	q := r.URL.Query()
	dsn, err := url.Parse(q.Get("dsn"))
	if err != nil || (dsn.Scheme != "http" && dsn.Scheme != "https") || dsn.Hostname() == "" || dsn.RawQuery != "" || dsn.Fragment != "" {
		return errDenied
	}
	if _, password := dsn.User.Password(); password || len(dsn.User.Username()) != 32 || dsn.RawPath != "" {
		return errDenied
	}
	r.SetPathValue("project", strings.TrimPrefix(dsn.Path, "/"))
	project, err := s.authorize(r, dsn.User.Username())
	if err != nil {
		return err
	}
	id, ok := parseID(q.Get("eventId"))
	if !ok {
		return errReport
	}
	switch r.Method {
	case "GET":
		h.Set("Content-Type", "application/javascript; charset=utf-8")
		_, err = w.Write(script)
		return err
	case "POST":
		r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
		if err := r.ParseForm(); err != nil {
			var large *http.MaxBytesError
			if errors.As(err, &large) {
				return httpapi.Fail(413, "Feedback is too large")
			}
			return errReport
		}
		f := report{id: id, event: &id, legacy: true, Name: r.PostForm.Get("name"), Email: r.PostForm.Get("email"), Text: r.PostForm.Get("comments")}
		if f.validate() != nil || f.Name == "" {
			return errReport
		}
		if address, err := mail.ParseAddress(f.Email); err != nil || address.Address != f.Email {
			return errReport
		}
		if err := s.saveReport(r.Context(), project, f, true); err != nil {
			return err
		}
		w.WriteHeader(200)
		return nil
	default:
		h.Set("Allow", "GET, POST, OPTIONS")
		return httpapi.Fail(405, "Use GET or POST")
	}
}
