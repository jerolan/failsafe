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
)

// ErrStopped means that the server is stopping.
var ErrStopped = errors.New("the event store is stopping")

// Event is one event from an SDK.
type Event struct {
	ProjectID int64
	ID        [16]byte
	JSON      []byte
	Summary   Summary
	Tags      []Field
	Originals Originals
	// Release is empty if the event has none that Failsafe can store.
	Release string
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
	data []byte
	// originals is empty for most events.
	originals []byte
	result    chan error
}

// Open creates the partitions that are missing and starts the writers.
func Open(ctx context.Context, db *pgxpool.Pool) (*Store, error) {
	encoder, err := zstd.NewWriter(nil)
	if err != nil {
		return nil, err
	}
	s := &Store{db: db, encoder: encoder, queue: make(chan pending), stop: make(chan struct{})}
	// The schedule creates the other days. A backup can block them for a long
	// time, and that must not stop the start.
	if err := createPartitions(ctx, db, 1); err != nil {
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
	if originals := event.Originals.encode(); originals != nil {
		p.originals = s.encoder.EncodeAll(originals, nil)
	}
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
		size := len(batch[0].data) + len(batch[0].originals)
	fill:
		for len(batch) < maxBatch && size < maxBatchBytes {
			select {
			case next := <-s.queue:
				batch = append(batch, next)
				size += len(next.data) + len(next.originals)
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
	n := len(batch)
	projects, ids, data, originals := make([]int64, n), make([][16]byte, n), make([][]byte, n), make([][]byte, n)
	fingerprints, titles, culprits, levels := make([][16]byte, n), make([]string, n), make([]string, n), make([]string, n)
	search, environments, versions := make([]string, n), make([]string, n), make([]string, n)
	released := false
	for i, e := range batch {
		projects[i], ids[i], data[i], originals[i] = e.ProjectID, e.ID, e.data, e.originals
		fingerprints[i], titles[i], culprits[i], levels[i] = e.Summary.Fingerprint, e.Summary.Title, e.Summary.Culprit, e.Summary.Level
		search[i], versions[i] = e.Summary.Search, e.Release
		released = released || e.Release != ""
	}
	// One row for each tag.
	var tagProjects []int64
	var tagEvents [][16]byte
	var keys, values []string
	for i, e := range batch {
		for _, tag := range e.Tags {
			if tag.Key == "environment" {
				environments[i] = tag.Value
			}
			tagProjects, tagEvents = append(tagProjects, e.ProjectID), append(tagEvents, e.ID)
			keys, values = append(keys, tag.Key), append(values, tag.Value)
		}
	}
	var err error
	for attempt := range attempts {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt*attempt) * 100 * time.Millisecond)
		}
		// The client may leave, but its event still gets stored.
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		// PostgreSQL runs one batch as one transaction.
		var both pgx.Batch
		if released {
			both.Queue(insertReleases, projects, versions)
			both.Queue(useReleases, projects, versions)
		}
		both.Queue(insertIssues, projects, ids, fingerprints, titles, culprits, levels, search, versions)
		both.Queue(insertEvents, projects, ids, fingerprints, data, tagProjects, tagEvents, keys, values, originals, environments)
		err = s.db.SendBatch(ctx, &both).Close()
		cancel()
		if err == nil || !temporary(err) {
			return err
		}
		slog.Warn("cannot store events yet", "events", len(batch), "error", err)
	}
	return err
}

// insertReleases creates the releases that no build created before.
const insertReleases = `
	insert into releases (organization_id, version)
	select distinct p.organization_id, n.version
	from unnest($1::bigint[], $2::text[]) as n (project_id, version) join projects p on p.id = n.project_id
	where n.version <> '' and not exists (select from releases r where r.organization_id = p.organization_id and r.version = n.version)
	order by 1, 2
	on conflict do nothing`

