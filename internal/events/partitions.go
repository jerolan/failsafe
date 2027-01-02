package events

import (
	"context"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/schedule"
)

const (
	// daysAhead is how long events are safe if the schedule stops working.
	daysAhead = 7
	// PostgreSQL looks for deadlocks after 1 second. A shorter wait means that
	// maintenance always gives way, and never makes another transaction fail.
	lockWait     = "400ms"
	lockAttempts = 20
)

// Partitions makes the partitions of the next days.
func (s *Store) Partitions(ctx context.Context, db schedule.DB) error {
	return createPartitions(ctx, db, daysAhead)
}

func createPartitions(ctx context.Context, db schedule.DB, days int) error {
	for _, table := range []string{"events", "transactions", "spans", "query_findings", "logs", "monitor_checks"} {
		if err := ensureDays(ctx, db, table, days); err != nil {
			return err
		}
	}
	return nil
}

func ensureDays(ctx context.Context, db schedule.DB, table string, days int) error {
	rows, err := db.Query(ctx, `
		select d::date from generate_series((now() at time zone 'utc')::date, (now() at time zone 'utc')::date + $1::int, interval '1 day') d
		where to_regclass($2 || '_' || to_char(d, 'YYYYMMDD')) is null order by d`, days, table)
	if err != nil {
		return err
	}
	missing, err := pgx.CollectRows(rows, pgx.RowTo[time.Time])
	if err != nil {
		return err
	}
	for _, day := range missing {
		// Another replica can create the same partition first.
		if err := partitionLock(ctx, db, table, func(tx pgx.Tx) error {
			_, err := tx.Exec(ctx, "create table if not exists "+table+"_"+day.Format("20060102")+" partition of "+table+" for values from ('"+
				day.Format(time.DateOnly)+"') to ('"+day.AddDate(0, 0, 1).Format(time.DateOnly)+"')")
			return err
		}); err != nil {
			return err
		}
	}
	return nil
}

// Days is a query for the issue and receipt time of the events in the daily
// partitions of a period, or "" if there are none. PostgreSQL can skip the
// other partitions only with a condition on day, but the issue index does not
// contain day, so that condition needs a table read for each event. The lock
// keeps the partitions until the transaction ends.
func Days(ctx context.Context, tx pgx.Tx, start, end time.Time) (string, error) {
	if _, err := tx.Exec(ctx, "lock table only events in access share mode"); err != nil {
		return "", err
	}
	rows, err := tx.Query(ctx, `
		select 'select issue_id, received_at from ' || c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid
		where i.inhparent = 'events'::regclass and c.relname ~ '^events_\d{8}$'
			and c.relname between 'events_' || $1 and 'events_' || $2
		order by c.relname`, start.UTC().Format("20060102"), end.UTC().Format("20060102"))
	if err != nil {
		return "", err
	}
	days, err := pgx.CollectRows(rows, pgx.RowTo[string])
	return strings.Join(days, " union all "), err
}

// DeleteExpired removes the events that are older than the number of days, by
// complete partitions, and then what no event needs. The cutoff is a complete
// UTC day, so each event stays for at least the number of days.
func (s *Store) DeleteExpired(ctx context.Context, db schedule.DB, days int) error {
	if err := dropExpired(ctx, db, "monitor_checks", days); err != nil {
		return err
	}
	if _, err := db.Exec(ctx, `delete from cron_runs where deadline is null and started < ((now() at time zone 'utc')::date - $1::int) at time zone 'utc'`, days); err != nil {
		return err
	}
	if _, err := db.Exec(ctx, `delete from monitor_hours where bucket < ((now() at time zone 'utc')::date - $1::int) at time zone 'utc'`, days); err != nil {
		return err
	}
	if err := dropExpired(ctx, db, "events", days); err != nil {
		return err
	}

	if err := expireLinks(ctx, db, days, true); err != nil {
		return err
	}

	// An event that arrives now can use a tag again. PostgreSQL then reads the
	// new day of the row and keeps it.
	for {
		tag, err := db.Exec(ctx, `
			delete from issue_tags where ctid = any(array(
				select ctid from issue_tags where day < (now() at time zone 'utc')::date - $1::int limit 10000 for update skip locked))`, days)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			break
		}
	}
	if _, err := db.Exec(ctx, `delete from ingestion_outcomes where bucket < ((now() at time zone 'utc')::date - $1::int) at time zone 'utc'`, days); err != nil {
		return err
	}
	for {
		tag, err := db.Exec(ctx, `delete from feedback where id in (select id from feedback
			where created_at < ((now() at time zone 'utc')::date - $1::int) at time zone 'utc' limit 10000)`, days)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			break
		}
	}
	return s.deleteIssues(ctx, db, days)
}

