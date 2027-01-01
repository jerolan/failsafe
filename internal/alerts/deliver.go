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
)

// maxOpen is how many messages of each kind one replica sends at the same
// time. Email servers permit few connections.
var maxOpen = map[string]int{"webhook": 20, "email": 4}

var errUnsubscribed = errors.New("member no longer subscribed")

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
	transition           *Transition
	id                   string
	to                   Recipient
	alert, project, rule int64
	ruleName             string
	member               int64
	attempt              int
}

// deliverNext takes deliveries for this replica. If the process dies during an
// attempt, nobody knows its result, so another attempt follows with the same ID.
func (s *Service) deliverNext(ctx context.Context, kind string, limit int) (int, error) {
	// Keep the same concurrency limit across all queues of a transport.
	all, err := s.claim(ctx, kind, limit)
	if err != nil {
		return 0, err
	}
	if kind == "email" && len(all) < limit {
		members, err := s.claim(ctx, "members", limit-len(all))
		if err != nil {
			slog.Error("cannot claim team email", "error", err)
		}
		all = append(all, members...)
	}
	if len(all) < limit {
		pending, err := s.claim(ctx, "uptime-"+kind, limit-len(all))
		if err != nil {
			slog.Error("cannot claim uptime notifications", "error", err)
		}
		all = append(all, pending...)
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

func (s *Service) claim(ctx context.Context, kind string, limit int) ([]delivery, error) {
	queue := `select w.id from alert_deliveries w join alert_recipients k on k.id = w.recipient_id
		join alert_rules rule on rule.id = k.rule_id join active_projects p on p.id = rule.project_id
		where w.next_attempt_at <= now() and (k.kind = 'email') = ($1::text = 'email')
		order by w.next_attempt_at limit $2 for update of w skip locked`
	if kind == "members" {
		queue = `update member_alert_queue set due=now()+interval '1 minute' where delivery_id in (
			select q.delivery_id from member_alert_queue q join alert_deliveries w on w.id=q.delivery_id
			join alert_recipients k on k.id=w.recipient_id join alert_rules r on r.id=k.rule_id
			join active_projects p on p.id=r.project_id where k.kind=$1 and q.due<=now()
			order by q.due limit $2 for update of q skip locked
		) returning delivery_id as id`
	}
	if strings.HasPrefix(kind, "uptime-") {
		queue = `update uptime_alert_queue set due=now()+interval '1 minute' where delivery_id in (
			select q.delivery_id from uptime_alert_queue q join alert_deliveries w on w.id=q.delivery_id
			join alert_recipients k on k.id=w.recipient_id join alert_rules r on r.id=k.rule_id
			join active_projects p on p.id=r.project_id where (k.kind in ('email','members'))=($1::text='uptime-email')
			and q.due<=now() order by q.due limit $2 for update of q skip locked
		) returning delivery_id as id`
	}
	rows, err := s.db.Query(ctx, `with claimed as (`+queue+`)
		update alert_deliveries d set attempts = d.attempts + 1,
			next_attempt_at = case when d.member_id is null and a.transition is null then now() + interval '1 minute' end
		from alerts a, alert_rules r, alert_recipients t
		where a.id = d.alert_id and r.id = a.rule_id and t.id = d.recipient_id and d.id in (select id from claimed)
		returning d.id::text, t.kind, t.address, t.tags, t.zulip, d.alert_id, r.project_id, r.id, r.name, d.attempts, coalesce(d.member_id,0), a.transition`, kind, limit)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (d delivery, err error) {
		return d, row.Scan(&d.id, &d.to.Kind, &d.to.Address, &d.to.Tags, &d.to.Zulip, &d.alert, &d.project, &d.rule, &d.ruleName, &d.attempt, &d.member, &d.transition)
	})
}

func (s *Service) deliver(ctx context.Context, d delivery) error {
	var problem error
	again := false
	if d.attempt > attempts {
		problem = errors.New("the server stopped during the last attempt")
	} else {
		about, err := s.describe(ctx, d)
		if err != nil {
			return err // The next attempt starts when the time of this one ends.
		}
		about.Rule, about.RuleLink = d.ruleName, fmt.Sprintf("%s/organizations/%s/alerts/%d", s.publicURL, about.Org, d.rule)
		var check func(context.Context) error
		if d.member != 0 {
			const mailbox = `select m.email from subscribed_members m where m.member_id=$1 and m.project_id=$2
				and not exists (select from alert_recipients f where f.rule_id=$3 and f.kind='email' and lower(f.address)=lower(m.email))`
			err := s.db.QueryRow(ctx, mailbox, d.member, d.project, d.rule).Scan(&d.to.Address)
			if errors.Is(err, pgx.ErrNoRows) {
				return s.cancelDelivery(ctx, d.id)
			}
			if err != nil {
				return err
			}
			check = func(ctx context.Context) error {
				var current string
				err := s.db.QueryRow(ctx, mailbox, d.member, d.project, d.rule).Scan(&current)
				if errors.Is(err, pgx.ErrNoRows) || err == nil && current != d.to.Address {
					return errUnsubscribed
				}
				return err
			}
			d.to.Kind = "email"
			about.Settings = s.publicURL + "/profile"
		}
		again, problem = s.send(ctx, d.to, d.id, about, check)
		if errors.Is(problem, errUnsubscribed) {
			return s.cancelDelivery(ctx, d.id)
		}
	}
	if problem == nil {
		_, err := s.db.Exec(ctx, `with done as (delete from member_alert_queue where delivery_id=$1),
			completed as (delete from uptime_alert_queue where delivery_id=$1)
			update alert_deliveries set delivered_at=now(), next_attempt_at=null, problem='' where id=$1`, d.id)
		return err
	}
	// Chat replies can quote tokens. Keep them out of logs.
	detail := strings.ReplaceAll(problem.Error(), d.to.Address, "(address)")
	if d.to.Kind != "email" && d.to.Kind != "webhook" && strings.HasPrefix(detail, "the receiver ") {
		detail, _, _ = strings.Cut(detail, ": ")
	}
	slog.Warn("an alert was not delivered", "delivery", d.id, "attempt", d.attempt, "kind", d.to.Kind, "problem", detail)
	if d.member != 0 {
		problem = errors.New(detail)
	}
	var wait *time.Duration
	if again && d.attempt < attempts {
		wait = &waits[d.attempt-1]
	}
	_, err := s.db.Exec(ctx, `with failed as (
		delete from member_alert_queue where delivery_id=$1 and $2::interval is null
	), retry as (
		update member_alert_queue set due=now()+$2::interval where delivery_id=$1 and $2::interval is not null
	), abandoned as (
		delete from uptime_alert_queue where delivery_id=$1 and $2::interval is null
	), rescheduled as (
		update uptime_alert_queue set due=now()+$2::interval where delivery_id=$1 and $2::interval is not null
	)
	update alert_deliveries set next_attempt_at=case when member_id is null and not $4 then now()+$2::interval end,
		problem=$3 where id=$1`, d.id, wait, sentence(problem), d.transition != nil)
	return err
}

func (s *Service) cancelDelivery(ctx context.Context, id string) error {
	_, err := s.db.Exec(ctx, "delete from alert_deliveries where id=$1", id)
	return err
}

// send gives the report to a recipient. It reports whether another attempt can
// succeed.
func (s *Service) send(ctx context.Context, to Recipient, id string, about report, check func(context.Context) error) (again bool, err error) {
	if to.Kind == "email" {
		if s.email == nil {
			return false, errNoEmail
		}
		message, err := about.email()
		if err != nil {
			return false, err
		}
		message.ID, message.To, message.BeforeData = id, to.Address, check
		if u, err := url.Parse(s.publicURL); err == nil {
			message.List = about.Slug + "." + u.Hostname()
		}
		return s.email.Send(ctx, message)
	}
	return s.post(ctx, to, id, about)
}

// post sends the message. It reports whether another attempt can succeed.
func (s *Service) post(ctx context.Context, to Recipient, id string, about report) (again bool, err error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, to.Address, nil)
	if err != nil {
		return false, errors.New("the URL is not valid")
	}
	message, err := about.body(to, request)
	if err != nil {
		return false, err
	}
	request.Body = io.NopCloser(bytes.NewReader(message))
	request.ContentLength = int64(len(message))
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
	body, readErr := io.ReadAll(io.LimitReader(response.Body, 64<<10))
	switch status := response.StatusCode; {
	case status >= 200 && status < 300:
		if to.Kind != "feishu" && to.Kind != "zulip" && to.Kind != "slack" {
			return false, nil
		}
		if readErr != nil {
			return true, errors.New("cannot read the receiver's answer")
		}
		if accepted(to.Kind, body) {
			return false, nil
		}
		return false, fmt.Errorf("the receiver refused the message%s", answer(to, request, body))
	case status >= 300 && status < 400:
		return false, fmt.Errorf("the receiver answered %d. Failsafe does not follow redirects", status)
	default:
		return status >= 500 || status == http.StatusRequestTimeout || status == http.StatusTooManyRequests, fmt.Errorf("the receiver answered %d%s", status, answer(to, request, body))
	}
}

