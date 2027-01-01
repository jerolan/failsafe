// Package alerts tells people about issues that meet a rule.
package alerts

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/email"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/outbound"
)

const (
	maxNumber       = 32767
	maxEnvironments = 100
	maxRecipients   = 20
	maxTags         = 20
	maxAlerts       = 50
)

// Service manages alert rules, and creates and delivers alerts.
type Service struct {
	db           *pgxpool.Pool
	publicURL    string
	allowPrivate bool
	client       *http.Client
	email        *email.Server
}

// New returns the alert service. Alerts contain links to the public URL. The
// email server is nil if the operator did not configure one.
func New(db *pgxpool.Pool, publicURL string, allowPrivate bool, server *email.Server) *Service {
	return &Service{db: db, publicURL: publicURL, allowPrivate: allowPrivate, client: outbound.Client(allowPrivate), email: server}
}

// Rule tells when an issue creates an alert, and who receives it.
type Rule struct {
	ID           int64       `json:"id"`
	Name         string      `json:"name"`
	Project      Project     `json:"project"`
	Uptime       bool        `json:"uptime"`
	Quantity     int         `json:"quantity"`
	Minutes      int         `json:"minutes"`
	Environments []string    `json:"environments"`
	Recipients   []Recipient `json:"recipients"`
	LastAlertAt  *time.Time  `json:"last_alert_at"`
	// Failed is true if a recipient did not get the last alert.
	Failed bool `json:"failed"`
}

// Project is the project of a rule.
type Project struct {
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// Recipient is an address that gets the alerts: the URL of a webhook, or an
// email address.
type Recipient struct {
	Kind    string   `json:"kind"`
	Zulip   *zulip   `json:"zulip,omitempty"`
	Address string   `json:"address"`
	Tags    []string `json:"tags"`
}

// Alert is one time when issues met a rule.
type Alert struct {
	ID         int64      `json:"id"`
	CreatedAt  time.Time  `json:"created_at"`
	IssueCount int        `json:"issue_count"`
	Issues     []Issue    `json:"issues"`
	Deliveries []Delivery `json:"deliveries"`
}

// Issue is an issue of an alert.
type Issue struct {
	Monitor int64  `json:"monitor,omitempty"`
	ID      int64  `json:"id"`
	Title   string `json:"title"`
}

// Delivery is the result for one recipient. It is final if there is no next
// attempt.
type Delivery struct {
	ID            string     `json:"id"`
	Kind          string     `json:"kind"`
	Address       string     `json:"address"`
	Attempts      int        `json:"attempts"`
	NextAttemptAt *time.Time `json:"next_attempt_at"`
	DeliveredAt   *time.Time `json:"delivered_at"`
	Problem       string     `json:"problem"`
}

// Register adds the routes of the private API.
func (s *Service) Register(mux httpapi.Registrar) {
	mux.Handle("GET /internal/alert-rules", httpapi.Handler(s.list))
	mux.Handle("POST /internal/alert-rules", identity.Scoped(identity.WriteAlerts, s.create))
	mux.Handle("GET /internal/alert-rules/{rule}", httpapi.Handler(s.get))
	mux.Handle("PUT /internal/alert-rules/{rule}", identity.Scoped(identity.WriteAlerts, s.update))
	mux.Handle("DELETE /internal/alert-rules/{rule}", identity.Scoped(identity.WriteAlerts, s.delete))
	mux.Handle("GET /internal/alert-rules/{rule}/alerts", httpapi.Handler(s.alerts))
	mux.Handle("GET /internal/alert-settings", httpapi.Handler(s.settings))
	mux.Handle("POST /internal/alert-tests", identity.Scoped(identity.WriteAlerts, s.test))
}

// settings tells the UI which kinds of recipients can work.
func (s *Service) settings(w http.ResponseWriter, _ *http.Request) error {
	return httpapi.Write(w, http.StatusOK, map[string]bool{"email": s.email != nil})
}

func selectRules(ctx context.Context) string {
	return `
	select r.id, r.name, jsonb_build_object('name', p.name, 'slug', p.slug), r.uptime, r.quantity, r.minutes, r.environments,
		(select coalesce(jsonb_agg(jsonb_build_object('kind', t.kind, 'address', t.address, 'tags', t.tags, 'zulip', t.zulip) order by t.id), '[]') from alert_recipients t where t.rule_id = r.id),
		last.created_at,
		exists (select from alert_delivery_history d where d.alert_id = last.id and d.member_due is null and d.next_attempt_at is null and d.delivered_at is null)
	from alert_rules r
	join ` + identity.Projects(ctx) + ` p on p.id = r.project_id
	left join lateral (select a.id, a.created_at from alerts a where a.rule_id = r.id order by a.id desc limit 1) last on true
	where p.organization_id = $1`
}

func (s *Service) rules(ctx context.Context, more string, arguments ...any) ([]Rule, error) {
	rows, err := s.db.Query(ctx, selectRules(ctx)+more, append([]any{identity.From(ctx).Organization.ID}, arguments...)...)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Rule])
}

