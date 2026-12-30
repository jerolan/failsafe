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

// Lock organizations in order before touching counters. Keep the ID locks
// across both batches so the duplicate decisions still apply at insert.
func (s *Store) write(ctx context.Context, batch []pending) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var projects []int64
		for i := range batch {
			batch[i].refusal = nil
			if batch[i].KeyID != 0 {
				projects = append(projects, batch[i].ProjectID)
			}
		}
		var checks pgx.Batch
		if len(projects) > 0 {
			checks.Queue(`select pg_advisory_xact_lock(527, n) from (
			select distinct hashint8(organization_id) n from projects where id=any($1) order by 1
		) ordered`, projects)
		}
		lockBatch(&checks, batch)
		duplicate := make([]bool, len(batch))
		s.lookup(&checks, batch, &duplicate)
		// Reserve once per DSN, even in a burst. Positions refer to the
		// sorted batch, so PostgreSQL can skip individual retries.
		type group struct {
			project int64
			positions []int64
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
			g.positions = append(g.positions, int64(i+1))
		}
		for key, g := range groups {
			checks.Queue(`select * from admit_fresh_events($1,$2,array(
				select pos from unnest($3::bigint[]) pos
				where not (current_setting('failsafe.duplicates')::boolean[])[pos] order by pos))`, g.project, key, g.positions).Query(func(rows pgx.Rows) error {
				for rows.Next() {
					var pos int
					var scope string
					var resets *time.Time
					if err := rows.Scan(&pos, &scope, &resets); err != nil {
						return err
					}
					i := pos-1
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
		accepted := make([]pending, 0, len(batch))
		for i, omitted := range skip {
			if !omitted && !(batch[i].KeyID != 0 && duplicate[i]) {
				duplicate[len(accepted)] = duplicate[i]
				accepted = append(accepted, batch[i])
			}
		}
		if len(accepted) == 0 {
			return nil
		}
		var writes pgx.Batch
		queueEvents(&writes, accepted, duplicate[:len(accepted)])
		return tx.SendBatch(ctx, &writes).Close()
	})
}