// sentence is the text that a developer sees.
func sentence(err error) string {
	text := strings.ToValidUTF8(strings.ReplaceAll(err.Error(), "\x00", ""), "")
	return strings.ToUpper(text[:1]) + text[1:]
}

func accepted(kind string, body []byte) bool {
	if kind == "slack" {
		return strings.TrimSpace(string(body)) == "ok"
	}
	var reply struct {
		Code       *int   `json:"code"`
		StatusCode *int   `json:"StatusCode"`
		Result     string `json:"result"`
	}
	if json.Unmarshal(body, &reply) != nil {
		return false
	}
	if kind == "zulip" {
		return reply.Result == "success"
	}
	if reply.Code != nil {
		return *reply.Code == 0
	}
	return reply.StatusCode != nil && *reply.StatusCode == 0
}

// A receiver can quote its request. Redact before shortening the answer.
func answer(to Recipient, request *http.Request, body []byte) string {
	if to.Kind == "webhook" || len(body) >= 64<<10 {
		return ""
	}
	text := strings.TrimSpace(strings.ToValidUTF8(string(body), ""))
	if text == "" {
		return ""
	}
	u := request.URL
	secrets := []string{to.Address, u.RawQuery, u.EscapedPath(), u.User.String()}
	secrets = append(secrets, strings.Split(u.Path, "/")...)
	for _, values := range u.Query() {
		secrets = append(secrets, values...)
	}
	if password, ok := u.User.Password(); ok {
		secrets = append(secrets, password)
	}
	if to.Zulip != nil {
		secrets = append(secrets, to.Zulip.Key, strings.TrimPrefix(request.Header.Get("Authorization"), "Basic "))
	}
	// Replace in one pass so a short token cannot expand the placeholder.
	var replacements []string
	for _, value := range secrets {
		if value != "" {
			for _, token := range []string{value, url.QueryEscape(value), url.PathEscape(value)} {
				replacements = append(replacements, token, "[redacted]")
			}
		}
	}
	text = strings.NewReplacer(replacements...).Replace(text)
	return ": " + cut(strings.Join(strings.Fields(text), " "), 512)
}
