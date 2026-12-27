package alerts

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	// maxIssues is the largest number of issues in one message.
	maxIssues = 20
	// maxOpen is how many messages one replica sends at the same time.
	maxOpen = 20
)

// waits has the time before each new attempt. After the last one, the delivery
// has failed.
var waits = []time.Duration{10 * time.Second, time.Minute, 5 * time.Minute, 30 * time.Minute}

// attempts is how often Failsafe tries to deliver an alert.
var attempts = len(waits) + 1

// Deliver sends the alerts that wait, until ctx ends. It then finishes the
// attempts in progress.
func (s *Service) Deliver(ctx context.Context) {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for ctx.Err() == nil {
		// A stop must not leave a delivery without its result.
		sent, err := s.deliverNext(context.WithoutCancel(ctx))
		if err != nil {
			slog.Error("cannot deliver alerts", "error", err)
		}
		if sent == maxOpen {
			continue
		}
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
}

type delivery struct {
	id, address    string
	alert, project int64
	tags           []string
	attempt        int
}

// deliverNext takes deliveries for this replica. If the process dies during an
// attempt, nobody knows its result, so another attempt follows with the same ID.
func (s *Service) deliverNext(ctx context.Context) (int, error) {
	rows, err := s.db.Query(ctx, `
		update alert_deliveries d set attempts = d.attempts + 1, next_attempt_at = now() + interval '1 minute'
		from alerts a, alert_rules r, alert_recipients t
		where a.id = d.alert_id and r.id = a.rule_id and t.id = d.recipient_id and d.id in (
			select id from alert_deliveries where next_attempt_at <= now() order by next_attempt_at limit $1 for update skip locked
		)
		returning d.id::text, t.address, d.alert_id, r.project_id, t.tags, d.attempts`, maxOpen)
	if err != nil {
		return 0, err
	}
	all, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (d delivery, err error) {
		return d, row.Scan(&d.id, &d.address, &d.alert, &d.project, &d.tags, &d.attempt)
	})
	if err != nil {
		return 0, err
	}
	var group sync.WaitGroup
	for _, d := range all {
		group.Go(func() {
			if err := s.deliver(ctx, d); err != nil {
				slog.Error("cannot deliver an alert", "delivery", d.id, "error", err)
			}
		})
	}
	group.Wait()
	return len(all), nil
}

func (s *Service) deliver(ctx context.Context, d delivery) error {
	var problem error
	again := false
	if d.attempt > attempts {
		problem = errors.New("the server stopped during the last attempt")
	} else {
		message, err := s.message(ctx, d.project, d.tags,
			"join alert_issues a on a.issue_id = i.id and a.alert_id = $1 order by i.id", d.alert)
		if err != nil {
			return err // The next attempt starts when the time of this one ends.
		}
		again, problem = s.post(ctx, d.address, d.id, message)
	}
	if problem == nil {
		_, err := s.db.Exec(ctx, "update alert_deliveries set delivered_at = now(), next_attempt_at = null, problem = '' where id = $1", d.id)
		return err
	}
	slog.Warn("an alert was not delivered", "delivery", d.id, "attempt", d.attempt, "problem", problem)
	var wait *time.Duration
	if again && d.attempt < attempts {
		wait = &waits[d.attempt-1]
	}
	_, err := s.db.Exec(ctx, "update alert_deliveries set next_attempt_at = now() + $2::interval, problem = $3 where id = $1", d.id, wait, sentence(problem))
	return err
}

// post sends the message. It reports whether another attempt can succeed.
func (s *Service) post(ctx context.Context, address, id string, message []byte) (again bool, err error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, address, bytes.NewReader(message))
	if err != nil {
		return false, errors.New("the URL is not valid")
	}
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("User-Agent", "Failsafe")
	// A receiver can use this to ignore a message that it already has.
	request.Header.Set("Failsafe-Delivery", id)
	response, err := s.client.Do(request)
	if err != nil {
		var details *url.Error
		if errors.Is(err, errInternal) {
			return false, errInternal
		}
		if errors.As(err, &details) {
			if details.Timeout() {
				return true, errors.New("the receiver did not answer in time")
			}
			err = details.Err // Without the URL, which can contain a secret.
		}
		return true, fmt.Errorf("cannot reach the receiver: %w", err)
	}
	defer response.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(response.Body, 64<<10))
	switch status := response.StatusCode; {
	case status >= 200 && status < 300:
		return false, nil
	case status >= 300 && status < 400:
		return false, fmt.Errorf("the receiver answered %d. Failsafe does not follow redirects", status)
	default:
		return status >= 500 || status == http.StatusRequestTimeout || status == http.StatusTooManyRequests, fmt.Errorf("the receiver answered %d", status)
	}
}

type attachment struct {
	Title  string  `json:"title"`
	Link   string  `json:"title_link,omitempty"`
	Text   string  `json:"text"`
	Color  string  `json:"color,omitempty"`
	Fields []field `json:"fields,omitempty"`
}

type field struct {
	Title string `json:"title"`
	Value string `json:"value"`
	Short bool   `json:"short"`
}

var colors = map[string]string{"info": "#4b60b4", "warning": "#e9b949", "error": "#e52b50", "fatal": "#e52b50"}

var standardTags = []struct{ key, title string }{{"environment", "Environment"}, {"server_name", "Server Name"}, {"release", "Release"}}

// message describes issues of a project in the format of Slack, which many
// other programs accept. The selection continues "from issues i".
func (s *Service) message(ctx context.Context, project int64, tags []string, selection string, argument any) ([]byte, error) {
	var name string
	if err := s.db.QueryRow(ctx, "select name from projects where id = $1", project).Scan(&name); err != nil {
		return nil, err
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
		select i.id, i.title, i.culprit, i.level, count(*) over (), (
			select coalesce(jsonb_object_agg(key, value), '{}')
			from (select distinct on (key) key, value from issue_tags where issue_id = i.id and key = any($2) order by key, day desc, value) t
		)
		from issues i `+selection+fmt.Sprintf(" limit %d", maxIssues), argument, keys)
	if err != nil {
		return nil, err
	}
	var id, total int64
	var title, culprit, level string
	var values map[string]string
	attachments := []attachment{}
	_, err = pgx.ForEachRow(rows, []any{&id, &title, &culprit, &level, &total, &values}, func() error {
		fields := []field{{"Project", name, true}}
		for _, tag := range shown {
			if value := values[tag.key]; value != "" {
				fields = append(fields, field{tag.title, value, tag.key == "environment" || tag.key == "server_name"})
				delete(values, tag.key)
			}
		}
		attachments = append(attachments, attachment{title, fmt.Sprintf("%s/issues/%d", s.publicURL, id), culprit, colors[level], fields})
		values = nil
		return nil
	})
	if err != nil {
		return nil, err
	}
	text := "Failsafe alert"
	if total > 1 {
		text += fmt.Sprintf(" (%d issues)", total)
	}
	if len(attachments) == 0 {
		text = "Failsafe test"
		attachments = append(attachments, attachment{Title: text, Text: "The alerts of the project " + name + " can reach this address."})
	}
	return json.Marshal(map[string]any{"text": text, "attachments": attachments})
}

// sentence is the text that a developer sees.
func sentence(err error) string {
	text := strings.ToValidUTF8(strings.ReplaceAll(err.Error(), "\x00", ""), "")
	return strings.ToUpper(text[:1]) + text[1:]
}
