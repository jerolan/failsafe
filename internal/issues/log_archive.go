package issues

import (
	"context"
	"encoding/json"
	"net/url"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/archive"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

// Keep the fast indexed query when the interval is entirely hot. The
// caller locks the parent through that query, never through GET.
func archivedRange(ctx context.Context, tx pgx.Tx, lower, end int64) (bool, error) {
	// Prevent a partition swap between this lookup and the hot query.
	if _, err := tx.Exec(ctx, "lock table only logs in access share mode"); err != nil {
		return false, err
	}
	var archived bool
	err := tx.QueryRow(ctx, `select exists(select from log_blocks where pending_ids is null
		and last_ns >= $1 and first_ns < $2 and project_id in
		(select p.id from `+identity.Projects(ctx)+` p where p.organization_id=$3))`, lower, end, identity.From(ctx).Organization.ID).Scan(&archived)
	return archived, err
}

func hydrateLogs(ctx context.Context, rows []logRow) error {
	var previous string
	var block map[int64]archive.LogPayload
	for i := range rows {
		row := &rows[i]
		if row.Ref == nil {
			continue
		}
		if string(row.Ref) != previous {
			var err error
			block, err = archive.ReadLogs(ctx, row.Ref)
			if err != nil {
				return err
			}
			previous = string(row.Ref)
		}
		payload, ok := block[row.ID]
		if !ok {
			return httpapi.Fail(503, "Missing archived log. Check archive storage and retry.")
		}
		row.Body, row.Attributes = payload.Body, payload.Attributes
	}
	return nil
}

// Search one bounded page of candidates in the original sort order. Apply
// indexed metadata predicates before opening any object, and evaluate the
// remaining terms with the same PostgreSQL operators as the hot path.
func (s *Service) searchBlocks(ctx context.Context, q url.Values, public bool, pos logPosition, lower int64, detail bool) ([]logRow, error) {
	a := logArgs{identity.From(ctx).Organization.ID, lower, pos.End, pos.NS, pos.ID}
	metadata := url.Values{}
	for key, values := range q {
		if key != "query" {
			metadata[key] = values
		}
	}
	project, filters, err := a.logFilters(metadata, public, false)
	if err != nil {
		return nil, err
	}
	if detail {
		filters += " and id=$5"
	}
	firstDay := a.bind(logReceiptFloor(lower))
	var candidates []logRow
	err = s.logRead(ctx, 400*time.Millisecond, func(ctx context.Context, tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `with candidates as (
			select p.name,l.* from `+identity.Projects(ctx)+` p cross join lateral (
				select * from logs where project_id=p.id and day >= `+firstDay+`::date and event_ns >= $2 and event_ns < $3
				and (event_ns,id)<($4,$5)`+filters+` order by event_ns desc,id desc limit 513) l
			where p.organization_id=$1`+project+` order by event_ns desc,id desc limit 513
		), sized as (
			select *,sum(coalesce(archive_size,octet_length(body)+octet_length(attributes::text))+
				octet_length(service)+octet_length(host)+octet_length(environment)) over (order by event_ns desc,id desc) used,
				row_number() over (order by event_ns desc,id desc) ordinal from candidates
		) select (select count(*) from candidates),name,project_id,coalesce(replace(trace::text,'-',''),''),coalesce(span,''),
			event_ns::text,severity,service,environment,host,body,attributes,id,`+logReference+`
		from sized where used<=6291456 or ordinal=1 order by ordinal limit 512`, a...)
		if err != nil {
			return err
		}
		candidates, err = pgx.CollectRows(rows, pgx.RowToStructByPos[logRow])
		return err
	})
	if err != nil || len(candidates) == 0 {
		return nil, err
	}
	if err := hydrateLogs(ctx, candidates); err != nil {
		return nil, err
	}
	type record struct {
		ID          int64           `json:"id"`
		Severity    int             `json:"severity"`
		Trace       string          `json:"trace,omitempty"`
		Span        string          `json:"span,omitempty"`
		Body        string          `json:"body"`
		Attributes  json.RawMessage `json:"attributes"`
		Service     string          `json:"service"`
		Host        string          `json:"host"`
		Environment string          `json:"environment"`
	}
	batch := make([]record, len(candidates))
	for i, r := range candidates {
		batch[i] = record{
			ID: r.ID, Severity: r.Severity, Trace: r.Trace, Span: r.Span,
			Body: r.Body, Attributes: r.Attributes, Service: r.Service, Host: r.Host, Environment: r.Environment,
		}
	}
	args := logArgs{batch}
	_, search, err := args.logFilters(url.Values{"query": q["query"]}, public, false)
	if err != nil {
		return nil, err
	}
	matches := make(map[int64]bool)
	err = s.logRead(ctx, 400*time.Millisecond, func(ctx context.Context, tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `select id from jsonb_to_recordset($1::jsonb)
			as r(id bigint,severity smallint,trace uuid,span text,body text,attributes jsonb,
				service text,host text,environment text) where true`+search, args...)
		if err != nil {
			return err
		}
		var id int64
		_, err = pgx.ForEachRow(rows, []any{&id}, func() error {
			matches[id] = true
			return nil
		})
		return err
	})
	if err != nil {
		return nil, err
	}
	for i := range candidates {
		if !matches[candidates[i].ID] {
			candidates[i].Hits *= -1
		}
	}
	return candidates, nil
}