func (s *Service) list(w http.ResponseWriter, r *http.Request) error {
	rules, err := s.rules(r.Context(), " order by lower(p.name), p.id, r.id")
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, rules)
}

func (s *Service) find(r *http.Request) (Rule, error) {
	id, err := strconv.ParseInt(r.PathValue("rule"), 10, 64)
	if err != nil {
		return Rule{}, httpapi.ErrNotFound
	}
	rules, err := s.rules(r.Context(), " and r.id = $2", id)
	if err != nil {
		return Rule{}, err
	}
	if len(rules) == 0 {
		return Rule{}, httpapi.ErrNotFound
	}
	return rules[0], nil
}

func (s *Service) get(w http.ResponseWriter, r *http.Request) error {
	rule, err := s.find(r)
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, rule)
}

type input struct {
	Project      string      `json:"project"`
	Name         string      `json:"name"`
	Uptime       bool        `json:"uptime"`
	Quantity     int         `json:"quantity"`
	Minutes      int         `json:"minutes"`
	Environments []string    `json:"environments"`
	Recipients   []Recipient `json:"recipients"`
}

func (s *Service) read(w http.ResponseWriter, r *http.Request) (input, error) {
	var in input
	if err := httpapi.Read(w, r, &in); err != nil {
		return in, err
	}
	in.Name = strings.TrimSpace(in.Name)
	if in.Name == "" || utf8.RuneCountInString(in.Name) > 255 || !httpapi.IsText(in.Name) {
		return in, httpapi.Invalid("name", "Enter a name of up to 255 characters")
	}
	if in.Quantity < 1 || in.Quantity > maxNumber {
		return in, httpapi.Invalid("quantity", "Enter a number from 1 to 32767")
	}
	if in.Minutes < 1 || in.Minutes > maxNumber {
		return in, httpapi.Invalid("minutes", "Enter a number from 1 to 32767")
	}
	in.Environments = names(in.Environments)
	if len(in.Environments) > maxEnvironments || !allText(in.Environments) {
		return in, httpapi.Invalid("environments", "Enter up to 100 environments")
	}
	if len(in.Recipients) == 0 || len(in.Recipients) > maxRecipients {
		return in, httpapi.Invalid("recipients", "Add from 1 to 20 recipients")
	}
	for i := range in.Recipients {
		if err := s.check(r.Context(), &in.Recipients[i]); err != nil {
			return in, err
		}
		if slices.ContainsFunc(in.Recipients[:i], func(other Recipient) bool {
			return strings.EqualFold(other.Address, in.Recipients[i].Address) && other.Kind == in.Recipients[i].Kind
		}) {
			if in.Recipients[i].Kind == "zulip" {
				return in, httpapi.Invalid("recipients", "Use only one channel per Zulip server in a rule. Create another rule for a second channel.")
			}
			return in, httpapi.Invalid("recipients", "The same recipient is there two times")
		}
	}
	return in, nil
}