func (s *Store) deleteIssues(ctx context.Context, db schedule.DB, days int) error {
	const old = "not exists (select from issue_moves where source = issues.id or destination = issues.id) and last_seen < ((now() at time zone 'utc')::date - $1::int) at time zone 'utc'"
	total := int64(0)
	for {
		rows, err := db.Query(ctx, "select id from issues where "+old+" limit 100", days)
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			return err
		}
		if len(ids) == 0 {
			break
		}
		// Writers find the issue of an event first and store the event later. The
		// lock stops them in between, so no event loses its issue.
		if err := withLock(ctx, db, "share row exclusive", func(tx pgx.Tx) error {
			tag, err := tx.Exec(ctx, "delete from issues where id = any($2) and "+old, days, ids)
			total += tag.RowsAffected()
			return err
		}); err != nil {
			return err
		}
	}
	if total > 0 {
		slog.Info("deleted issues without events", "issues", total)
	}
	return nil
}

func partitionLock(ctx context.Context, db schedule.DB, table string, change func(pgx.Tx) error) error {
	if table == "events" {
		return withLock(ctx, db, "access exclusive", change)
	}
	return lockTables(ctx, db, "only "+table, "access exclusive", change)
}

// withLock runs a short change that writers must not see in progress. All
// writers wait behind this lock, so it gives up soon and tries again later.
func withLock(ctx context.Context, db schedule.DB, mode string, change func(pgx.Tx) error) error {
	// The names are in the order in which writers lock them.
	return lockTables(ctx, db, "issues, events, projects", mode, change)
}

// A reader can outlast one lock attempt. Roll back before waiting so that
// writers can proceed while maintenance waits to try again.
func lockTables(ctx context.Context, db schedule.DB, tables, mode string, change func(pgx.Tx) error) error {
	for attempt := 1; ; attempt++ {
		err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, "set local lock_timeout = '"+lockWait+"'; lock table "+tables+" in "+mode+" mode"); err != nil {
				return err
			}
			return change(tx)
		})
		if !schedule.GaveWay(err) || attempt == lockAttempts {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(time.Second):
		}
	}
}

func expireLinks(ctx context.Context, db schedule.DB, days int, errors bool) error {
	for {
		tag, err := db.Exec(ctx, `delete from trace_links where ctid = any(array(
			select ctid from trace_links where day < (now() at time zone 'utc')::date - $1::int
			and is_error=$2 limit 4096 for update skip locked))`, days, errors)
		if err != nil || tag.RowsAffected() == 0 {
			return err
		}
	}
}

