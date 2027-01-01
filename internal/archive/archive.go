package archive

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/schedule"
)

// Archived tells a reference from a stored body: Zstandard frames never start
// with FS01.
func Archived(data []byte) bool { return bytes.HasPrefix(data, []byte("FS01")) }

// Resolve opens an archived body. The reference has everything needed to
// check a single read, even on a busy database connection.
func Resolve(ctx context.Context, data, originals []byte) ([]byte, []byte, error) {
	if !Archived(data) {
		return data, originals, nil
	}
	if len(data) == 52 {
		body, err := checked(ctx, data[4:20], data[20:])
		if err == nil {
			return unpack(body)
		}
	}
	slog.Error("cannot open archived event; check archive settings, permissions and object integrity")
	return nil, nil, httpapi.Fail(503, "Cannot open this archived event. Ask the operator to check event archive storage.")
}

func unpack(body []byte) ([]byte, []byte, error) {
	if len(body) >= 4 {
		n := binary.BigEndian.Uint32(body)
		if uint64(n) <= uint64(len(body)-4) {
			return body[4 : 4+n], body[4+n:], nil
		}
	}
	return nil, nil, errors.New("invalid archived event")
}

func checked(ctx context.Context, id, digest []byte) ([]byte, error) {
	body, err := object(ctx, "GET", hex.EncodeToString(id), nil)
	if err != nil {
		return nil, err
	}
	sum := sha256.Sum256(body)
	if len(body) > maxBody || !bytes.Equal(sum[:], digest) {
		return nil, errors.New("archive checksum mismatch")
	}
	return body, nil
}

// Available also protects retention if the operator accidentally removes the
// setting. Never treat a database with pending objects as an empty archive.
func Available(ctx context.Context, db schedule.DB) error {
	if storage.dir != "" || storage.address != "" {
		return nil
	}
	rows, err := db.Query(ctx, "select 1 from archive_objects union all select 1 from log_blocks limit 1")
	if err != nil {
		return err
	}
	defer rows.Close()
	if rows.Next() {
		return errors.New("archive storage is not configured; archived events or logs cannot be opened and retention is paused")
	}
	return rows.Err()
}

// Run holds the schedule lock, including during cleanup. A retry discards
// unpublished objects first. No transaction spans a storage request.
func Run(ctx context.Context, db schedule.DB, age, retention int) error {
	if err := collect(ctx, db); err != nil {
		return err
	}
	rows, err := db.Query(ctx, `select distinct day from events where day < (now() at time zone 'utc')::date - $1::int
		and day >= (now() at time zone 'utc')::date - $2::int
		and substring(data for 4) <> 'FS01'::bytea order by day`, age, retention)
	if err != nil {
		return err
	}
	days, err := pgx.CollectRows(rows, pgx.RowTo[time.Time])
	if err != nil {
		return err
	}
	for _, day := range days {
		if err := publish(ctx, db, day, retention); err != nil {
			// Midnight can move the cutoff after discovery, including while
			// uploading. Only forgive a vanished, now expired partition.
			if expiredPartition(ctx, db, "events_", day, retention, err) {
				continue
			}
			return err
		}
	}
	return nil
}

const packed = `int4send(octet_length(e.data)) || e.data || coalesce(e.originals, ''::bytea)`

func expiredPartition(ctx context.Context, db schedule.DB, prefix string, day time.Time, retention int, err error) bool {
	var pg *pgconn.PgError
	name := prefix + day.Format("20060102")
	if !errors.Is(err, changedDay) && !(errors.As(err, &pg) && pg.Code == "42P01" && pg.Message == `relation "`+name+`" does not exist`) {
		return false
	}
	rows, err := db.Query(ctx, `select $1::date < (now() at time zone 'utc')::date - $2::int and to_regclass($3) is null`, day, retention, name)
	if err != nil {
		return false
	}
	gone, err := pgx.CollectExactlyOneRow(rows, pgx.RowTo[bool])
	return err == nil && gone
}

var changedDay = errors.New("archive count changed during publication")

