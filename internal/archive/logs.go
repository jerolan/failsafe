package archive

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/klauspost/compress/zstd"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/schedule"
)

const (
	blockRows = 512
	blockSize = 8 << 20
)

type LogPayload struct {
	ID         int64
	Body       string
	Attributes json.RawMessage
}

var unavailable = httpapi.Fail(503, "Cannot open archived logs. Check archive storage and retry.")

// ReadLogs verifies the object before decoding. Callers select references
// through authorized rows, and must still match the individual record ID.
func ReadLogs(ctx context.Context, ref []byte) (map[int64]LogPayload, error) {
	if len(ref) != 48 {
		return nil, unavailable
	}
	compressed, err := checked(ctx, ref[:16], ref[16:])
	if err != nil {
		return nil, unavailable
	}
	decoder, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxMemory(blockSize))
	if err != nil {
		return nil, unavailable
	}
	defer decoder.Close()
	data, err := decoder.DecodeAll(compressed, nil)
	if err != nil || len(data) > blockSize {
		return nil, unavailable
	}
	out := make(map[int64]LogPayload)
	for line := range bytes.Lines(data) {
		var p LogPayload
		if len(out) == blockRows || json.Unmarshal(line, &p) != nil || p.ID <= 0 || p.Attributes == nil || out[p.ID].ID != 0 {
			return nil, unavailable
		}
		out[p.ID] = p
	}
	return out, nil
}

// The scheduler serializes cleanup and publication across replicas. Continue
// collecting retired objects even after the operator pauses new promotions.
func RunLogs(ctx context.Context, db schedule.DB, retention int) error {
	if err := collectLogs(ctx, db); err != nil || storage.logs == 0 {
		return err
	}
	rows, err := db.Query(ctx, `select distinct day from logs where archive_block is null
		and day < (now() at time zone 'utc')::date - $1::int
		and day >= (now() at time zone 'utc')::date - $2::int order by day`, storage.logs, retention)
	if err != nil {
		return err
	}
	days, err := pgx.CollectRows(rows, pgx.RowTo[time.Time])
	if err != nil || len(days) == 0 {
		return err
	}
	encoder, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1), zstd.WithEncoderLevel(zstd.SpeedFastest))
	if err != nil {
		return err
	}
	defer encoder.Close()
	for _, day := range days {
		err := publishLogs(ctx, db, day, retention, encoder)
		if err != nil && !expiredPartition(ctx, db, "logs_", day, retention, err) {
			if schedule.GaveWay(err) || errors.Is(err, changedDay) {
				slog.Info("log archive deferred", "day", day.Format(time.DateOnly))
				continue
			}
			return err
		}
	}
	return nil
}

// Serialize with PostgreSQL so even numeric tokens beyond float64 survive.
const payload = `jsonb_build_object('id',l.id,'body',l.body,'attributes',l.attributes)::text`

type logEntry struct {
	ID, NS int64
	Data   []byte
}

