package ingest

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/events"
)

type observation struct {
	project destination
	id      [16]byte
	data    events.Transaction
	result  chan error
	refusal error
}

func (s *Service) transaction(ctx context.Context, project destination, data []byte, envelope string) (string, error) {
	t, ok := events.ReadTransaction(data, project.rules)
	if !ok {
		return "", errEvent
	}
	if project.rules.FilterHealthChecks && t.HealthCheck() {
		s.outcomes.performance(project.id, 0, 0, 1)
		return envelope, nil
	}
	id, ok := parseID(t.EventID)
	if !ok {
		id, ok = parseID(envelope)
	}
	if !ok {
		// Older clients can omit the event ID. A root span still identifies
		// the same operation on every delivery.
		digest := sha256.Sum256(append(t.TraceID[:], t.SpanID...))
		copy(id[:], digest[:])
	}
	p := observation{project: project, id: id, data: t, result: make(chan error, 1)}
	select {
	case s.queue <- p:
	case <-ctx.Done():
		return "", ctx.Err()
	case <-s.outcomes.stop:
		return "", events.ErrStopped
	}
	select {
	case err := <-p.result:
		return hex.EncodeToString(id[:]), err
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

// A busy disk makes a commit per observation too slow. Drain only senders
// already waiting, independently of the error queue and its connections.
func (s *Service) writeTransactions() {
	defer close(s.drained)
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
		s.commitTransactions(batch)
	}
}

func (s *Service) commitTransactions(batch []observation) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	var ids [][16]byte
	var projects []int64
	for _, p := range batch {
		ids = append(ids, p.id)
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
	writes.Queue(`select pg_advisory_xact_lock(550,n) from (
		select distinct uuid_hash(id) n from unnest($1::uuid[]) id order by 1) ordered`, ids)
	for i := range batch {
		p := &batch[i]
		t := p.data
		writes.Queue(`select * from store_transaction($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
			p.project.id, p.project.key, p.id, t.TraceID, t.SpanID, t.ParentID, t.Started, t.Duration, t.Name, t.Op,
			t.Method, t.Status, t.Environment, t.Release).Query(func(rows pgx.Rows) error {
				p.refusal = nil
				if rows.Next() {
					var limit events.Limit
					if err := rows.Scan(&limit.Scope, &limit.Resets); err != nil {
						return err
					}
					p.refusal = &transactionLimit{&limit}
				}
				return rows.Err()
			})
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
		} else {
			p.result <- p.refusal
		}
	}
}

type transactionLimit struct{ *events.Limit }

func (l *transactionLimit) Unwrap() error { return l.Limit }
