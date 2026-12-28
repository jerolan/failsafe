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

type counts struct{ discarded, refused, filtered int64 }

type outcomes struct {
	sync.Mutex
	pending map[bucket]counts
	stop    chan struct{}
	done    chan struct{}
}

// Never make a sender wait for the database to record a rejection. Limit
// memory and the size of each flush even if every project sends bad data.
func (o *outcomes) record(project, discarded, refused, filtered int64) {
	if project == 0 || discarded+refused+filtered == 0 {
		return
	}
	key := bucket{project, time.Now().UTC().Truncate(time.Hour)}
	o.Lock()
	defer o.Unlock()
	c, ok := o.pending[key]
	if !ok && len(o.pending) >= 4096 {
		return
	}
	c.discarded += discarded
	c.refused += refused
	c.filtered += filtered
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
	var hours []time.Time
	for k, c := range pending {
		projects = append(projects, k.project)
		hours = append(hours, k.hour)
		discarded = append(discarded, c.discarded)
		refused = append(refused, c.refused)
		filtered = append(filtered, c.filtered)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	// A failed commit may have reached PostgreSQL. Retrying could double it.
	_, err := s.db.Exec(ctx, `insert into ingestion_outcomes as o
		select p.id, n.hour, n.discarded, n.refused, n.filtered
		from unnest($1::bigint[], $2::timestamptz[], $3::bigint[], $4::bigint[], $5::bigint[]) n(project, hour, discarded, refused, filtered)
		join active_projects p on p.id=n.project order by 1,2 for key share of p
		on conflict(project_id,bucket) do update set discarded=o.discarded+excluded.discarded, refused=o.refused+excluded.refused, filtered=o.filtered+excluded.filtered`,
		projects, hours, discarded, refused, filtered)
	if err != nil {
		slog.Warn("lost ingestion outcomes", "buckets", len(pending), "error", err)
	}
}