func DeleteTransactions(ctx context.Context, db schedule.DB, days, retention int) error {
	// Finish both summaries before dropping either side of the segment join.
	for _, job := range []struct{ days, operation string }{
		{`select day from query_backfill order by day`, `select index_query_day($1)`},
		{`select to_date(right(c.relname,8),'YYYYMMDD') from pg_inherits i join pg_class c on c.oid=i.inhrelid
		where i.inhparent='transactions'::regclass and c.relname ~ '^transactions_[0-9]{8}$'
		and c.relname < 'transactions_' || to_char(now() at time zone 'UTC','YYYYMMDD') except select day from transaction_days`, `select pack_transaction_day($1)`},
		{`select to_date(right(c.relname,8),'YYYYMMDD') from pg_inherits i join pg_class c on c.oid=i.inhrelid
		where i.inhparent='spans'::regclass and c.relname ~ '^spans_[0-9]{8}$'
		and c.relname < 'spans_' || to_char(now() at time zone 'UTC','YYYYMMDD') except select day from query_packs`, `select pack_query_day($1)`},
		{`select to_date(right(c.relname,8),'YYYYMMDD') from pg_inherits i join pg_class c on c.oid=i.inhrelid
		where i.inhparent='query_findings'::regclass and c.relname ~ '^query_findings_[0-9]{8}$'
		and c.relname < 'query_findings_' || to_char(now() at time zone 'UTC','YYYYMMDD') except select day from finding_packs`, `select pack_finding_day($1)`},
	} {
		rows, err := db.Query(ctx, job.days)
		if err != nil {
			return err
		}
		pending, err := pgx.CollectRows(rows, pgx.RowTo[time.Time])
		if err != nil {
			return err
		}
		for _, day := range pending {
			if _, err := db.Exec(ctx, job.operation, day); err != nil {
				return err
			}
		}
	}
	for _, table := range []string{"transaction_days", "transaction_chunks", "transaction_chunk_gaps", "query_packs", "query_roots", "finding_packs"} {
		if _, err := db.Exec(ctx, `delete from `+table+` where day < (now() at time zone 'UTC')::date - $1::int`, retention); err != nil {
			return err
		}
	}
	if err := dropExpired(ctx, db, "query_findings", days); err != nil {
		return err
	}
	if err := dropExpired(ctx, db, "transactions", days); err != nil {
		return err
	}
	if err := dropExpired(ctx, db, "spans", days); err != nil {
		return err
	}
	if err := expireLinks(ctx, db, days, false); err != nil {
		return err
	}
	for {
		tag, err := db.Exec(ctx, `with pending as (
			delete from trace_backfill where day=(select day from trace_backfill order by day limit 1 for update skip locked) returning day
		), added as (
			insert into trace_links select trace_id,false,project_id,event_id,day,received_at,started_at from transactions
			where day=(select day from pending) on conflict do nothing
		) select day from pending`)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			break
		}
	}
	// Remove lookup rows only after dropping their partitions. A crash
	// between these steps leaves a harmless extra lookup until the next run.
	for {
		tag, err := db.Exec(ctx, `delete from span_days where ctid = any(array(
			select ctid from span_days where day < (now() at time zone 'utc')::date - $1::int
			limit 10000 for update skip locked))`, days)
		if tag.RowsAffected() == 0 && err == nil {
			break
		}
		if err != nil {
			return err
		}
	}
	rows, err := db.Query(ctx, `select day from transaction_backfill order by day`)
	if err != nil {
		return err
	}
	pending, err := pgx.CollectRows(rows, pgx.RowTo[time.Time])
	if err != nil {
		return err
	}
	for _, day := range pending {
		if _, err := db.Exec(ctx, `select index_transaction_day($1)`, day); err != nil {
			return err
		}
	}
	// Prune receipts only after the corresponding partitions are gone.
	// A concurrent retry can refresh the day, so check it again on delete.
	for {
		tag, err := db.Exec(ctx, `delete from transaction_receipts where (project_id,event_id,day) in (
			select project_id,event_id,day from transaction_receipts
			where day < (now() at time zone 'UTC')::date - $1::int
			and to_regclass('transactions_' || to_char(day,'YYYYMMDD')) is null limit 4096)`, days)
		if err != nil {
			return err
		}
		if tag.RowsAffected() < 4096 {
			break
		}
	}
	// Recheck after locking: a writer can commit between the search and
	// the lock. Writers hold a key share lock until the observation commits.
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `select id from transaction_groups g where not exists
			(select from transaction_receipts where group_id=g.id) and not exists (select from query_roots where group_id=g.id) limit 1024 for update skip locked`)
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil || len(ids) == 0 {
			return err
		}
		_, err = tx.Exec(ctx, `delete from transaction_groups g where id=any($1) and not exists
			(select from transaction_receipts where group_id=g.id) and not exists (select from query_roots where group_id=g.id)`, ids)
		return err
	})
}

func dropExpired(ctx context.Context, db schedule.DB, table string, days int) error {
	rows, err := db.Query(ctx, `
		select c.relname from pg_inherits i join pg_class c on c.oid = i.inhrelid
		where i.inhparent = $2::text::regclass and c.relname ~ ('^' || $2 || '_\d{8}$')
			and c.relname < $2 || '_' || to_char((now() at time zone 'utc')::date - $1::int, 'YYYYMMDD')
		order by 1`, days, table)
	if err != nil {
		return err
	}
	expired, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	for _, partition := range expired {
		if err := partitionLock(ctx, db, table, func(tx pgx.Tx) error {
			if table == "events" {
				if _, err := tx.Exec(ctx, `delete from event_days where day=to_date($1,'YYYYMMDD')`, partition[len("events_"):]); err != nil {
					return err
				}
			}
			_, err := tx.Exec(ctx, "drop table if exists "+pgx.Identifier{partition}.Sanitize())
			return err
		}); err != nil {
			return err
		}
		slog.Info("deleted expired data", "partition", partition)
	}
	return nil
}

func DeleteLogs(ctx context.Context, db schedule.DB, days int) error {
	return dropExpired(ctx, db, "logs", days)
}
