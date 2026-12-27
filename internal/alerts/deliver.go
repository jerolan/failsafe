package alerts

import (
	"bytes"
	"context"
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
)

// maxOpen is how many messages of each kind one replica sends at the same
// time. Email servers permit few connections.
var maxOpen = map[string]int{"webhook": 20, "email": 4}

var errNoEmail = errors.New("email is not configured on this server. The operator can configure it with SMTP_HOST and SMTP_FROM")

// waits has the time before each new attempt. After the last one, the delivery
// has failed.
var waits = []time.Duration{10 * time.Second, time.Minute, 5 * time.Minute, 30 * time.Minute}

// attempts is how often Failsafe tries to deliver an alert.
var attempts = len(waits) + 1

// Deliver sends the alerts that wait, until ctx ends. It then finishes the
// attempts in progress.
func (s *Service) Deliver(ctx context.Context) {
	var group sync.WaitGroup
	for kind, limit := range maxOpen {
		// A slow email server does not stop the webhooks.
		group.Go(func() { s.deliverAll(ctx, kind, limit) })
	}
	group.Wait()
}

func (s *Service) deliverAll(ctx context.Context, kind string, limit int) {
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for ctx.Err() == nil {
		// A stop must not leave a delivery without its result.
		sent, err := s.deliverNext(context.WithoutCancel(ctx), kind, limit)
		if err != nil {
			slog.Error("cannot deliver alerts", "error", err)
		}
		if sent == limit {
			continue
		}
		select {
		case <-ctx.Done():
		case <-ticker.C:
		}
	}
}

type delivery struct {
	id                   string
	to                   Recipient
	alert, project, rule int64
	ruleName             string
	attempt              int
}

// deliverNext takes deliveries for this replica. If the process dies during an
// attempt, nobody knows its result, so another attempt follows with the same ID.
func (s *Service) deliverNext(ctx context.Context, kind string, limit int) (int, error) {
	rows, err := s.db.Query(ctx, `
		update alert_deliveries d set attempts = d.attempts + 1, next_attempt_at = now() + interval '1 minute'
		from alerts a, alert_rules r, alert_recipients t
		where a.id = d.alert_id and r.id = a.rule_id and t.id = d.recipient_id and d.id in (
			select w.id from alert_deliveries w join alert_recipients k on k.id = w.recipient_id
			join alert_rules rule on rule.id = k.rule_id join active_projects p on p.id = rule.project_id
			where w.next_attempt_at <= now() and k.kind = $1 order by w.next_attempt_at limit $2 for update of w skip locked
		)
		returning d.id::text, t.kind, t.address, t.tags, d.alert_id, r.project_id, r.id, r.name, d.attempts`, kind, limit)
	if err != nil {
		return 0, err
	}
	all, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (d delivery, err error) {
		return d, row.Scan(&d.id, &d.to.Kind, &d.to.Address, &d.to.Tags, &d.alert, &d.project, &d.rule, &d.ruleName, &d.attempt)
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
		about, err := s.report(ctx, d.project, d.to.Tags,
			"join alert_issues a on a.issue_id = i.id and a.alert_id = $1 order by i.id", d.alert)
		if err != nil {
			return err // The next attempt starts when the time of this one ends.
		}
		about.Rule, about.RuleLink = d.ruleName, fmt.Sprintf("%s/alerts/%d", s.publicURL, d.rule)
		again, problem = s.send(ctx, d.to, d.id, about)
	}
	if problem == nil {
		_, err := s.db.Exec(ctx, "update alert_deliveries set delivered_at = now(), next_attempt_at = null, problem = '' where id = $1", d.id)
		return err
	}
	slog.Warn("an alert was not delivered", "delivery", d.id, "attempt", d.attempt,
		"problem", strings.ReplaceAll(problem.Error(), d.to.Address, "(address)"))
	var wait *time.Duration
	if again && d.attempt < attempts {
		wait = &waits[d.attempt-1]
	}
	_, err := s.db.Exec(ctx, "update alert_deliveries set next_attempt_at = now() + $2::interval, problem = $3 where id = $1", d.id, wait, sentence(problem))
	return err
}

// send gives the report to a recipient. It reports whether another attempt can
// succeed.
func (s *Service) send(ctx context.Context, to Recipient, id string, about report) (again bool, err error) {
	if to.Kind == "email" {
		if s.email == nil {
			return false, errNoEmail
		}
		message, err := about.email()
		if err != nil {
			return false, err
		}
		message.ID, message.To = id, to.Address
		if u, err := url.Parse(s.publicURL); err == nil {
			message.List = about.Slug + "." + u.Hostname()
		}
		return s.email.Send(ctx, message)
	}
	message, err := about.webhook()
	if err != nil {
		return false, err
	}
	return s.post(ctx, to.Address, id, message)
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

// sentence is the text that a developer sees.
func sentence(err error) string {
	text := strings.ToValidUTF8(strings.ReplaceAll(err.Error(), "\x00", ""), "")
	return strings.ToUpper(text[:1]) + text[1:]
}