// useReleases adds the projects to their releases, and keeps the releases from
// the cleanup. Most events change nothing here, and then take no locks. The
// lock on a release skips one that somebody deletes at this moment.
const useReleases = `
	with sent as (
		select distinct r.id, n.project_id
		from unnest($1::bigint[], $2::text[]) as n (project_id, version) join projects p on p.id = n.project_id
		join releases r on r.organization_id = p.organization_id and r.version = n.version
	), used as (
		update releases set used_on = (now() at time zone 'utc')::date where id in (
			select r.id from releases r
			where r.id in (select id from sent) and r.used_on < (now() at time zone 'utc')::date
			order by r.id for no key update
		)
	)
	insert into release_projects (release_id, project_id)
	select r.id, sent.project_id from sent join releases r on r.id = sent.id
	where not exists (select from release_projects rp where rp.release_id = sent.id and rp.project_id = sent.project_id)
	order by 1, 2 for key share of r
	on conflict do nothing`

// insertIssues creates the issues that are missing, without events yet. If
// another replica creates the same issue, it waits for that transaction.
const insertIssues = `
	insert into issues (project_id, fingerprint, title, culprit, level, search, first_seen, last_seen, first_release_id)
	select distinct on (n.project_id, n.fingerprint) n.project_id, n.fingerprint, n.title, n.culprit, n.level, n.search, now(), now(), (
		select r.id from releases r join projects p on p.organization_id = r.organization_id where p.id = n.project_id and r.version = n.version
	)
	from unnest($1::bigint[], $2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[])
		as n (project_id, event_id, fingerprint, title, culprit, level, search, version)
	where not exists (select from issues i where i.project_id = n.project_id and i.fingerprint = n.fingerprint)
		and not exists (select from events e where e.project_id = n.project_id and e.event_id = n.event_id)
	order by n.project_id, n.fingerprint
	on conflict do nothing`

// insertEvents stores the events and counts only the new ones.
//
// The primary key stops duplicates in one day, also between replicas. The
// search in all partitions stops an event that is sent again on another day.
//
// Only a new event opens a resolved issue again.
//
// PostgreSQL adds the tags last. The rows of their issues are locked by then,
// so two transactions cannot add tags to one issue at the same time.
const insertEvents = `
	with fresh as (
		insert into events (day, project_id, event_id, issue_id, received_at, data, originals, environment)
		select (now() at time zone 'utc')::date, n.project_id, n.event_id, i.id, now(), n.data, n.originals, nullif(n.environment, '')
		from unnest($1::bigint[], $2::uuid[], $3::uuid[], $4::bytea[], $9::bytea[], $10::text[])
			as n (project_id, event_id, fingerprint, data, originals, environment)
		join issues i on i.project_id = n.project_id and i.fingerprint = n.fingerprint
		where not exists (select from events e where e.project_id = n.project_id and e.event_id = n.event_id)
		order by n.event_id
		on conflict do nothing
		returning project_id, event_id, issue_id
	), first_events as (
		update projects set first_event_at = now()
		where first_event_at is null and id in (select project_id from fresh)
	), tags as (
		insert into issue_tags (issue_id, key, value, day)
		select distinct fresh.issue_id, t.key, t.value, (now() at time zone 'utc')::date
		from unnest($5::bigint[], $6::uuid[], $7::text[], $8::text[]) as t (project_id, event_id, key, value)
		join fresh on fresh.project_id = t.project_id and fresh.event_id = t.event_id
		-- Most events have only tags that their issue already has today.
		where not exists (
			select from issue_tags i
			where i.issue_id = fresh.issue_id and i.key = t.key and i.value = t.value and i.day >= (now() at time zone 'utc')::date
		)
		order by 1, 2, 3
		on conflict (issue_id, key, value) do update set day = greatest(issue_tags.day, excluded.day)
	), added as (
		select issue_id, count(*) as events from fresh group by issue_id
	), locked as (
		select i.id, added.events from issues i join added on added.issue_id = i.id order by i.id for no key update of i
	)
	update issues i set event_count = i.event_count + locked.events,
		first_seen = least(i.first_seen, now()), last_seen = greatest(i.last_seen, now()),
		regressed_at = case i.status when 'resolved' then now() else i.regressed_at end,
		status = case i.status when 'resolved' then 'unresolved' else i.status end
	from locked where i.id = locked.id`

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
