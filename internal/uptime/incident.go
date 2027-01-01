package uptime

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/alerts"
	"github.com/jerolan/failsafe/internal/events"
)

// Only the winning claim can reach this point, while holding the monitor lock.
func (s *Service) transition(ctx context.Context, tx pgx.Tx, job run, reason string) error {
	var project, incident *int64
	var environment string
	err := tx.QueryRow(ctx, `select m.project_id,m.incident,coalesce(e.name,'') from monitors m
		left join project_environments e on e.id=m.environment_id where m.id=$1`, job.ID).Scan(&project, &incident, &environment)
	if err != nil || project == nil {
		return err
	}
	change := alerts.Transition{Monitor: job.ID, Reason: reason, Environment: environment, Recovered: reason == ""}
	if change.Recovered {
		change.Title = job.Config.Name + " is back up"
		// The issue can expire before a long outage ends.
		if incident != nil {
			change.Issue = *incident
			if err := events.ResolveDowntime(ctx, tx, *incident); err != nil {
				return err
			}
			incident = nil
		}
	} else {
		change.Title = job.Config.Name + " is down"
		change.Issue, err = s.Events.Downtime(ctx, tx, *project, change.Title, reason, environment, job.Started)
		if err != nil {
			return err
		}
		incident = &change.Issue
	}
	if _, err := tx.Exec(ctx, `update monitors set incident=$2 where id=$1`, job.ID, incident); err != nil {
		return err
	}
	return change.Queue(ctx, tx, *project)
}

// An edit resets confirmation. Retire the old incident without claiming a
// recovery for a target that may no longer be monitored.
func retire(ctx context.Context, tx pgx.Tx, id int64) error {
	var incident *int64
	if err := tx.QueryRow(ctx, `select incident from monitors where id=$1`, id).Scan(&incident); err != nil || incident == nil {
		return err
	}
	return events.ResolveDowntime(ctx, tx, *incident)
}
