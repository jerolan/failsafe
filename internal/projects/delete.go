package projects

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/schedule"
)

// DeletePending yields the scheduler connection between runs. A busy project
// gets short transactions, not one long lock on the partitioned events table.
func DeletePending(ctx context.Context, db schedule.DB) error {
	end := time.Now().Add(500 * time.Millisecond)
	for ctx.Err() == nil && time.Now().Before(end) {
		err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, "set local lock_timeout = '200ms'"); err != nil {
				return err
			}
			return deleteBatch(ctx, tx)
		})
		if errors.Is(err, pgx.ErrNoRows) || schedule.GaveWay(err) {
			return nil
		}
		if err != nil {
			return err
		}
	}
	return ctx.Err()
}

// One day gives ctid a single partition. Seek past the previous batch in its
// primary key, even when vacuum has not yet removed the dead tuples.
const deleteEvents = `
	with batch as materialized (
		select ctid, event_id from events where project_id = $1 and day = $2
		and event_id >= coalesce($3::uuid, '00000000-0000-0000-0000-000000000000')
		order by event_id limit 1024
	), removed as (
		delete from events where day = $2 and project_id = $1 and ctid = any(array(select ctid from batch))
	)
	select event_id from batch order by event_id desc limit 1`

func deleteBatch(ctx context.Context, tx pgx.Tx) error {
	var id int64
	var day *time.Time
	var after *[16]byte
	var done bool
	err := tx.QueryRow(ctx, `select id, nullif(cleanup_day, 'infinity'), cleanup_after, coalesce(cleanup_day = 'infinity', false)
		from projects where deleting_at is not null order by deleting_at limit 1 for update skip locked`).Scan(&id, &day, &after, &done)
	if err != nil {
		return err
	}
	if !done {
		if day != nil {
			var last [16]byte
			err = tx.QueryRow(ctx, deleteEvents, id, day, after).Scan(&last)
			if err == nil {
				_, err = tx.Exec(ctx, `update projects set cleanup_after = $2 where id = $1`, id, last)
				return err
			}
			if !errors.Is(err, pgx.ErrNoRows) {
				return err
			}
		}
		_, err = tx.Exec(ctx, `update projects set cleanup_after = null, cleanup_day = coalesce((
			select day from events where project_id = $1 and day > coalesce($2::date, '-infinity') order by day limit 1
		), 'infinity') where id = $1`, id, day)
		return err
	}
	for _, query := range []string{
		// quota_usage keeps this month's spending via ON DELETE SET NULL.
		`delete from finding_queue where ctid in (select ctid from finding_queue where project_id=$1 limit 512)`,
		`delete from query_findings where (tableoid,ctid) in (select tableoid,ctid from query_findings where project_id=$1 limit 512)`,
		`delete from finding_days where ctid in (select ctid from finding_days where project_id=$1 limit 512)`,
		`delete from logs where (day,id) in (select day,id from logs where project_id=$1 limit 1024) and project_id=$1`,
		`delete from spans where (project_id,trace_id,span_id,day) in
			(select project_id,trace_id,span_id,day from spans where project_id=$1 limit 1024)`,
		`delete from trace_links where ctid in (select ctid from trace_links where project_id=$1 limit 1024)`,
		`delete from span_days where (project_id,trace_id,day) in
			(select project_id,trace_id,day from span_days where project_id=$1 limit 1024)`,
		`delete from transactions where (project_id,event_id,day) in
			(select project_id,event_id,day from transactions where project_id=$1 limit 1024)`,
		`delete from transaction_receipts where project_id=$1 and event_id in
			(select event_id from transaction_receipts where project_id=$1 limit 1024)`,
		`delete from query_days where ctid in (select ctid from query_days where project_id=$1 limit 512)`,
		`delete from query_roots where ctid in (select ctid from query_roots where project_id=$1 limit 512)`,
		`delete from transaction_chunks where ctid in (select ctid from transaction_chunks where project_id=$1 limit 512)`,
		`delete from transaction_days where ctid in (select ctid from transaction_days where project_id=$1 limit 64)`,
		`delete from transaction_groups where id in (select id from transaction_groups where project_id=$1 limit 512)`,
		`delete from feedback where id in (select id from feedback where project_id=$1 limit 512)`,
		`delete from project_subscriptions where project_id=$1 and user_id in (select user_id from project_subscriptions where project_id=$1 limit 256)`,
		`delete from alert_deliveries where id in (select d.id from alert_deliveries d join alerts a on a.id = d.alert_id
			join alert_rules r on r.id = a.rule_id where r.project_id = $1 limit 256)`,
		`delete from alert_issues where (issue_id, rule_id) in (select a.issue_id, a.rule_id from alert_issues a
			join alert_rules r on r.id = a.rule_id where r.project_id = $1 limit 256)`,
		`delete from alerts where id in (select a.id from alerts a join alert_rules r on r.id = a.rule_id where r.project_id = $1 limit 128)`,
		`delete from alert_rules where id in (select id from alert_rules where project_id = $1 limit 32)`,
		`delete from issue_comments where id in (select c.id from issue_comments c
			join issues i on i.id = c.issue_id where i.project_id = $1 limit 256)`,
		`delete from project_environments where id in (select id from project_environments where project_id = $1 limit 256)`,
		`delete from issue_tags where (issue_id, key, value) in (select t.issue_id, t.key, t.value from issue_tags t
			join issues i on i.id = t.issue_id where i.project_id = $1 limit 256)`,
		// Both issue_moves endpoints and issue_hashes cascade from issues.
		`delete from issues where id in (select id from issues where project_id = $1 limit 64)`,
	} {
		tag, err := tx.Exec(ctx, query, id)
		if err != nil || tag.RowsAffected() > 0 {
			return err
		}
	}
	if removed, err := removeSources(ctx, tx, "project_sources", "project_id", id); err != nil || removed {
		return err
	}
	// Serialize with builds that add another project to the same release.
	var release int64
	err = tx.QueryRow(ctx, `select r.id from releases r join release_projects rp on rp.release_id = r.id
		where rp.project_id = $1 limit 1 for update of r`, id).Scan(&release)
	if errors.Is(err, pgx.ErrNoRows) {
		_, err = tx.Exec(ctx, `delete from projects where id = $1`, id)
		return err
	}
	if err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `delete from release_projects where release_id = $1 and project_id = $2
		and exists (select from release_projects where release_id = $1 and project_id <> $2)`, release, id)
	if err != nil || tag.RowsAffected() > 0 {
		return err
	}
	// Commits are capped per release. Deploys and heads may accumulate
	// across builds, so drain them before the release cascade.
	for _, table := range []string{"deploys", "release_heads", "release_commits"} {
		tag, err := tx.Exec(ctx, `delete from `+table+` where ctid in (select ctid from `+table+` where release_id = $1 limit 256)`, release)
		if err != nil || tag.RowsAffected() > 0 {
			return err
		}
	}
	if removed, err := removeSources(ctx, tx, "source_names", "release_id", release); err != nil || removed {
		return err
	}
	_, err = tx.Exec(ctx, `delete from releases where id = $1`, release)
	return err
}

