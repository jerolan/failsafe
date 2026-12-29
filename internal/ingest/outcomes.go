package ingest

import (
	"context"
	"log/slog"
	"sync"
	"time"
)

type bucket struct {
	project int64
	hour    time.Time
}

type counts struct {
	discarded, refused, filtered int64
	lost, denied, ignored       int64
	discardedSpans, refusedSpans, filteredSpans int64
}

type outcomes struct {
	sync.Mutex
	pending map[bucket]counts
	stop    chan struct{}
	done    chan struct{}
}

// Never make a sender wait for the database to record a rejection. Limit
// memory and the size of each flush even if every project sends bad data.
func (o *outcomes) record(project, discarded, refused, filtered int64) {
	o.add(project, counts{discarded: discarded, refused: refused, filtered: filtered})
}

func (o *outcomes) performance(project, lost, denied, ignored int64) {
	o.add(project, counts{lost: lost, denied: denied, ignored: ignored})
}

func (o *outcomes) add(project int64, delta counts) {
	if project == 0 || delta == (counts{}) {
		return
	}
	key := bucket{project, time.Now().UTC().Truncate(time.Hour)}
	o.Lock()
	defer o.Unlock()
	c, ok := o.pending[key]
	if !ok && len(o.pending) >= 4096 {
		return
	}
	c.discarded += delta.discarded
	c.refused += delta.refused
	c.filtered += delta.filtered
	c.lost += delta.lost
	c.denied += delta.denied
	c.ignored += delta.ignored
	c.discardedSpans += delta.discardedSpans
	c.refusedSpans += delta.refusedSpans
	c.filteredSpans += delta.filteredSpans
	o.pending[key] = c
}

func (s *Service) run() {
	defer close(s.outcomes.done)
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	for {
		select {
		case <-tick.C:
			s.flush()
		case <-s.outcomes.stop:
			s.flush()
			return
		}
	}
}

func (s *Service) Close() {
	close(s.outcomes.stop)
	<-s.outcomes.done
	<-s.drained
}

func (s *Service) flush() {
	o := &s.outcomes
	o.Lock()
	pending := o.pending
	o.pending = make(map[bucket]counts)
	o.Unlock()
	if len(pending) == 0 {
		return
	}
	var projects, discarded, refused, filtered []int64
	var lost, denied, ignored []int64
	var discardedSpans, refusedSpans, filteredSpans []int64
	var hours []time.Time
	for k, c := range pending {
		projects = append(projects, k.project)
		hours = append(hours, k.hour)
		discarded = append(discarded, c.discarded)
		refused = append(refused, c.refused)
		filtered = append(filtered, c.filtered)
		lost = append(lost, c.lost)
		denied = append(denied, c.denied)
		discardedSpans = append(discardedSpans, c.discardedSpans)
		refusedSpans = append(refusedSpans, c.refusedSpans)
		filteredSpans = append(filteredSpans, c.filteredSpans)
		ignored = append(ignored, c.ignored)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	// A failed commit may have reached PostgreSQL. Retrying could double it.
	_, err := s.db.Exec(ctx, `insert into ingestion_outcomes as o
		select p.id, n.hour, n.discarded, n.refused, n.filtered, n.lost, n.denied, n.ignored, n.discarded_spans, n.refused_spans, n.filtered_spans
		from unnest($1::bigint[], $2::timestamptz[], $3::bigint[], $4::bigint[], $5::bigint[], $6::bigint[], $7::bigint[], $8::bigint[], $9::bigint[], $10::bigint[], $11::bigint[])
			n(project, hour, discarded, refused, filtered, lost, denied, ignored, discarded_spans, refused_spans, filtered_spans)
		join active_projects p on p.id=n.project order by 1,2 for key share of p
		on conflict(project_id,bucket) do update set discarded=o.discarded+excluded.discarded, refused=o.refused+excluded.refused, filtered=o.filtered+excluded.filtered,
			discarded_transactions=o.discarded_transactions+excluded.discarded_transactions,
			refused_transactions=o.refused_transactions+excluded.refused_transactions,
			filtered_transactions=o.filtered_transactions+excluded.filtered_transactions,
			discarded_spans=o.discarded_spans+excluded.discarded_spans,
			refused_spans=o.refused_spans+excluded.refused_spans,
			filtered_spans=o.filtered_spans+excluded.filtered_spans`,
		projects, hours, discarded, refused, filtered, lost, denied, ignored, discardedSpans, refusedSpans, filteredSpans)
	if err != nil {
		slog.Warn("lost ingestion outcomes", "buckets", len(pending), "error", err)
	}
}
