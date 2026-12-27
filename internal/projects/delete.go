package projects

import (
	"context"
	"errors"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/schedule"
)

// DeleteBatch runs under the scheduler's replica lock. The remaining rows are
// the checkpoint. Drain large children first to bound the final cascades.
func DeleteBatch(ctx context.Context, db schedule.DB) error {
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		var id int64
		err := tx.QueryRow(ctx, `select id from projects where deleting_at is not null order by deleting_at limit 1 for update skip locked`).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		for _, query := range []string{
			`delete from events where project_id = $1 and (day, event_id) in
				(select day, event_id from events where project_id = $1 limit 128)`,
			`delete from alert_deliveries where id in (select d.id from alert_deliveries d join alerts a on a.id = d.alert_id
				join alert_rules r on r.id = a.rule_id where r.project_id = $1 limit 256)`,
			`delete from alert_issues where (issue_id, rule_id) in (select a.issue_id, a.rule_id from alert_issues a
				join alert_rules r on r.id = a.rule_id where r.project_id = $1 limit 256)`,
			`delete from alerts where id in (select a.id from alerts a join alert_rules r on r.id = a.rule_id where r.project_id = $1 limit 128)`,
			`delete from alert_rules where id in (select id from alert_rules where project_id = $1 limit 32)`,
			`delete from issue_tags where (issue_id, key, value) in (select t.issue_id, t.key, t.value from issue_tags t
				join issues i on i.id = t.issue_id where i.project_id = $1 limit 256)`,
			`delete from issues where id in (select id from issues where project_id = $1 limit 64)`,
		} {
			tag, err := tx.Exec(ctx, query, id)
			if err != nil || tag.RowsAffected() > 0 {
				return err
			}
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
		rows, err := tx.Query(ctx, `delete from source_names where ctid in (select ctid from source_names where release_id = $1 limit 128) returning file_id`, release)
		if err != nil {
			return err
		}
		files, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			return err
		}
		if len(files) > 0 {
			_, err = tx.Exec(ctx, `delete from source_files f where id = any($1) and not exists (select from source_names where file_id = f.id)`, files)
		} else {
			_, err = tx.Exec(ctx, `delete from releases where id = $1`, release)
		}
		return err
	})
}
