package ingest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/queryproblem"
)

type observation struct {
	sampled bool
	project destination
	id      *[16]byte
	spans   []events.Span
	findings []queryproblem.Finding
	detector [][]byte
	result  chan error
	refusal error
}

func (s *Service) transaction(ctx context.Context, project destination, event item, envelope string, sampled bool) (string, error) {
	p := observation{project: project, sampled: sampled, result: make(chan error, 1)}
	if !project.monthly {
		p.project.key = 0
	}
	var spans []events.Span
	if event.kind == "span" {
		spans = events.ReadSpans(event.data, project.rules, event.count)
		if len(spans) == 0 {
			return "", errEvent
		}
	} else {
		t, children, ok := events.ReadTransaction(event.data, project.rules)
		if !ok {
			return "", errEvent
		}
		spans = children
		id, ok := parseID(t.EventID)
		if !ok {
			id, ok = parseID(envelope)
		}
		if !ok {
			id = segmentEvent(t)
		}
		p.id = &id
		envelope = hex.EncodeToString(id[:])
	}
	p.spans = spans[:0]
	seen := make(map[string]bool)
	for _, span := range spans {
		key := string(span.TraceID[:]) + string(span.SpanID)
		if seen[key] {
			continue
		}
		seen[key] = true
		if span.Filtered {
			s.outcomes.add(project.id, counts{filteredSpans: 1})
			continue
		}
		if p.id != nil && span.Name != "" && project.rules.FilterHealthChecks && span.HealthCheck() {
			s.outcomes.performance(project.id, 0, 0, 1)
			s.outcomes.add(project.id, counts{filteredSpans: int64(len(spans))})
			return envelope, nil
		}
		p.spans = append(p.spans, span)
	}
	if len(p.spans) == 0 {
		return envelope, nil
	}
	if p.id != nil {
		p.findings = events.DetectQueries(p.spans)
	} else {
		p.detector = make([][]byte, len(p.spans))
		for i := range p.spans {
			if p.spans[i].SegmentID != nil {
				p.detector[i] = s.store.StreamFacts(&p.spans[i])
			}
		}
	}
	select {
	case s.queue <- p:
	case <-ctx.Done():
		return "", ctx.Err()
	case <-s.outcomes.stop:
		return "", events.ErrStopped
	}
	select {
	case err := <-p.result:
		return envelope, err
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

func segmentEvent(t events.Transaction) (id [16]byte) {
	digest := sha256.Sum256(append(t.TraceID[:], t.SpanID...))
	copy(id[:], digest[:])
	return id
}

// A busy disk makes a commit per observation too slow. Drain only senders
// already waiting, independently of the error queue and its connections.
func (s *Service) writeTransactions() {
	// Keep one commit in flight. While it runs the collector can read
	// the next batch's cold receipt index pages without holding any locks.
	pending := make(chan []observation)
	defer close(pending)
	go func() {
		defer close(s.drained)
		for batch := range pending {
			s.commitTransactions(batch)
		}
	}()
	for {
		var batch []observation
		select {
		case first := <-s.queue:
			batch = append(batch, first)
		case <-s.outcomes.stop:
			return
		}
	fill:
		for len(batch) < 128 {
			select {
			case next := <-s.queue:
				batch = append(batch, next)
			default:
				break fill
			}
		}
		select {
		case pending <- batch:
		default:
			s.prefetchReceipts(batch)
			pending <- batch
		}
	}
}

func (s *Service) prefetchReceipts(batch []observation) {
	if len(batch) < 2 || s.db.Stat().IdleConns() == 0 {
		return
	}
	project := batch[0].project.id
	var ids [][16]byte
	for _, p := range batch {
		if p.id != nil && p.project.id == project {
			ids = append(ids, *p.id)
		}
	}
	if len(ids) < 2 {
		return
	}
	// Never decide retries from this read. A replica might still be
	// committing the same event. The writer checks again under its locks.
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	_, _ = s.db.Exec(ctx, `select from transaction_receipts where project_id=$1 and event_id=any($2::uuid[])`, project, ids)
}

func (s *Service) commitTransactions(batch []observation) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	var traces, eventsToLock [][16]byte
	var projects []int64
	for _, p := range batch {
		if p.id != nil {
			eventsToLock = append(eventsToLock, *p.id)
		}
		for _, span := range p.spans {
			if len(traces) == 0 || traces[len(traces)-1] != span.TraceID {
				traces = append(traces, span.TraceID)
			}
		}
		if p.project.key != 0 {
			projects = append(projects, p.project.id)
		}
	}
	// An implicit transaction covers all statements. Lock in a stable order
	// across replicas. Each store sees prior inserts, including retries in
	// this batch and deliveries from before midnight.
	var writes pgx.Batch
	if len(projects) != 0 {
		writes.Queue(`select pg_advisory_xact_lock(551,n) from (
			select distinct hashint8(organization_id) n from projects where id=any($1) order by 1) ordered`, projects)
	}
	// Share the published writer's event locks. Bound the number of trace
	// locks even when a container includes thousands of unrelated traces.
	if len(eventsToLock) != 0 {
		writes.Queue(`select pg_advisory_xact_lock(550,n) from (
			select distinct uuid_hash(id) n from unnest($1::uuid[]) id order by 1) ordered`, eventsToLock)
	}
	writes.Queue(`select pg_advisory_xact_lock(552,n) from (
		select distinct (uuid_hash(id) & 2047) n from unnest($1::uuid[]) id order by 1) ordered`, traces)
	for i := 0; i < len(batch); {
		p := &batch[i]
		n := independentTransactions(batch[i:])
		p.queue(&writes, batch[i:i+n]).Query(func(rows pgx.Rows) error {
				p.refusal = nil
				if rows.Next() {
					var limit events.Limit
					limited := &transactionLimit{Limit: &limit}
					if err := rows.Scan(&limited.category, &limit.Scope, &limit.Resets, &limited.quantity); err != nil {
						return err
					}
					p.refusal = limited
				}
				return rows.Err()
			})
		for j := i; j < i+n; j++ {
			batch[j].queueDetection(&writes)
		}
		i += n
	}
	err := s.db.SendBatch(ctx, &writes).Close()
	if err != nil && len(batch) > 1 && ctx.Err() == nil {
		// A deleted key must not reject unrelated projects. After a timeout,
		// one at a time would only keep the next senders waiting longer.
		for i := range batch {
			s.commitTransactions(batch[i : i+1])
		}
		return
	}
	for _, p := range batch {
		if err != nil {
			p.result <- err
		} else if limit, ok := p.refusal.(*transactionLimit); ok && limit.category == "extracted" {
			s.outcomes.add(p.project.id, counts{refusedSpans: limit.quantity})
			p.result <- nil
		} else {
			p.result <- p.refusal
		}
	}
}

// Combine only unlimited transactions with distinct event and trace IDs.
// No member can affect another member's admission or duplicate decision.
// Keep retries, mixed traces and quota outcomes on the single-item path.
func independentTransactions(batch []observation) int {
	seenEvents, seenTraces := map[[16]byte]bool{}, map[[16]byte]bool{}
	count := 0
	for i, p := range batch {
		if p.id == nil || p.project.key != 0 || p.project.id != batch[0].project.id || seenEvents[*p.id] {
			return max(1, i)
		}
		trace := p.spans[0].TraceID
		count += len(p.spans)
		if seenTraces[trace] || count > 2048 {
			return max(1, i)
		}
		for _, span := range p.spans {
			if span.TraceID != trace {
				return max(1, i)
			}
		}
		seenEvents[*p.id], seenTraces[trace] = true, true
	}
	return len(batch)
}

// pgx sends these columns in binary. Avoid encoding IDs and timestamps as
// strings, and parsing every observation twice on the database CPU.
func (p *observation) queue(writes *pgx.Batch, batch []observation) *pgx.QueuedQuery {
	spans := p.spans
	if len(batch) > 1 {
		spans = nil
		for _, item := range batch {
			spans = append(spans, item.spans...)
		}
	}
	n := len(spans)
	trace := make([][16]byte, n)
	id, parent, segment, group := make([][]byte, n), make([][]byte, n), make([][]byte, n), make([][]byte, n)
	started, elapsed := make([]time.Time, n), make([]float64, n)
	op, category, status, description := make([]string, n), make([]string, n), make([]string, n), make([]string, n)
	var roots []int32
	var sampled []bool
	var event [][16]byte
	var name, method, environment, release, original []string
	for i, s := range spans {
		trace[i], id[i], parent[i], segment[i], group[i] = s.TraceID, s.SpanID, s.ParentID, s.SegmentID, s.Group
		started[i], elapsed[i] = s.Started, s.Duration
		op[i], category[i], status[i], description[i] = s.Op, s.Category, s.Status, s.Description
		if s.Name == "" {
			continue
		}
		roots = append(roots, int32(i+1))
		if p.id != nil {
			sampled = append(sampled, batch[len(event)].sampled)
			event = append(event, *batch[len(event)].id)
		} else {
			sampled = append(sampled, p.sampled)
			event = append(event, segmentEvent(s.Transaction))
		}
		name, method = append(name, s.Name), append(method, s.Method)
		environment, release = append(environment, s.Environment), append(release, s.Release)
		original = append(original, s.Status)
		if s.Status == "unknown" {
			status[i] = "ok"
		} else if s.Status != "ok" {
			status[i] = "error"
		}
	}
	const store = `select * from store_transaction_spans($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23`
	args := []any{p.project.id, p.project.key, p.id, trace, id, parent, segment, started, elapsed, op, category, status, description, group,
		roots, event, name, method, environment, release, original, len(batch) > 1, sampled}
	if p.detector == nil {
		return writes.Queue(store+")", args...)
	}
	return writes.Queue(store+",$24)", append(args,p.detector)...)
}

type transactionLimit struct {
	*events.Limit
	category string
	quantity int64
}

func (l *transactionLimit) Unwrap() error { return l.Limit }
