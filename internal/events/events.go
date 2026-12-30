// Package events stores the events that SDKs send.
package events

import (
	"bytes"
	"context"
	"encoding/json"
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
	EventTime time.Time
	TraceID   *[16]byte
	KeyID     int64
	ProjectID int64
	ID        [16]byte
	JSON      []byte
	Summary   Summary
	Tags      []Field
	Originals Originals
	// Release is empty if the event has none that Failsafe can store.
	Release string
	// Since is the first day that can have a copy of the event.
	Since time.Time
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
	refusal   error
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
	// Retried IDs in the same batch need to see the first commit before
	// checking capacity. A duplicate in another project is independent.
	if slices.ContainsFunc(batch, func(p pending) bool { return p.KeyID != 0 }) {
		type delivery struct {
			project int64
			id      [16]byte
		}
		seen := make(map[delivery]bool)
		for i, p := range batch {
			key := delivery{p.ProjectID, p.ID}
			if seen[key] {
				s.save(batch[:i])
				s.save(batch[i:])
				return
			}
			seen[key] = true
		}
	}
	err := s.insert(batch)
	if err != nil && len(batch) > 1 && !temporary(err) {
		for _, one := range batch {
			s.save([]pending{one})
		}
		return
	}
	for _, one := range batch {
		if err == nil {
			one.result <- one.refusal
		} else {
			one.result <- err
		}
	}
}

func (s *Store) insert(batch []pending) error {
	// All replicas take row locks in the same order.
	slices.SortFunc(batch, func(a, b pending) int { return bytes.Compare(a.ID[:], b.ID[:]) })
	var err error
	for attempt := range attempts {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt*attempt) * 100 * time.Millisecond)
		}
		// The client may leave, but its event still gets stored.
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		err = s.write(ctx, batch)
		cancel()
		if err == nil || !temporary(err) {
			return err
		}
		slog.Warn("cannot store events yet", "events", len(batch), "error", err)
	}
	return err
}

// Take event ID locks before checking quota, including for unrestricted
// keys: another key in the same project can deliver the same event.
func lockBatch(both *pgx.Batch, batch []pending) {
	n := len(batch)
	projects, ids := make([]int64, n), make([][16]byte, n)
	fingerprints, systems := make([][16]byte, n), make([][16]byte, n)
	for i, e := range batch {
		projects[i], ids[i] = e.ProjectID, e.ID
		fingerprints[i], systems[i] = e.Summary.Fingerprint, e.Summary.System
	}
	// Take the same table lock as the update before looking up hashes.
	// Retention cannot remove an issue between lookup and insert.
	both.Queue("update issues set event_count = event_count where false")
	both.Queue(lockProjects, projects, fingerprints, systems)
	both.Queue(lockEvents, projects, ids)
	// Deletion takes the project before its keys. Only a first event
	// will update the project later in this transaction.
	both.Queue(`select from active_projects where id=any($1) and first_event_at is null
		order by id for no key update`, projects)
}

// Check the history in a new statement after lockEvents: a concurrent
// delivery may have committed while we waited. The advisory locks protect
// the answer until commit, without holding issue rows during disk reads.
// admit_events already checks the IDs of limited keys under the same locks.
func checkDuplicates(checks *pgx.Batch, batch []pending, duplicate []bool) {
	var projects []int64
	var ids [][16]byte
	var since []time.Time
	var positions []int
	for i, p := range batch {
		if p.KeyID == 0 {
			projects = append(projects, p.ProjectID)
			ids = append(ids, p.ID)
			since = append(since, p.Since)
			positions = append(positions, i)
		}
	}
	if len(ids) == 0 {
		return
	}
	checks.Queue(`select n.pos from unnest($1::bigint[], $2::uuid[], $3::date[]) with ordinality n(pid,eid,since_day,pos)
		where exists (select from events where project_id=n.pid and event_id=n.eid and day>=n.since_day)`, projects, ids, since).Query(func(rows pgx.Rows) error {
		for rows.Next() {
			var pos int
			if err := rows.Scan(&pos); err != nil {
				return err
			}
			duplicate[positions[pos-1]] = true
		}
		return rows.Err()
	})
}