// check reports a recipient that cannot work.
func (s *Service) check(ctx context.Context, recipient *Recipient) error {
	recipient.Tags = names(recipient.Tags)
	if len(recipient.Tags) > maxTags || !allText(recipient.Tags) {
		return httpapi.Invalid("recipients", "Enter up to 20 tags")
	}
	recipient.Address = strings.TrimSpace(recipient.Address)
	if recipient.Kind != "zulip" {
		recipient.Zulip = nil
	}
	switch recipient.Kind {
	case "members":
		recipient.Address = ""
		return nil
	case "email":
		if s.email == nil {
			return httpapi.Invalid("recipients", sentence(errNoEmail))
		}
		if _, ok := email.ValidAddress(recipient.Address); !ok {
			return httpapi.Invalid("recipients", "Enter one email address, for example name@example.com")
		}
		return nil
	case "zulip":
		z := recipient.Zulip
		if z == nil || strings.Contains(z.Email, ":") || !allText([]string{z.Email, z.Key, z.Channel}) || z.Email == "" || z.Key == "" || strings.TrimSpace(z.Channel) == "" {
			return httpapi.Invalid("recipients", "Enter a Zulip bot email, API key and channel")
		}
	case "webhook", "slack", "discord", "googlechat", "teams", "ntfy", "feishu":
	default:
		return httpapi.Invalid("recipients", "Choose a kind of recipient from the list")
	}
	address, err := url.Parse(recipient.Address)
	if err != nil || address.Scheme != "http" && address.Scheme != "https" || address.Hostname() == "" || len(recipient.Address) > 2000 || !httpapi.IsText(recipient.Address) {
		return httpapi.Invalid("recipients", "Enter a complete URL, for example https://example.com/webhook")
	}
	if recipient.Kind == "zulip" && (address.User != nil || address.RawQuery != "" || address.Fragment != "") {
		return httpapi.Invalid("recipients", "Enter the Zulip server URL without credentials, query or fragment")
	}
	if !s.allowPrivate && isInternal(ctx, address.Hostname()) {
		return httpapi.Invalid("recipients", sentence(errInternal))
	}
	return nil
}

// names removes spaces, empty names, and duplicates.
func names(all []string) []string {
	clean := []string{}
	for _, name := range all {
		if name = strings.TrimSpace(name); name != "" && !slices.Contains(clean, name) {
			clean = append(clean, name)
		}
	}
	return clean
}

func allText(all []string) bool {
	return !slices.ContainsFunc(all, func(name string) bool { return !httpapi.IsText(name) || utf8.RuneCountInString(name) > 255 })
}

func (s *Service) create(w http.ResponseWriter, r *http.Request) error {
	in, err := s.read(w, r)
	if err != nil {
		return err
	}
	var id int64
	err = pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
		err := tx.QueryRow(r.Context(), `
			insert into alert_rules (project_id, name, quantity, minutes, environments, uptime)
			select id, $3, $4, $5, $6, $7 from `+identity.Projects(r.Context())+` where organization_id = $1 and slug = $2 returning id`,
			identity.From(r.Context()).Organization.ID, in.Project, in.Name, in.Quantity, in.Minutes, in.Environments, in.Uptime).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Invalid("project", "Choose a project from the list")
		}
		if err != nil {
			return err
		}
		return saveRecipients(r.Context(), tx, id, in.Recipients)
	})
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusCreated, map[string]int64{"id": id})
}

