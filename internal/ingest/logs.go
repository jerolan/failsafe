package ingest

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/logs"
)

type logLimit struct {
	*events.Limit
	category string
}

func (l *logLimit) Unwrap() error { return l.Limit }

func (s *Service) saveLogs(ctx context.Context, dest destination, items []item, discarded, lostBytes int64) error {
	write := logWrite{discarded: discarded, lostBytes: lostBytes}
	now := time.Now().UTC()
	for _, it := range items {
		if it.kind != "log" && it.kind != "otel_log" {
			continue
		}
		parse := logs.Legacy
		batch := []json.RawMessage{it.data}
		if it.kind == "log" {
			parse = logs.Parse
			batch = logBatch(it)
			if batch == nil {
				write.invalid++
				continue
			}
		}
		for _, data := range batch {
			r, ok := parse(data, dest.rules)
			if !ok {
				write.invalid++
				continue
			}
			write.records = append(write.records, r)
		}
	}
	_, err := s.admitLogs(ctx, dest, write, now)
	return err
}

func (s *Service) admitLogs(ctx context.Context, dest destination, write logWrite, now time.Time) (int64, error) {
	oldest := now.AddDate(0, 0, -s.logDays).UnixNano()
	latest := now.Add(time.Minute).UnixNano()
	kept := write.records[:0]
	for _, r := range write.records {
		if r.EventNS < oldest {
			write.invalid++
			continue
		}
		if r.EventNS > latest {
			r.EventNS = now.UnixNano()
		}
		if dest.rules.FilterHealthChecks && r.Matches(events.HealthCheckText) {
			write.filtered++
			continue
		}
		kept = append(kept, r)
		write.total += int64(r.Bytes)
	}
	write.records = kept
	return write.invalid + write.filtered, s.queueLogs(ctx, dest.id, write)
}

type logWrite struct {
	records                                        []logs.Record
	total, invalid, filtered, discarded, lostBytes int64
	err                                            error
}

type logGroup struct {
	writes []*logWrite
	count  int
	done   chan struct{}
	err    error
}

// Publish a failure even if the owner panics or returns before committing.
// Only a successful slot acquisition can reach the database.
func (g *logGroup) run(ctx context.Context, slots chan struct{}, commit func()) {
	g.err = errBusy
	defer close(g.done)
	select {
	case slots <- struct{}{}:
		defer func() { <-slots }()
	case <-ctx.Done():
		g.err = ctx.Err()
		return
	}
	commit()
}