func removeSources(ctx context.Context, tx pgx.Tx, table, column string, id int64) (bool, error) {
	rows, err := tx.Query(ctx, `delete from `+table+` where ctid in (select ctid from `+table+` where `+column+` = $1 limit 128) returning file_id`, id)
	if err != nil {
		return false, err
	}
	files, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return false, err
	}
	if len(files) > 0 {
		// An upload can be about to use an equal file. The next statement sees
		// its names only if it starts after that upload ends.
		if _, err := tx.Exec(ctx, `select from source_files where id = any($1) order by id for update`, files); err != nil {
			return false, err
		}
		_, err = tx.Exec(ctx, `delete from source_files f where id = any($1) and not exists (select from project_sources where file_id=f.id) and not exists (select from source_names where file_id = f.id)`, files)
	}
	return len(files) > 0, err
}

// DeleteOrganizations hands off to the existing resumable project worker.
// A deadline in the past is irreversible. Never cascade a project inserted
// between the last batch and finalization.
func DeleteOrganizations(ctx context.Context, db schedule.DB) error {
	err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "set local lock_timeout = '200ms'"); err != nil {
			return err
		}
		var id int64
		err := tx.QueryRow(ctx, `select id from organizations o where delete_after<=now()
			and not exists(select from projects where organization_id=o.id and deleting_at is not null)
			order by delete_after limit 1 for update skip locked`).Scan(&id)
		if err != nil {
			return err
		}
		// Seal the deadline even if the clock later moves backwards.
		if _, err := tx.Exec(ctx, `update organizations set delete_after='-infinity' where id=$1 and delete_after<>'-infinity'`, id); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `update projects set deleting_at=now() where organization_id=$1 and deleting_at is null`, id)
		if err != nil || tag.RowsAffected() != 0 {
			return err
		}
		for _, table := range []string{"organization_identities", "upload_chunks", "source_files"} {
			tag, err := tx.Exec(ctx, `delete from `+table+` where ctid in (select ctid from `+table+` where organization_id=$1 limit 128)`, id)
			if err != nil || tag.RowsAffected() != 0 {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `delete from rate_limits where key='invite:org:'||$1::bigint
			or key like 'invite:address:'||$1::bigint||':%'`, id); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `delete from organizations where id=$1 and not exists(select from projects where organization_id=$1)`, id)
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) || schedule.GaveWay(err) {
		return nil
	}
	return err
}
