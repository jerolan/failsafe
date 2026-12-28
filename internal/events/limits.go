package events

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5"
)

// Limit is a refusal that committed with the rest of the batch.
type Limit struct {
	Scope  string
	Resets time.Time
}

func (l *Limit) Error() string { return l.Scope + " event limit reached" }

// Only configured senders need a round trip before grouping. Lock all
// organizations in order before touching counters. A separate statement
// gives the next writer a fresh snapshot after waiting for the commit.
func (s *Store) limited(ctx context.Context, batch []pending) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var projects []int64
		for i := range batch {
			batch[i].refusal = nil
			if batch[i].KeyID != 0 {
				projects = append(projects, batch[i].ProjectID)
			}
		}
		var checks pgx.Batch
		checks.Queue(`select pg_advisory_xact_lock(527, n) from (
			select distinct hashint8(organization_id) n from projects where id=any($1) order by 1
		) ordered`, projects)
		lockBatch(&checks, batch)
		// Reserve once per DSN, even in a burst. Positions refer to the
		// sorted batch, so PostgreSQL can skip individual retries.
		type group struct {
			project int64
			ids     [][16]byte
			since   []time.Time
			indices []int
		}
		groups := make(map[int64]*group)
		skip := make([]bool, len(batch))
		for i, p := range batch {
			if p.KeyID == 0 {
				continue
			}
			g := groups[p.KeyID]
			if g == nil {
				g = &group{project: p.ProjectID}
				groups[p.KeyID] = g
			}
			g.ids = append(g.ids, p.ID)
			g.since = append(g.since, p.Since)
			g.indices = append(g.indices, i)
		}
		for key, g := range groups {
			checks.Queue(`select * from admit_events($1,$2,$3,$4)`, g.project, key, g.ids, g.since).Query(func(rows pgx.Rows) error {
				for rows.Next() {
					var pos int
					var scope string
					var resets *time.Time
					if err := rows.Scan(&pos, &scope, &resets); err != nil {
						return err
					}
					i := g.indices[pos-1]
					skip[i] = true
					if resets != nil {
						batch[i].refusal = &Limit{scope, *resets}
					}
				}
				return rows.Err()
			})
		}
		if err := tx.SendBatch(ctx, &checks).Close(); err != nil {
			return err
		}
		var accepted []pending
		for i, omitted := range skip {
			if !omitted {
				accepted = append(accepted, batch[i])
			}
		}
		if len(accepted) == 0 {
			return nil
		}
		var writes pgx.Batch
		queueEvents(&writes, accepted)
		return tx.SendBatch(ctx, &writes).Close()
	})
}