// Combine only requests already waiting for a connection. The first caller
// owns the group until it commits. A quiet project never waits for a timer.
func (s *Service) queueLogs(ctx context.Context, project int64, write logWrite) error {
	s.logMu.Lock()
	group := s.logWait[project]
	if group != nil && group.count+len(write.records) <= 2000 && len(group.writes) < 32 {
		group.writes = append(group.writes, &write)
		group.count += len(write.records)
		s.logMu.Unlock()
		select {
		case <-group.done:
			if group.err != nil {
				return group.err
			}
			return write.err
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	group = &logGroup{writes: []*logWrite{&write}, count: len(write.records), done: make(chan struct{})}
	s.logWait[project] = group
	s.logMu.Unlock()

	// A request's remaining deadline must not decide another sender's fate.
	work, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	seal := func() {
		s.logMu.Lock()
		if s.logWait[project] == group {
			delete(s.logWait, project)
		}
		s.logMu.Unlock()
	}
	defer seal()
	group.run(work, s.logSlots, func() {
		seal()
		err := s.commitLogs(work, project, group.writes)
		if err == errSplitLogs {
			// BeginFunc rolled back before returning the sentinel. Each
			// envelope now gets a separate admission decision and commit.
			for _, w := range group.writes {
				w.err = s.commitLogs(work, project, []*logWrite{w})
			}
			err = nil
		}
		group.err = err
	})
	if group.err != nil {
		return group.err
	}
	return write.err
}

var errSplitLogs = errors.New("check each envelope separately against the remaining log quota")

func (s *Service) commitLogs(ctx context.Context, project int64, writes []*logWrite) error {
	var records []logs.Record
	var total, invalid, filtered, discarded, lostBytes int64
	for _, w := range writes {
		if records == nil {
			records = w.records
		} else {
			records = append(records, w.records...)
		}
		total += w.total
		invalid += w.invalid
		filtered += w.filtered
		discarded += w.discarded
		lostBytes += w.lostBytes
	}
	var refusal *logLimit
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// A separate lock keeps log quotas independent of error and span writers.
		if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(560,hashint8(organization_id)) from active_projects where id=$1`, project); err != nil {
			return err
		}
		var org int64
		var month, minute time.Time
		var scope, category string
		err := tx.QueryRow(ctx, `with clock as (select date_trunc('month',statement_timestamp(),'UTC') as m,date_trunc('minute',statement_timestamp()) as t),
		usage as (select o.id,m,t,
			coalesce(sum(u.accepted),0)+$2::bigint > o.monthly_logs as org_items,
			coalesce(sum(u.bytes),0)+$3::bigint > o.monthly_log_bytes as org_bytes,
			coalesce(sum(u.minute_items) filter(where u.project_id=p.id and u.minute=t),0)+$2 > p.logs_per_minute as items,
			coalesce(sum(u.minute_bytes) filter(where u.project_id=p.id and u.minute=t),0)+$3 > p.log_bytes_per_minute as size
			from projects p join organizations o on o.id=p.organization_id cross join clock
			left join log_usage u on u.organization_id=o.id and u.month=(m at time zone 'UTC')::date
			where p.id=$1 group by o.id,p.id,m,t)
		select id,m,t,case when org_items or org_bytes then 'organization' when items or size then 'project' else '' end,
		case when org_items then 'log_item' when org_bytes then 'log_byte' when items then 'log_item' else 'log_byte' end from usage`, project, len(records), total).Scan(&org, &month, &minute, &scope, &category)
		if err != nil {
			return err
		}
		var denied, deniedBytes int64
		if scope != "" && len(records) > 0 {
			if len(writes) > 1 {
				return errSplitLogs
			}
			reset := minute.Add(time.Minute)
			if scope == "organization" {
				reset = month.UTC().AddDate(0, 1, 0)
			}
			refusal = &logLimit{&events.Limit{Scope: scope, Resets: reset}, category}
			denied, deniedBytes = int64(len(records)), total
			records, total = nil, 0
		}
		_, err = tx.Exec(ctx, `insert into log_usage as u(organization_id,project_id,month,accepted,bytes,invalid,filtered,refused,refused_bytes,discarded,discarded_bytes,minute,minute_items,minute_bytes)
		values($1,$2,($3::timestamptz at time zone 'UTC')::date,$4,$5,$6,$7,$8,$9,$10,$11,$12,$4,$5)
		on conflict(project_id,month) do update set accepted=u.accepted+$4,bytes=u.bytes+$5,invalid=u.invalid+$6,filtered=u.filtered+$7,
		refused=u.refused+$8,refused_bytes=u.refused_bytes+$9,discarded=u.discarded+$10,discarded_bytes=u.discarded_bytes+$11,
		minute=$12,minute_items=case when u.minute=$12 then u.minute_items else 0 end+$4,
		minute_bytes=case when u.minute=$12 then u.minute_bytes else 0 end+$5`, org, project, month, len(records), total, invalid, filtered, denied, deniedBytes, discarded, lostBytes, minute)
		if err != nil || len(records) == 0 {
			return err
		}
		_, err = tx.CopyFrom(ctx, pgx.Identifier{"logs"}, []string{"project_id", "event_ns", "trace", "span", "severity", "environment", "service", "host", "body", "attributes", "bytes"}, pgx.CopyFromSlice(len(records), func(i int) ([]any, error) {
			r := records[i]
			var trace any
			if r.Trace != "" {
				trace = r.Trace
			}
			return []any{project, r.EventNS, trace, r.Span, r.Severity, r.Environment, r.Service, r.Host, r.Body, r.Attributes, r.Bytes}, nil
		}))
		return err
	})
	if err == nil && refusal != nil {
		return refusal
	}
	return err
}

func logReport(data []byte, items, size int64) (int64, int64) {
	var report struct {
		Discarded []struct {
			Category string `json:"category"`
			Quantity int64  `json:"quantity"`
		} `json:"discarded_events"`
	}
	if json.Unmarshal(data, &report) == nil {
		for _, d := range report.Discarded {
			if d.Quantity <= 0 {
				continue
			}
			if d.Category == "log_item" && d.Quantity <= maxDiscarded-items {
				items += d.Quantity
			}
			if d.Category == "log_byte" && d.Quantity <= 200<<20-size {
				size += d.Quantity
			}
		}
	}
	return items, size
}

// Bound the allocation even when item_count understates a large array.
func logBatch(it item) []json.RawMessage {
	var container struct {
		Items json.RawMessage `json:"items"`
	}
	if it.count < 1 || it.count > 10000 || json.Unmarshal(it.data, &container) != nil {
		return nil
	}
	d := json.NewDecoder(bytes.NewReader(container.Items))
	if token, err := d.Token(); err != nil || token != json.Delim('[') {
		return nil
	}
	var records []json.RawMessage
	for d.More() {
		var raw json.RawMessage
		if len(records) == it.count || d.Decode(&raw) != nil {
			return nil
		}
		records = append(records, raw)
	}
	if len(records) != it.count {
		return nil
	}
	return records
}