func publishLogs(ctx context.Context, db schedule.DB, day time.Time, retention int, encoder *zstd.Encoder) error {
	rows, err := db.Query(ctx, `select distinct project_id from logs where day=$1 and archive_block is null`, day)
	if err != nil {
		return err
	}
	projects, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return err
	}
	var total int64
	for _, project := range projects {
		var ns, id int64
		for {
			rows, err := db.Query(ctx, `with candidates as (
				select id,event_ns,body,attributes from logs where day=$1 and project_id=$2
				and archive_block is null and (event_ns,id)>($3,$4) order by event_ns,id limit 512
			), sized as (
				select *,sum(octet_length(body)+octet_length(attributes::text)) over (order by event_ns,id) used,
					row_number() over (order by event_ns,id) ordinal from candidates
			) select id,event_ns,`+payload+` from sized l where used<=8388608 or ordinal=1 order by ordinal`, day, project, ns, id)
			if err != nil {
				return err
			}
			var data []byte
			var ids []int64
			var hashes [][]byte
			var first int64
			for rows.Next() {
				e, err := pgx.RowToStructByPos[logEntry](rows)
				if err != nil {
					rows.Close()
					return err
				}
				if len(data)+len(e.Data)+1 > blockSize {
					rows.Close()
					if len(ids) == 0 {
						return errors.New("log exceeds archive block limit")
					}
					break
				}
				if len(ids) == 0 {
					first = e.NS
				}
				ns, id = e.NS, e.ID
				sum := sha256.Sum256(e.Data)
				data = append(append(data, e.Data...), '\n')
				ids = append(ids, id)
				hashes = append(hashes, sum[:])
			}
			if err := rows.Err(); err != nil {
				return err
			}
			if len(ids) == 0 {
				break
			}
			compressed := encoder.EncodeAll(data, nil)
			if len(compressed) > maxBody {
				return errors.New("compressed log block exceeds archive limit")
			}
			digest := sha256.Sum256(compressed)
			rows, err = db.Query(ctx, `insert into log_blocks(day,project_id,digest,pending_ids,pending_hashes,first_ns,last_ns)
				values ($1,$2,$3,$4,$5,$6,$7) returning object_id`, day, project, digest[:], ids, hashes, first, ns)
			if err != nil {
				return err
			}
			key, err := pgx.CollectExactlyOneRow(rows, pgx.RowTo[[16]byte])
			if err != nil {
				return err
			}
			if _, err := object(ctx, "PUT", hex.EncodeToString(key[:]), compressed); err != nil {
				return err
			}
			total += int64(len(ids))
		}
	}
	if err := syncDirectory(); err != nil || total == 0 {
		return err
	}
	var cursor, verified int64
	for verified < total {
		rows, err := db.Query(ctx, `select block,uuid_send(object_id)||digest,cardinality(pending_ids) from log_blocks
			where day=$1 and pending_ids is not null and block>$2 order by block limit 256`, day, cursor)
		if err != nil {
			return err
		}
		type reference struct {
			Block int64
			Ref   []byte
			Count int64
		}
		batch, err := pgx.CollectRows(rows, pgx.RowToStructByPos[reference])
		if err != nil {
			return err
		}
		if len(batch) == 0 {
			return changedDay
		}
		for _, ref := range batch {
			items, err := ReadLogs(ctx, ref.Ref)
			if err != nil || int64(len(items)) != ref.Count {
				return unavailable
			}
			verified += ref.Count
			cursor = ref.Block
		}
	}
	// Closed-day index builds can briefly own the leaf at startup. Reuse
	// the verified blocks while waiting, without holding a database lock.
	for attempt := 0; ; attempt++ {
		err := swapLogs(ctx, db, day, retention, verified)
		if !schedule.GaveWay(err) || attempt == 7 {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
}

// Build the compact leaf under a writer lock. Only the final swap needs
// the parent lock. An insert, deletion or changed payload aborts publication.
func swapLogs(ctx context.Context, db schedule.DB, day time.Time, retention int, verified int64) error {
	name := "logs_" + day.Format("20060102")
	start, end := day.Format(time.DateOnly), day.AddDate(0, 0, 1).Format(time.DateOnly)
	if _, err := db.Exec(ctx, `set local lock_timeout='250ms'; drop table if exists log_archive_copy;
		create table log_archive_copy (like logs including all excluding identity,
		constraint log_archive_day check(day='`+start+`'), foreign key(project_id) references projects on delete cascade)`); err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `set local lock_timeout='250ms'; lock table `+name+` in share row exclusive mode`); err != nil {
			return err
		}
		var total, hot int64
		if err := tx.QueryRow(ctx, `select count(*),count(*) filter(where archive_block is null) from `+name).Scan(&total, &hot); err != nil {
			return err
		}
		if hot != verified {
			return changedDay
		}
		copied, err := tx.Exec(ctx, `with pending as (
			select project_id,block,x.id,x.hash from log_blocks
			cross join lateral unnest(pending_ids,pending_hashes) x(id,hash) where day=$1 and pending_ids is not null
		) insert into log_archive_copy
		select day,id,project_id,event_ns,trace,span,severity,environment,service,host,'','{}',bytes,coalesce(l.archive_block,p.block),
			coalesce(archive_size,octet_length(body)+octet_length(attributes::text))
		from `+name+` l left join pending p using(project_id,id)
		where l.archive_block is not null or sha256(convert_to(`+payload+`,'UTF8'))=p.hash`, day)
		if err != nil {
			return err
		}
		if copied.RowsAffected() != total {
			return changedDay
		}
		if _, err := tx.Exec(ctx, `update log_blocks set pending_ids=null,pending_hashes=null where day=$1 and pending_ids is not null`, day); err != nil {
			return err
		}
		var expired bool
		if err := tx.QueryRow(ctx, `select $1::date < (clock_timestamp() at time zone 'utc')::date - $2::int`, day, retention).Scan(&expired); err != nil {
			return err
		}
		if expired {
			return changedDay
		}
		_, err = tx.Exec(ctx, `set local statement_timeout='400ms'; lock table only logs in access exclusive mode;
			drop table `+name+`; alter table log_archive_copy rename to `+name+`;
			alter table logs attach partition `+name+` for values from ('`+start+`') to ('`+end+`');
			alter table `+name+` drop constraint log_archive_day; create table log_archive_copy ()`)
		return err
	})
}

func collectLogs(ctx context.Context, db schedule.DB) error {
	for {
		rows, err := db.Query(ctx, `select object_id from log_blocks b where pending_ids is not null
			or not exists(select from projects where id=b.project_id)
			or to_regclass('logs_'||to_char(day,'YYYYMMDD')) is null limit 256`)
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
		if _, err := db.Exec(ctx, `delete from log_blocks where object_id=any($1)`, ids); err != nil {
			return err
		}
	}
}