func queueEvents(both *pgx.Batch, batch []pending, duplicate []bool) {
	n := len(batch)
	projects, ids, data, originals := make([]int64, n), make([][16]byte, n), make([][]byte, n), make([][]byte, n)
	fingerprints, titles, culprits, levels := make([][16]byte, n), make([]string, n), make([]string, n), make([]string, n)
	search, environments, versions := make([]string, n), make([]string, n), make([]string, n)
	systems, custom := make([][16]byte, n), make([]bool, n)
	traces := make([]*[16]byte, n)
	times := make([]*time.Time, n)
	tags := make([]string, n)
	released := false
	for i, e := range batch {
		encoded, _ := json.Marshal(append([]Field{}, e.Tags...))
		traces[i] = e.TraceID
		if e.TraceID != nil && !e.EventTime.IsZero() {
			times[i] = &batch[i].EventTime
		}
		tags[i] = string(encoded)
		projects[i], ids[i], data[i], originals[i] = e.ProjectID, e.ID, e.data, e.originals
		fingerprints[i], titles[i], culprits[i], levels[i] = e.Summary.Fingerprint, e.Summary.Title, e.Summary.Culprit, e.Summary.Level
		systems[i], custom[i] = e.Summary.System, e.Summary.Variants == "custom_client_fingerprint"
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
	if released {
		both.Queue(insertReleases, projects, versions)
		both.Queue(lockReleases, projects, versions)
		both.Queue(useReleases, projects, versions)
	}
	both.Queue(insertIssues, projects, ids, fingerprints, titles, culprits, levels, search, versions, systems, custom)
	both.Queue(lockIssues, projects, fingerprints)
	both.Queue(insertEvents, projects, ids, fingerprints, data, tagProjects, tagEvents, keys, values, originals, environments, titles, culprits, levels, search, duplicate, tags, versions, traces, times)
}

// insertReleases creates the releases that no build created before.
const insertReleases = `
	insert into releases (organization_id, version)
	select distinct p.organization_id, n.version
	from unnest($1::bigint[], $2::text[]) as n (project_id, version) join projects p on p.id = n.project_id
	where n.version <> '' and not exists (select from releases r where r.organization_id = p.organization_id and r.version = n.version)
	order by 1, 2
	on conflict do nothing`

// A statement that waits for a row lock and then updates the row still sees
// the old version of the row, and locks that version too. Another writer that
// follows the old version to the new one then waits in the opposite order, and
// PostgreSQL stops one of them. So a separate statement takes the locks, and
// the next statement sees only the current version.
const lockReleases = `
	select from releases where used_on < (now() at time zone 'utc')::date and id in (
		select r.id from unnest($1::bigint[], $2::text[]) as n (project_id, version) join projects p on p.id = n.project_id
		join releases r on r.organization_id = p.organization_id and r.version = n.version
	) order by id for no key update`

// useReleases adds the projects to their releases, and keeps the releases from
// the cleanup. Most events change nothing here, and then take no locks. The
// lock on a release skips one that somebody deletes at this moment.
const useReleases = `
	with sent as (
		select distinct r.id, n.project_id
		from unnest($1::bigint[], $2::text[]) as n (project_id, version) join projects p on p.id = n.project_id
		join releases r on r.organization_id = p.organization_id and r.version = n.version
	), used as (
		update releases set used_on = (now() at time zone 'utc')::date where id in (select id from sent) and used_on < (now() at time zone 'utc')::date
	)
	insert into release_projects (release_id, project_id)
	select r.id, sent.project_id from sent join releases r on r.id = sent.id
	where not exists (select from release_projects rp where rp.release_id = sent.id and rp.project_id = sent.project_id)
	order by 1, 2 for key share of r
	on conflict do nothing`

// Only a new alias needs to serialize with other discoveries in the project.
// Take all project locks before event and row locks, in a separate statement
// so a waiter reads the winner's committed hashes. Negative keys reserve a
// separate namespace from scheduled work.
const lockProjects = `
	select pg_advisory_xact_lock(-project_id) from (
		select distinct n.project_id
		from unnest($1::bigint[], $2::uuid[], $3::uuid[]) n(project_id, primary_hash, other_hash)
		where not exists (select from issue_hashes h where h.project_id = n.project_id and h.hash = n.primary_hash)
			or not exists (select from issue_hashes h where h.project_id = n.project_id and h.hash = n.other_hash)
		order by 1
	) missing`

// The same ID can arrive with different hashes, including at midnight when
// the partition key changes. A collision here only delays another writer.
const lockEvents = `
	select pg_advisory_xact_lock(516, id) from (
		select distinct hashtext(project_id::text || event_id::text) id
		from unnest($1::bigint[], $2::uuid[]) n(project_id, event_id) order by 1
	) ordered`

const insertIssues = `
	select resolve_issue(project_id, event_id, fingerprint, other_hash, title, culprit, level, search, version, custom)
	from (
		select distinct on (project_id, event_id) *
		from unnest($1::bigint[], $2::uuid[], $3::uuid[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::uuid[], $10::boolean[])
			with ordinality as n(project_id, event_id, fingerprint, title, culprit, level, search, version, other_hash, custom, pos)
		order by project_id, event_id, pos
	) sent
	where not exists (select from issue_hashes h where h.project_id = sent.project_id and h.hash = sent.fingerprint)
		or not exists (select from issue_hashes h where h.project_id = sent.project_id and h.hash = sent.other_hash)
	order by project_id, fingerprint`

// lockIssues locks the issues of the batch for insertEvents. See lockReleases.
const lockIssues = `
	select from issues where id in (
		select h.issue_id from unnest($1::bigint[], $2::uuid[]) as n (project_id, hash)
		join issue_hashes h on h.project_id = n.project_id and h.hash = n.hash
	) order by id for no key update`

// insertEvents stores the events and counts only the new ones.
//
// The primary key stops duplicates in one day, also between replicas. The
// duplicate flag belongs to the first delivery selected by distinct on.
// Keep retries in the preceding grouping and release statements as before.
//
// Only a new event opens a resolved issue again.
//
// lockIssues already locked the rows of the issues, so two transactions cannot
// add tags to one issue at the same time.
const insertEvents = `
	with sent as (
		select distinct on (project_id, event_id) *
		from unnest($1::bigint[], $2::uuid[], $3::uuid[], $4::bytea[], $9::bytea[], $10::text[], $11::text[], $12::text[], $13::text[], $14::text[], $15::boolean[], $16::jsonb[], $17::text[], $18::uuid[], $19::timestamptz[])
			with ordinality as n(project_id, event_id, fingerprint, data, originals, environment, title, culprit, level, search, duplicate, search_tags, version, trace_id, event_time, pos)
		order by project_id, event_id, pos
	), fresh as (
		insert into events (day, project_id, event_id, issue_id, received_at, data, originals, environment, grouping_hash, search_tags)
		select (now() at time zone 'utc')::date, n.project_id, n.event_id, i.issue_id, now(), n.data, n.originals, nullif(n.environment, ''), n.fingerprint, n.search_tags
		from sent n join issue_hashes i on i.project_id = n.project_id and i.hash = n.fingerprint
		where not n.duplicate
		order by n.event_id
		on conflict do nothing
		returning project_id, event_id, issue_id, day, received_at
	), linked as (
		insert into trace_links
		select trace_id,true,project_id,event_id,day,received_at,
			case when event_time between received_at - interval '90 days' and received_at + interval '60 seconds'
				then event_time else received_at end
		from fresh join sent using(project_id,event_id)
		where trace_id is not null on conflict(trace_id,is_error,project_id,day,event_id)
		do update set received_at=excluded.received_at,event_time=excluded.event_time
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
		select distinct on (issue_id) issue_id, count(*) over (partition by issue_id) as events,
			title, culprit, level, search
		from fresh join sent using (project_id, event_id)
		order by issue_id, event_id desc
	), locked as (
		select i.id, added.*, i.status from issues i join added on added.issue_id = i.id
	), decided as materialized (
		select locked.*, case when locked.status='resolved' then issue_regresses(locked.id, array(
			select version from fresh join sent using (project_id,event_id) where fresh.issue_id=locked.id
		)) else false end as regression from locked
	)
	update issues i set event_count = i.event_count + locked.events,
		title = case when now() >= i.last_seen then locked.title else i.title end,
		culprit = case when now() >= i.last_seen then locked.culprit else i.culprit end,
		level = case when now() >= i.last_seen then locked.level else i.level end,
		search = case when now() >= i.last_seen then locked.search else i.search end,
		first_seen = least(i.first_seen, now()), last_seen = greatest(i.last_seen, now()),
		regressed_at = case when locked.regression then now() else i.regressed_at end,
		status = case when locked.regression then 'unresolved' else i.status end
	from decided locked where i.id = locked.id`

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
