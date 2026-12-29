package events

import (
	"context"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/schedule"
)

// IndexTraceLinks runs under the scheduler's session lock. Concurrent index
// creation cannot run inside a transaction. A crash can leave either an
// invalid index to discard or a complete one ready for the short swap.
func IndexTraceLinks(ctx context.Context, db schedule.DB) error {
	rows, err := db.Query(ctx, `select a.attname='day', replacement.indisvalid
		from pg_index i join pg_attribute a on a.attrelid=i.indrelid and a.attnum=i.indkey[0]
		left join pg_index replacement on replacement.indrelid=i.indrelid
			and replacement.indexrelid=to_regclass('trace_links_by_day')
		where i.indrelid='trace_links'::regclass and i.indisprimary`)
	if err != nil {
		return err
	}
	type indexState struct {
		Current bool
		Valid   *bool
	}
	state, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByPos[indexState])
	if err != nil || state.Current {
		return err
	}
	if state.Valid != nil && !*state.Valid {
		if _, err := db.Exec(ctx, `drop index concurrently trace_links_by_day`); err != nil {
			return err
		}
	}
	if state.Valid == nil || !*state.Valid {
		if _, err := db.Exec(ctx, `create unique index concurrently trace_links_by_day
			on trace_links(day,trace_id,is_error,project_id,event_id)`); err != nil {
			return err
		}
	}
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `set local lock_timeout='200ms'`); err != nil {
			return err
		}
		// Keep the same uniqueness and constraint name for older receivers.
		_, err := tx.Exec(ctx, `alter table trace_links drop constraint trace_links_pkey,
			add constraint trace_links_pkey primary key using index trace_links_by_day`)
		return err
	})
}
