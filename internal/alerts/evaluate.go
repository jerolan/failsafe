package alerts

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/schedule"
)

// Evaluate creates an alert for the issues that meet a rule for the first
// time. It is safe to repeat it, and to run it at several replicas.
func (s *Service) Evaluate(ctx context.Context, db schedule.DB) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		// The next statement then sees what the previous evaluation stored.
		if _, err := tx.Exec(ctx, "select from alert_progress for update"); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, evaluate)
		return err
	})
}

// evaluate looks at issues with an event after the last evaluation. An event
// gets its time before its transaction ends, so the statement looks back one
// minute more.
//
// The time of a rule ends at the last event of the issue. Thus an alert is not
// lost if the server was stopped after the event.
const evaluate = `
	with met as (
		select r.id as rule_id, i.id as issue_id
		from alert_rules r
		join active_projects p on p.id = r.project_id
		join issues i on i.project_id = r.project_id and i.last_seen > (select evaluated_at from alert_progress) - interval '1 minute'
		where not i.downtime and i.event_count > 0 and not exists (select from alert_issues a where a.issue_id = i.id and a.rule_id = r.id)
			and r.quantity = (
				select count(*) from (
					select from events e
					where e.issue_id = i.id and e.received_at > i.last_seen - r.minutes * interval '1 minute'
						and e.day >= ((i.last_seen - r.minutes * interval '1 minute') at time zone 'utc')::date
						and (r.environments = '{}' or e.environment = any(r.environments))
					limit r.quantity
				) enough
			)
	), new_alerts as (
		insert into alerts (rule_id) select distinct rule_id from met returning id, rule_id
	), their_issues as (
		insert into alert_issues (rule_id, issue_id, alert_id) select rule_id, met.issue_id, a.id from met join new_alerts a using (rule_id)
	), deliveries as (
		insert into alert_deliveries (alert_id, recipient_id) select a.id, r.id from new_alerts a join alert_recipients r using (rule_id)
	)
	update alert_progress set evaluated_at = now()`

// DeleteExpired removes old alerts after all their issues are gone.
func (s *Service) DeleteExpired(ctx context.Context, db schedule.DB, days int) error {
	_, err := db.Exec(ctx, `
		delete from alerts a where created_at < now() - make_interval(days => $1)
		and not exists (select from alert_issues n where n.alert_id = a.id)`, days)
	return err
}
