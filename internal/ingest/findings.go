package ingest

import (
	"context"
	"encoding/hex"
	"errors"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/queryproblem"
	"github.com/jerolan/failsafe/internal/schedule"
)

// Only fresh spans in this transaction can supply a query. In particular a
// quota refusal can leave a transaction summary without any children.
const saveFindings = `insert into query_findings
	select r.day,r.project_id,r.event_id,f.kind,s.span_id,decode(f.source,'hex'),decode(f.parent,'hex'),
		decode(array_to_string(f.spans,''),'hex'),f.count,f.time/1000000.0,s.op,s.description,s.group_hash
	from query_roots r join span_days d using(project_id,trace_id)
	cross join jsonb_to_recordset($5::jsonb) as f(kind text,query text,source text,parent text,spans text[],count int,time bigint)
	join spans s on s.project_id=r.project_id and s.trace_id=r.trace_id and s.segment_id=r.segment_id
		and s.span_id=decode(f.query,'hex') and s.day=d.day
	where r.project_id=$1 and r.trace_id=$2 and r.segment_id=$3 and r.event_id=$4
	and ($6 or (s.received_at=now() and r.day=(now() at time zone 'UTC')::date))
	on conflict do nothing`

func (p *observation) queueDetection(w *pgx.Batch) {
	if len(p.findings) != 0 {
		root := p.spans[0]
		w.Queue(saveFindings, p.project.id, root.TraceID, root.SpanID, p.id, p.findings, false)
	}
}

const maxSegmentSpans = 20_000

// EvaluateSegments atomically consumes one due segment at a time. An arrival
// racing a claim waits on the queue key, then schedules a new evaluation.
func EvaluateSegments(ctx context.Context, db schedule.DB) error {
	// Give the one-second scheduler a short idle interval under backlog.
	until := time.Now().Add(900*time.Millisecond)
	for time.Now().Before(until) {
		var project int64
		var trace [16]byte
		var segment []byte
		var due time.Time
		err := pgx.BeginFunc(ctx, db, func(tx pgx.Tx) error {
			err := tx.QueryRow(ctx, `delete from finding_queue where ctid=(select ctid from finding_queue
				where due<=now() order by due limit 1 for update skip locked) returning project_id,trace_id,segment_id,due`).Scan(&project,&trace,&segment,&due)
			if err != nil { return err }
			return evaluateSegment(ctx,tx,project,trace,segment)
		})
		if errors.Is(err, pgx.ErrNoRows) { return nil }
		if err == nil { continue }
		if ctx.Err() != nil || due.IsZero() { return err }
		// Rollback restored the claim. Never overwrite a newer arrival's
		// deadline. A broken connection also fails this statement and stops us.
		slog.Error("streamed query evaluation failed", "project", project, "trace", hex.EncodeToString(trace[:]), "segment", hex.EncodeToString(segment), "error", err)
		if _, err := db.Exec(ctx, `update finding_queue set due=now()+interval '1 minute'
			where project_id=$1 and trace_id=$2 and segment_id=$3 and due=$4`,project,trace,segment,due); err != nil { return err }
	}
	return nil
}

func evaluateSegment(ctx context.Context, tx pgx.Tx, project int64, trace [16]byte, segment []byte) error {
	var event [16]byte
	var day time.Time
	err := tx.QueryRow(ctx, `select r.event_id,r.day from span_days d join query_roots r using(project_id,trace_id,day)
		join transactions t using(project_id,event_id,day) where d.project_id=$1 and d.trace_id=$2 and r.segment_id=$3
		and r.event_id=$4 order by r.day desc limit 1`, project, trace, segment, segmentEvent(events.Transaction{TraceID:trace,SpanID:segment})).Scan(&event,&day)
	// A future root will requeue its children. Classic roots keep their
	// original findings even if extra spans are attached later.
	if errors.Is(err, pgx.ErrNoRows) { return nil }
	if err != nil { return err }
	rows, err := tx.Query(ctx, `select * from (select s.span_id,s.parent_span_id,s.op,s.description,s.started_at,s.duration,s.detector
		from span_days d cross join lateral (select * from spans where project_id=$1 and trace_id=$2 and day=d.day and segment_id=$3 offset 0) s
		where d.project_id=$1 and d.trace_id=$2 limit $4) bounded order by started_at,span_id`,project,trace,segment,maxSegmentSpans+1)
	if err != nil { return err }
	input, err := events.SegmentSpans(rows)
	if err != nil { return err }
	// A partial tree could invent a sequence. Remove previous findings
	// when a late arrival takes this segment over the limit.
	var findings []queryproblem.Finding
	if len(input) <= maxSegmentSpans {
		findings = queryproblem.Detect(hex.EncodeToString(segment),input)
	}
	if _, err := tx.Exec(ctx, `delete from query_findings where project_id=$1 and event_id=$2 and day=$3`,project,event,day); err != nil { return err }
	if len(findings) != 0 {
		_, err = tx.Exec(ctx,saveFindings,project,trace,segment,event,findings,true)
	}
	return err
}
