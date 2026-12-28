package issues

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/archive"
	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/releases"
	"github.com/jerolan/failsafe/internal/schedule"
)

// MovePending commits the cursor with each batch. A replacement replica can
// continue after any commit without counting an event twice.
func MovePending(ctx context.Context, db schedule.DB) error {
	end := time.Now().Add(500 * time.Millisecond)
	for ctx.Err() == nil && time.Now().Before(end) {
		err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
			if _, err := tx.Exec(ctx, "set local lock_timeout = '200ms'"); err != nil {
				return err
			}
			var source int64
			var dest *int64
			var split bool
			// Project deletion takes over between batches. Its deletion of
			// either issue cascades to the pending move.
			err := tx.QueryRow(ctx, `select m.source,m.destination,m.split from issue_moves m
				join issues i on i.id=m.source join active_projects p on p.id=i.project_id
				order by m.source limit 1 for update of m skip locked for share of p skip locked`).Scan(&source, &dest, &split)
			if err != nil {
				return err
			}
			if split {
				return splitBatch(ctx, tx, source, *dest)
			}
			return retireBatch(ctx, tx, source, dest)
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

// A retired source receives no new events. Use the issue index to drain it.
func retireBatch(ctx context.Context, tx pgx.Tx, source int64, dest *int64) error {
	var day time.Time
	err := tx.QueryRow(ctx, `select day from events where issue_id=$1 order by received_at,event_id limit 1`, source).Scan(&day)
	if err == nil {
		// A day identifies one partition, so its physical row IDs are unique.
		const match = ` where day=$2 and ctid=any(array(select ctid from events
			where issue_id=$1 and day=$2 order by received_at,event_id limit 1024))`
		if dest == nil {
			_, err = tx.Exec(ctx, `with removed as (delete from events`+match+` returning project_id,event_id)
				delete from feedback f using removed r where f.project_id=r.project_id and f.event_id=r.event_id`, source, day)
		} else {
			_, err = tx.Exec(ctx, `update events set issue_id=$3,
				grouping_hash=coalesce(grouping_hash,(select legacy_hash from issue_moves where source=$1))`+match, source, day, *dest)
		}
		return err
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return err
	}
	args := []any{source}
	query := `with removed as (delete from issue_tags where ctid=any(array(select ctid from issue_tags where issue_id=$1 limit 512)) returning *) `
	if dest == nil {
		query += `select * from removed`
	} else {
		args = append(args, *dest)
		query += `insert into issue_tags(issue_id,key,value,day) select $2,key,value,day from removed order by key,value
			on conflict(issue_id,key,value) do update set day=greatest(issue_tags.day,excluded.day)`
	}
	tag, err := tx.Exec(ctx, query, args...)
	if err != nil || tag.RowsAffected() > 0 {
		return err
	}
	_, err = tx.Exec(ctx, "delete from issues where id=$1", source)
	return err
}

// Rebuild both tag sets because issue_tags records only the last day, not
// which fingerprint supplied a value. New writes also upsert their own tags.
func splitBatch(ctx context.Context, tx pgx.Tx, source, dest int64) error {
	rows, err := tx.Query(ctx, `select e.received_at,e.event_id,e.data,coalesce(h.issue_id=$2,false),e.day
		from issue_moves m cross join lateral (
			select received_at,event_id,data,day,project_id,grouping_hash from events
			where issue_id=m.source and received_at<=m.through_time and (received_at,event_id)>(coalesce(m.after_time,'-infinity'),m.after_event)
			order by received_at,event_id limit 128
		) e
		left join issue_hashes h on h.project_id=e.project_id and h.hash=coalesce(e.grouping_hash,m.legacy_hash)
		where m.source=$1 order by e.received_at,e.event_id`, source, dest)
	if err != nil {
		return err
	}
	defer rows.Close()
	var last time.Time
	var id [16]byte
	var moved [][16]byte
	var owners []int64
	var keys, values []string
	var days []time.Time
	for rows.Next() {
		var data []byte
		var move bool
		var day time.Time
		if err := rows.Scan(&last, &id, &data, &move, &day); err != nil {
			return err
		}
		owner := source
		if move {
			moved = append(moved, id)
			owner = dest
		}
		p, err := events.Stored(ctx, data, nil)
		if err != nil {
			return err
		}
		for _, tag := range p.SearchTags() {
			owners = append(owners, owner)
			keys = append(keys, tag.Key)
			values = append(values, tag.Value)
			days = append(days, day)
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if last.IsZero() {
		return finishSplit(ctx, tx, source, dest)
	}
	if len(moved) > 0 {
		tag, err := tx.Exec(ctx, `update events set issue_id=$2,grouping_hash=coalesce(grouping_hash,(select legacy_hash from issue_moves where source=$1))
			where issue_id=$1 and project_id=(select project_id from issues where id=$1) and event_id=any($3)`, source, dest, moved)
		if err != nil {
			return err
		}
		if err := lockPair(ctx, tx, source, dest); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `update issues set event_count=event_count+case when id=$1 then -$3::bigint else $3 end where id in ($1,$2)`, source, dest, tag.RowsAffected()); err != nil {
			return err
		}
	}
	if _, err := tx.Exec(ctx, `insert into issue_tags(issue_id,key,value,day)
		select owner,k,v,max(d) from unnest($1::bigint[],$2::text[],$3::text[],$4::date[]) t(owner,k,v,d) group by 1,2,3 order by 1,2,3
		on conflict(issue_id,key,value) do update set day=greatest(issue_tags.day,excluded.day)`, owners, keys, values, days); err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "update issue_moves set after_time=$2,after_event=$3 where source=$1", source, last, id)
	return err
}

// lockPair takes the locks before the statement that changes the rows. One
// statement that does both can deadlock with ingestion.
func lockPair(ctx context.Context, tx pgx.Tx, source, dest int64) error {
	if _, err := tx.Exec(ctx, lockForChange); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, "select from issues where id in ($1,$2) order by id for no key update", source, dest)
	return err
}

func finishSplit(ctx context.Context, tx pgx.Tx, source, dest int64) error {
	// Ingestion can change either end while we wait for storage. Fetch both
	// summaries before locking, then verify the endpoints in a fresh snapshot.
	const ends = ` from
		(select received_at,event_id,data from events where issue_id=$1 order by received_at,event_id limit 1) a,
		(select received_at,event_id,data,originals from events where issue_id=$1 order by received_at desc,event_id desc limit 1) b`
	type endpoint struct {
		at time.Time
		id [16]byte
	}
	type result struct {
		first, last endpoint
		summary     events.Summary
		version     string
	}
	results := map[int64]result{}
	read := func(id int64, locked bool) error {
		var r result
		var data, originals, earliest []byte
		err := tx.QueryRow(ctx, `select a.received_at,a.event_id,b.received_at,b.event_id,a.data,b.data,b.originals`+ends, id).Scan(
			&r.first.at, &r.first.id, &r.last.at, &r.last.id, &earliest, &data, &originals)
		if errors.Is(err, pgx.ErrNoRows) {
			delete(results, id)
			return nil
		}
		if err != nil {
			return err
		}
		prior := results[id]
		r.summary, r.version = prior.summary, prior.version
		// A busy issue usually has a newer local event by now. Only defer
		// if refreshing a changed endpoint would need storage under lock.
		if r.last != prior.last {
			if locked && archive.Archived(data) {
				return pgx.ErrNoRows
			}
			p, err := events.Stored(ctx, data, originals)
			if err != nil {
				return err
			}
			r.summary = p.Summary()
		}
		if r.first != prior.first {
			if locked && archive.Archived(earliest) {
				return pgx.ErrNoRows
			}
			start, err := events.Stored(ctx, earliest, nil)
			if err != nil {
				return err
			}
			r.version = string(start.Release)
			if !releases.ValidVersion(r.version) {
				r.version = ""
			}
		}
		results[id] = r
		return nil
	}
	for _, id := range []int64{source, dest} {
		if err := read(id, false); err != nil {
			return err
		}
	}
	if err := lockPair(ctx, tx, source, dest); err != nil {
		return err
	}
	for _, id := range []int64{source, dest} {
		if err := read(id, true); err != nil {
			return err
		}
		r, exists := results[id]
		if !exists {
			continue
		}
		s := r.summary
		_, err := tx.Exec(ctx, `update issues i set first_seen=$2,last_seen=$3,title=$4,culprit=$5,level=$6,search=$7,
			first_release_id=(select r.id from releases r join projects p on p.organization_id=r.organization_id where p.id=i.project_id and r.version=$8)
			where i.id=$1`, id, r.first.at, r.last.at, s.Title, s.Culprit, s.Level, s.Search, r.version)
		if err != nil {
			return err
		}
	}
	// Release the legacy unique key too. Otherwise deleting the new issue
	// could route its next literal fingerprint back to the source.
	if _, err := tx.Exec(ctx, `update issues i set fingerprint=null from issue_hashes h
		where i.id=$1 and h.issue_id=$2 and i.fingerprint=h.hash`, source, dest); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, "delete from issue_moves where source=$1", source)
	return err
}
