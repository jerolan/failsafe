package uptime

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/alerts"
	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/schedule"
)

// CatchUp handles transitions committed by pre-upgrade schedulers. Lock the
// monitor before reading its queue, just as a worker finishing a check does.
func (s *Service) CatchUp(ctx context.Context, db schedule.DB) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `select id from monitors where id in (select monitor_id from monitor_transitions)
			order by id limit 32 for update skip locked`)
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			return err
		}
		for _, id := range ids {
			if err := s.transitions(ctx, tx, id); err != nil {
				return err
			}
		}
		return nil
	})
}

// Process both sides of a short outage even when the current version was
// offline throughout. Rollback leaves every pending transition available.
func (s *Service) transitions(ctx context.Context, tx pgx.Tx, id int64) error {
	rows, err := tx.Query(ctx, `with pending as (
		delete from monitor_transitions where monitor_id=$1 returning *
	) select p.started_at,p.recovered,coalesce(c.reason,'Check failed') from pending p
	left join monitor_checks c using(monitor_id,started_at) order by p.started_at`, id)
	if err != nil {
		return err
	}
	type edge struct {
		Started   time.Time
		Recovered bool
		Reason    string
	}
	edges, err := pgx.CollectRows(rows, pgx.RowToStructByPos[edge])
	if err != nil || len(edges) == 0 {
		return err
	}
	var project int64
	var incident *int64
	var name, environment string
	err = tx.QueryRow(ctx, `select m.project_id,m.incident,m.config->>'name',coalesce(e.name,'') from monitors m
		left join project_environments e on e.id=m.environment_id where m.id=$1`, id).Scan(&project, &incident, &name, &environment)
	if err != nil {
		return err
	}
	for _, e := range edges {
		change := alerts.Transition{Monitor: id, Environment: environment, Recovered: e.Recovered}
		if e.Recovered {
			change.Title = name + " is back up"
			// The issue can expire before a long outage ends.
			if incident != nil {
				change.Issue = *incident
				if err := events.ResolveDowntime(ctx, tx, *incident); err != nil {
					return err
				}
				incident = nil
			}
		} else {
			change.Title, change.Reason = name+" is down", e.Reason
			change.Issue, err = s.Events.Downtime(ctx, tx, project, change.Title, e.Reason, environment, e.Started)
			if err != nil {
				return err
			}
			incident = &change.Issue
		}
		if err := change.Queue(ctx, tx, project); err != nil {
			return err
		}
	}
	_, err = tx.Exec(ctx, `update monitors set incident=$2 where id=$1`, id, incident)
	return err
}