func publish(ctx context.Context, db schedule.DB, day time.Time, retention int) error {
	tag, err := db.Exec(ctx, `insert into archive_objects(day,project_id,event_id,digest)
		select day,project_id,event_id,sha256(`+packed+`) from events e
		where day=$1 and day >= (now() at time zone 'utc')::date - $2::int and substring(data for 4) <> 'FS01'::bytea`, day, retention)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return nil
	}
	var project, written int64
	var event [16]byte
	for written < tag.RowsAffected() {
		rows, err := db.Query(ctx, `select project_id,event_id,object_id,`+packed+`
			from (select project_id,event_id,object_id from archive_objects
				where day=$1 and not live and (project_id,event_id)>($2,$3) order by project_id,event_id limit 8) a
			join events e using(project_id,event_id) where e.day=$1 order by project_id,event_id`, day, project, event)
		if err != nil {
			return err
		}
		type entry struct {
			Project int64
			Event   [16]byte
			ID      [16]byte
			Body    []byte
		}
		batch, err := pgx.CollectRows(rows, pgx.RowToStructByPos[entry])
		if err != nil {
			return err
		}
		if len(batch) == 0 {
			return changedDay
		}
		for _, item := range batch {
			if len(item.Body) > maxBody {
				return errors.New("event exceeds archive object limit")
			}
			if _, err := object(ctx, "PUT", hex.EncodeToString(item.ID[:]), item.Body); err != nil {
				return err
			}
			project, event = item.Project, item.Event
			written++
		}
	}
	if err := syncDirectory(); err != nil {
		return err
	}
	// Verify in a separate pass, after the last PUT. Only keys and hashes
	// cross the wire here. End each statement before making any GETs.
	var verified int64
	project, event = 0, [16]byte{}
	for verified < written {
		rows, err := db.Query(ctx, `select project_id,event_id,object_id,digest from archive_objects
			where day=$1 and not live and (project_id,event_id)>($2,$3) order by project_id,event_id limit 256`, day, project, event)
		if err != nil {
			return err
		}
		type reference struct {
			Project int64
			Event   [16]byte
			ID      [16]byte
			Digest  []byte
		}
		batch, err := pgx.CollectRows(rows, pgx.RowToStructByPos[reference])
		if err != nil {
			return err
		}
		if len(batch) == 0 {
			return changedDay
		}
		for _, item := range batch {
			if _, err := checked(ctx, item.ID[:], item.Digest); err != nil {
				return err
			}
			project, event = item.Project, item.Event
			verified++
		}
	}
	for attempt := 0; ; attempt++ {
		err := swap(ctx, db, day, verified, retention)
		var pg *pgconn.PgError
		if !schedule.GaveWay(err) && !(errors.As(err, &pg) && pg.Code == "57014" && ctx.Err() == nil) {
			return err
		}
		if attempt == 7 {
			slog.Info("archive publication deferred", "day", day.Format(time.DateOnly))
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
}

// Build a compact replacement before acquiring the parent DDL lock. Only
// writes to this old partition pause during the copy. Readers (including
// ingestion's duplicate check) still see the original. Use the current issue
// and grouping metadata so a concurrent move is never undone.
func swap(ctx context.Context, db schedule.DB, day time.Time, verified int64, retention int) error {
	name := "events_" + day.Format("20060102")
	bounds := "('" + day.Format(time.DateOnly) + "') to ('" + day.AddDate(0, 0, 1).Format(time.DateOnly) + "')"
	// Creating the FKs briefly locks issues and projects against writes.
	// Commit before copying so ATTACH can reuse already validated keys.
	if _, err := db.Exec(ctx, `set local lock_timeout='250ms'; drop table if exists archive_copy;
		create table archive_copy (like events including all,
			constraint archive_day check (day = '`+day.Format(time.DateOnly)+`'),
			foreign key (project_id) references projects on delete cascade,
			foreign key (issue_id) references issues on delete cascade)`); err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if err := lockPublication(ctx, tx, name); err != nil {
			return err
		}
		var expired bool
		if err := tx.QueryRow(ctx, `select $1::date < (clock_timestamp() at time zone 'utc')::date - $2::int`, day, retention).Scan(&expired); err != nil || expired {
			return err
		}
		var columns string
		if err := tx.QueryRow(ctx, `select string_agg(case attname
			when 'data' then $$'FS01'::bytea || uuid_send(a.object_id) || a.digest$$
			when 'originals' then 'null' else 'e.' || quote_ident(attname) end, ',' order by attnum)
			from pg_attribute where attrelid='events'::regclass and attnum>0 and not attisdropped`).Scan(&columns); err != nil {
			return err
		}
		// A late insert, a delete or a changed body invalidates the batch.
		// Never drop a row for which we have no matching verified object.
		var total, registered int64
		if err := tx.QueryRow(ctx, "select (select count(*) from "+name+"), (select count(*) from archive_objects where day=$1)", day).Scan(&total, &registered); err != nil {
			return err
		}
		copied, err := tx.Exec(ctx, `insert into archive_copy select `+columns+`
			from `+name+` e join archive_objects a using(day,project_id,event_id)
			where (not a.live and sha256(`+packed+`)=a.digest)
				or (a.live and e.data='FS01'::bytea || uuid_send(a.object_id) || a.digest)`)
		if err != nil {
			return err
		}
		changed, err := tx.Exec(ctx, "update archive_objects set live=true where day=$1 and not live", day)
		if err != nil {
			return err
		}
		if copied.RowsAffected() != total || changed.RowsAffected() != verified || registered != total {
			return changedDay
		}
		_, err = tx.Exec(ctx, `create trigger archive_delete after delete on archive_copy for each row execute function retire_archive_object();
			set local statement_timeout='400ms';
			lock table only events in access exclusive mode;
			drop table `+name+`;
			alter table archive_copy rename to `+name+`;
			alter table events attach partition `+name+` for values from `+bounds+`;
			alter table `+name+` drop constraint archive_day;
			create table archive_copy ()`)
		return err
	})
}

func collect(ctx context.Context, db schedule.DB) error {
	// Dropping an expired partition bypasses delete triggers. Walk distinct
	// days once per pass, never probe every event for every deletion batch.
	if _, err := db.Exec(ctx, `update archive_objects set live=false where live and day in (
		select d from (select distinct day as d from archive_objects) days
		where to_regclass('events_' || to_char(d,'YYYYMMDD')) is null)`); err != nil {
		return err
	}
	for {
		rows, err := db.Query(ctx, `select object_id from archive_objects where not live limit 256`)
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[[16]byte])
		if err != nil || len(ids) == 0 {
			return err
		}
		for _, id := range ids {
			if _, err := object(ctx, "DELETE", hex.EncodeToString(id[:]), nil); err != nil {
				return err
			}
		}
		if err := syncDirectory(); err != nil {
			return err
		}
		if _, err := db.Exec(ctx, "delete from archive_objects where object_id=any($1)", ids); err != nil {
			return err
		}
	}
}

// Both copies validate foreign keys against projects and then need stronger
// locks to replace their leaves. Serialize those lock upgrades across replicas
// before taking either leaf lock. Uploads and verification stay independent.
func lockPublication(ctx context.Context, tx pgx.Tx, name string) error {
	_, err := tx.Exec(ctx, `set local lock_timeout='250ms';
		select pg_advisory_xact_lock(7237123, 1);
		lock table `+name+` in share row exclusive mode`)
	return err
}