const logReference = `case when archive_block is not null then coalesce((select uuid_send(b.object_id)||b.digest
	from log_blocks b where b.block=sized.archive_block and b.project_id=sized.project_id and b.day=sized.day
	and b.pending_ids is null),''::bytea) end`

func advanceLogs(pos *logPosition, last logRow) {
	pos.NS, _ = strconv.ParseInt(last.Time, 10, 64)
	pos.ID = last.ID
	pos.End = pos.NS + 1
}

func (s *Service) blockPage(ctx context.Context, q url.Values, public bool, pos logPosition, lower int64, detail bool, limit, capacity int) ([]logRow, int64, int64, error) {
	var items []logRow
	var boundary int64
	hits, used := 0, 0
	for scanned := 0; ; {
		rows, err := s.searchBlocks(ctx, q, public, pos, lower, detail)
		if err != nil {
			return nil, 0, 0, err
		}
		if len(rows) == 0 {
			break
		}
		for _, row := range rows {
			if row.Hits < 0 {
				continue
			}
			hits++
			used += len(row.Body) + len(row.Attributes) + len(row.Service) + len(row.Host) + len(row.Environment)
			if len(items) < limit && (used <= 6291456 || hits == 1) {
				items = append(items, row)
			}
			if hits == capacity {
				break
			}
		}
		scanned += len(rows)
		last := rows[len(rows)-1]
		if hits >= capacity || last.Hits == len(rows) || last.Hits == -len(rows) {
			break
		}
		advanceLogs(&pos, last)
		if scanned >= 4096 || len(rows) < 512 {
			lower, boundary = pos.NS, pos.ID
			break
		}
	}
	if len(items) > 0 {
		items[0].Hits = hits
	}
	return items, lower, boundary, nil
}

func (s *Service) blockStats(ctx context.Context, q url.Values, pos logPosition, lower, step int64) ([]logPoint, error) {
	end := pos.End
	pos.NS, pos.ID = end, 1
	counts := map[[2]int64]int64{}
	for {
		rows, err := s.searchBlocks(ctx, q, false, pos, lower, false)
		if err != nil {
			return nil, err
		}
		if len(rows) == 0 {
			break
		}
		for _, row := range rows {
			if row.Hits > 0 {
				ns, _ := strconv.ParseInt(row.Time, 10, 64)
				counts[[2]int64{ns / step, int64((row.Severity - 1) / 4)}]++
			}
		}
		last := rows[len(rows)-1]
		if last.Hits == len(rows) || last.Hits == -len(rows) {
			break
		}
		advanceLogs(&pos, last)
	}
	var points []logPoint
	for bucket := lower / step; bucket <= (end-1)/step; bucket++ {
		for level := range logLevels {
			if n := counts[[2]int64{bucket, int64(level)}]; n > 0 {
				points = append(points, logPoint{bucket, level, n})
			}
		}
	}
	return points, nil
}
