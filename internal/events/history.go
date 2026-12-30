package events

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/jerolan/failsafe/internal/schedule"
)

type eventDay struct {
	day    time.Time
	digest []byte
	bits   bloom
}

// Each replica loads its own immutable cache. Replicas take turns building
// missing days; a busy partition waits until the next pass.
func (s *Store) history(ctx context.Context) {
	ticker := time.NewTicker(10 * time.Second)
	defer ticker.Stop()
	for {
		if err := s.refresh(ctx, true); err != nil && ctx.Err() == nil {
			slog.Error("cannot summarize event IDs", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-s.stop:
			return
		case <-ticker.C:
		}
	}
}

// loadHistory reads the stored summaries before the server accepts events.
// Without them, the first events after a restart search every retained day.
// Summaries only save time, so a slow or failed read does not stop the start.
func (s *Store) loadHistory(ctx context.Context) {
	ctx, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	if err := s.refresh(ctx, false); err != nil {
		slog.Warn("cannot load event ID summaries before the start; loading continues in the background", "error", err)
	}
}

func (s *Store) refresh(ctx context.Context, build bool) error {
	rows, err := s.db.Query(ctx, `with leaves as (
		select c.oid, to_date(right(c.relname,8),'YYYYMMDD') as day
		from pg_inherits i join pg_class c on c.oid=i.inhrelid
		where i.inhparent='events'::regclass and c.relname ~ '^events_[0-9]{8}$'
	) select l.day,d.digest from leaves l left join event_days d on d.day=l.day and d.partition_id=l.oid
	where l.day < (now() at time zone 'UTC')::date and not exists (
		select from pg_stat_activity where datname=current_database() and xact_start < (l.day+1)::timestamp at time zone 'UTC'
	) order by l.day desc`)
	if err != nil {
		return err
	}
	days, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (eventDay, error) {
		var d eventDay
		err := r.Scan(&d.day, &d.digest)
		return d, err
	})
	if err != nil {
		return err
	}
	remaining := 32 << 20
	old := s.days.Load()
	for i := range days {
		d := &days[i]
		building := d.digest == nil
		if building && !build {
			continue
		}
		if building {
			err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error { return buildDay(ctx, tx, d) })
			if schedule.GaveWay(err) || errors.Is(err, errDayGone) {
				continue
			}
			if err != nil {
				return err
			}
		} else {
			if old != nil {
				for _, cached := range *old {
					if cached.day.Equal(d.day) && bytes.Equal(cached.digest, d.digest) {
						d.bits = cached.bits
						break
					}
				}
			}
			if d.bits == nil {
				var bits []byte
				err := s.db.QueryRow(ctx, `select bits from event_days where day=$1 and digest=$2 and octet_length(bits) between 1 and 2097152`, d.day, d.digest).Scan(&bits)
				if errors.Is(err, pgx.ErrNoRows) {
					continue
				}
				if err != nil {
					return err
				}
				digest := sha256.Sum256(bits)
				if bytes.Equal(digest[:], d.digest) {
					d.bits = bits
				}
			}
		}
		remaining -= len(d.bits)
		if remaining < 0 {
			days = days[:i]
			break
		}
		if building {
			// Publish each committed prefix. Give writers time between
			// scans without holding the leaf lock or a pool connection.
			ready := days[:i+1:i+1]
			s.days.Store(&ready)
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(50 * time.Millisecond):
			}
		}
	}
	s.days.Store(&days)
	// An older replica can drop an expired partition without knowing about event_days.
	if _, err := s.db.Exec(ctx, `delete from event_days where to_regclass('events_'||to_char(day,'YYYYMMDD')) is null`); err != nil {
		return err
	}
	return nil
}

var errDayGone = errors.New("event partition expired before summarization")

func buildDay(ctx context.Context, tx pgx.Tx, d *eventDay) error {
	name := "events_" + d.day.Format("20060102")
	if _, err := tx.Exec(ctx, `lock table `+name+` in share row exclusive mode nowait`); err != nil {
		// Retention may drop the leaf between listing it and taking this lock.
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "42P01" {
			return errDayGone
		}
		return err
	}
	// Stream the leaf once. Keep at most a million IDs while
	// sizing the filter; excess rows only increase false positives.
	rows, err := tx.Query(ctx, `select event_id from `+name)
	if err != nil {
		return err
	}
	var ids [][16]byte
	var id [16]byte
	seal := func() {
		d.bits = newBloom(len(ids))
		for _, stored := range ids {
			d.bits.add(stored)
		}
		ids = nil
	}
	if _, err = pgx.ForEachRow(rows, []any{&id}, func() error {
		if len(ids) == 1<<20 {
			seal()
		}
		if d.bits == nil {
			ids = append(ids, id)
		} else {
			d.bits.add(id)
		}
		return nil
	}); err != nil {
		return err
	}
	if d.bits == nil {
		seal()
	}
	digest := sha256.Sum256(d.bits)
	d.digest = digest[:]
	if _, err := tx.Exec(ctx, `create or replace trigger late_event after insert on `+name+` for each row execute function invalidate_event_day()`); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `insert into event_days values ($1,$2::text::regclass,$3,$4)
		on conflict(day) do update set partition_id=excluded.partition_id,bits=excluded.bits,digest=excluded.digest`, d.day, name, []byte(d.bits), d.digest)
	return err
}

// A missing timestamp can reach every retained day. Only send the days
// this batch can reach. Missing leaves are holes, never evidence of absence.
func (s *Store) lookup(q *pgx.Batch, batch []pending, duplicate *[]bool) {
	n := len(batch)
	projects, ids := make([]int64, n), make([][16]byte, n)
	since, resume := make([]time.Time, n), make([]time.Time, n)
	// Payload.Since preserves the parser’s UTC location, including for offset timestamps.
	first := batch[0].Since
	for i, p := range batch {
		projects[i], ids[i], since[i], resume[i] = p.ProjectID, p.ID, p.Since, p.Since
		if p.Since.Before(first) {
			first = p.Since
		}
	}
	var days []time.Time
	var digests [][]byte
	if cached := s.days.Load(); cached != nil {
		for _, d := range *cached {
			if d.day.Before(first.Truncate(24*time.Hour)) {
				break
			}
			if len(d.bits) == 0 {
				continue
			}
			days = append(days, d.day)
			digests = append(digests, d.digest)
			for i, id := range ids {
				if d.day.Before(since[i].Truncate(24*time.Hour)) {
					continue
				}
				if len(days) == 1 {
					resume[i] = d.day.AddDate(0, 0, 1)
				}
				if d.bits.maybe(id) {
					resume[i] = d.day
				}
			}
		}
	}
	// Revalidate after lockEvents, in the same snapshot as the exact
	// probes. A late insert or archive swap adds just that day to holes.
	// The transaction-local array keeps unrestricted batches in one trip.
	answer := q.Queue(`select set_config('failsafe.duplicates',event_duplicates($1,$2,$3,$4,$5,$6)::text,true)::boolean[]`, projects, ids, since, resume, days, digests)
	if duplicate != nil {
		answer.QueryRow(func(row pgx.Row) error { return row.Scan(duplicate) })
	}
}
