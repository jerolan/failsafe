// Package events stores the events that SDKs send.
package events

import (
	"bytes"
	"context"
	"errors"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/klauspost/compress/zstd"
)

const (
	// Two writers let one batch form while the other one commits.
	writers       = 2
	maxBatch      = 100
	maxBatchBytes = 4 << 20
	attempts      = 4
	// daysAhead is how long events are safe if the schedule stops working.
	daysAhead = 7
)

// ErrStopped means that the server is stopping.
var ErrStopped = errors.New("the event store is stopping")

// Event is one event from an SDK.
type Event struct {
	ProjectID int64
	ID        [16]byte
	JSON      []byte
}

// Store writes events in batches. Events that arrive together share one
// commit, so one slow disk write or one busy row does not limit the rate.
type Store struct {
	db      *pgxpool.Pool
	encoder *zstd.Encoder
	queue   chan pending
	stop    chan struct{}
	done    sync.WaitGroup
}

type pending struct {
	Event
	data   []byte
	result chan error
}

// Open creates the partitions that are missing and starts the writers.
func Open(ctx context.Context, db *pgxpool.Pool) (*Store, error) {
	encoder, err := zstd.NewWriter(nil)
	if err != nil {
		return nil, err
	}
	s := &Store{db: db, encoder: encoder, queue: make(chan pending), stop: make(chan struct{})}
	if err := s.CreatePartitions(ctx); err != nil {
		return nil, err
	}
	for range writers {
		s.done.Go(s.run)
	}
	return s, nil
}

// Close waits until all batches in progress are stored.
func (s *Store) Close() {
	close(s.stop)
	s.done.Wait()
}

// Add returns after the event is safe in PostgreSQL. It accepts an event that
// is already stored and does not store it again.
func (s *Store) Add(ctx context.Context, event Event) error {
	p := pending{Event: event, data: s.encoder.EncodeAll(event.JSON, nil), result: make(chan error, 1)}
	select {
	case s.queue <- p:
	case <-ctx.Done():
		return ctx.Err()
	case <-s.stop:
		return ErrStopped
	}
	select {
	case err := <-p.result:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Store) run() {
	for {
		var batch []pending
		select {
		case first := <-s.queue:
			batch = append(batch, first)
		case <-s.stop:
			return
		}
		size := len(batch[0].data)
	fill:
		for len(batch) < maxBatch && size < maxBatchBytes {
			select {
			case next := <-s.queue:
				batch = append(batch, next)
				size += len(next.data)
			default:
				break fill
			}
		}
		s.save(batch)
	}
}

// save writes the batch. If PostgreSQL rejects its data, each event gets its
// own transaction, so one bad event cannot block the others.
func (s *Store) save(batch []pending) {
	err := s.insert(batch)
	if err != nil && len(batch) > 1 && !temporary(err) {
		for _, one := range batch {
			one.result <- s.insert([]pending{one})
		}
		return
	}
	for _, one := range batch {
		one.result <- err
	}
}

func (s *Store) insert(batch []pending) error {
	// All replicas take row locks in the same order.
	slices.SortFunc(batch, func(a, b pending) int { return bytes.Compare(a.ID[:], b.ID[:]) })
	projects := make([]int64, len(batch))
	ids := make([][16]byte, len(batch))
	data := make([][]byte, len(batch))
	for i, e := range batch {
		projects[i], ids[i], data[i] = e.ProjectID, e.ID, e.data
	}
	var err error
	for attempt := range attempts {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt*attempt) * 100 * time.Millisecond)
		}
		// The client may leave, but its event still gets stored.
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		_, err = s.db.Exec(ctx, insertEvents, projects, ids, data)
		cancel()
		if err == nil || !temporary(err) {
			return err
		}
		slog.Warn("cannot store events yet", "events", len(batch), "error", err)
	}
	return err
}

// The primary key stops duplicates in one day, also between replicas. The
// search in all partitions stops an event that is sent again on another day.
const insertEvents = `
	with fresh as (
		insert into events (day, project_id, event_id, received_at, data)
		select (now() at time zone 'utc')::date, n.project_id, n.event_id, now(), n.data
		from unnest($1::bigint[], $2::uuid[], $3::bytea[]) as n (project_id, event_id, data)
		where not exists (select from events e where e.project_id = n.project_id and e.event_id = n.event_id)
		order by n.event_id
		on conflict do nothing
		returning project_id
	)
	update projects set first_event_at = now()
	where first_event_at is null and id in (select project_id from fresh)`

// temporary tells whether the same write can succeed later. An answer from
// PostgreSQL about the data itself is final.
func temporary(err error) bool {
	var answer *pgconn.PgError
	if !errors.As(err, &answer) {
		return true
	}
	switch answer.Code[:2] {
	case "08", "40", "53", "55", "57": // connection, conflict, resources, locks, shutdown
		return true
	}
	return false
}

// CreatePartitions makes the partitions of the next days.
func (s *Store) CreatePartitions(ctx context.Context) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock(7237122302)"); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `
			select d::date, to_regclass('events_' || to_char(d, 'YYYYMMDD')) is not null
			from generate_series((now() at time zone 'utc')::date, (now() at time zone 'utc')::date + $1::int, interval '1 day') d`, daysAhead)
		if err != nil {
			return err
		}
		var day time.Time
		var exists bool
		var missing []time.Time
		if _, err := pgx.ForEachRow(rows, []any{&day, &exists}, func() error {
			if !exists {
				missing = append(missing, day)
			}
			return nil
		}); err != nil {
			return err
		}
		for _, day := range missing {
			_, err := tx.Exec(ctx, "create table events_"+day.Format("20060102")+" partition of events for values from ('"+
				day.Format(time.DateOnly)+"') to ('"+day.AddDate(0, 0, 1).Format(time.DateOnly)+"')")
			if err != nil {
				return err
			}
		}
		return nil
	})
}