// update keeps the project of the rule, and the results for the recipients
// that stay. An issue that already has an alert does not get another one.
func (s *Service) update(w http.ResponseWriter, r *http.Request) error {
	rule, err := s.find(r)
	if err != nil {
		return err
	}
	in, err := s.read(w, r)
	if err != nil {
		return err
	}
	err = pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
		changed, err := tx.Exec(r.Context(), "update alert_rules set name = $2, quantity = $3, minutes = $4, environments = $5, uptime = $6 where id = $1",
			rule.ID, in.Name, in.Quantity, in.Minutes, in.Environments, in.Uptime)
		if err != nil {
			return err
		}
		if changed.RowsAffected() == 0 {
			return httpapi.ErrNotFound
		}
		return saveRecipients(r.Context(), tx, rule.ID, in.Recipients)
	})
	if err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func saveRecipients(ctx context.Context, tx pgx.Tx, rule int64, recipients []Recipient) error {
	ids := []int64{}
	for _, one := range recipients {
		var id int64
		if err := tx.QueryRow(ctx, `
			insert into alert_recipients (rule_id, kind, address, tags, zulip) values ($1, $2, $3, $4, $5)
			on conflict (rule_id, kind, address) do update set tags = excluded.tags, zulip = excluded.zulip
			returning id`, rule, one.Kind, one.Address, one.Tags, one.Zulip).Scan(&id); err != nil {
			return err
		}
		ids = append(ids, id)
	}
	_, err := tx.Exec(ctx, "delete from alert_recipients where rule_id = $1 and id <> all($2)", rule, ids)
	return err
}

func (s *Service) delete(w http.ResponseWriter, r *http.Request) error {
	rule, err := s.find(r)
	if err != nil {
		return err
	}
	if _, err := s.db.Exec(r.Context(), "delete from alert_rules where id = $1", rule.ID); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// alerts returns the newest alerts of a rule and what happened to them.
func (s *Service) alerts(w http.ResponseWriter, r *http.Request) error {
	rule, err := s.find(r)
	if err != nil {
		return err
	}
	rows, err := s.db.Query(r.Context(), `
		select a.id, a.created_at, case when a.transition is not null then 1 else (select count(*) from alert_issues n where n.alert_id = a.id) end,
			case when a.transition is not null then jsonb_build_array(a.transition) else
			(select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'title', i.title) order by i.id), '[]')
			from (select i.id, i.title from alert_issues n join issues i on i.id = n.issue_id where n.alert_id = a.id order by i.id limit 5) i) end,
			(select coalesce(jsonb_agg(jsonb_build_object('id', d.id, 'kind', t.kind, 'address', case when d.member_id is null then t.address else 'Member ' || d.member_id end, 'attempts', d.attempts,
				'next_attempt_at', coalesce(d.member_due,d.next_attempt_at), 'delivered_at', d.delivered_at, 'problem', d.problem) order by t.id), '[]')
			from alert_delivery_history d join alert_recipients t on t.id = d.recipient_id where d.alert_id = a.id)
		from alerts a where a.rule_id = $1 order by a.id desc limit $2`, rule.ID, maxAlerts)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Alert])
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, all)
}

// test sends the newest issue of the project to an address, before the member
// saves a rule. It tries only once, and returns the problem.
func (s *Service) test(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Project string
		Recipient
	}
	if err := httpapi.Read(w, r, &in); err != nil {
		return err
	}
	if err := s.check(r.Context(), &in.Recipient); err != nil {
		return err
	}
	if in.Kind == "members" {
		return httpapi.Invalid("recipients", "Test a single email address")
	}
	var project int64
	var id string
	err := s.db.QueryRow(r.Context(), `select id, gen_random_uuid()::text from `+identity.Projects(r.Context())+` where organization_id = $1 and slug = $2`,
		identity.From(r.Context()).Organization.ID, in.Project).Scan(&project, &id)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.Invalid("project", "Choose a project from the list")
	}
	if err != nil {
		return err
	}
	about, err := s.report(r.Context(), project, in.Tags, "where i.id = (select id from issues where project_id = $1 and event_count > 0 order by last_seen desc limit 1)", project)
	if err != nil {
		return err
	}
	if _, problem := s.send(r.Context(), in.Recipient, id, about, nil); problem != nil {
		return httpapi.Invalid("recipients", sentence(problem))
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
