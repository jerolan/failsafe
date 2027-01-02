package uptime

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

type run struct {
	ID      int64
	Started time.Time
	Config  config
}

// Reserve capacity across replicas under a short transaction lock. A committed
// unknown result consumes the slot even if we die before sending the request.
// Never hold a pool connection while waiting for the target.
func (s *Service) claim(ctx context.Context, limit int) ([]run, error) {
	var jobs []run
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		var locked bool
		if err := tx.QueryRow(ctx, `select pg_try_advisory_xact_lock(564,61)`).Scan(&locked); err != nil || !locked {
			return err
		}
		rows, err := tx.Query(ctx, `with ready as (
			select m.id,make_interval(secs=>(config->>'interval')::int) period
			from monitors m join organizations o on o.id=m.organization_id
			where m.due<=now() and o.delete_after is null and
			(m.claim is null or m.claim+make_interval(secs=>coalesce((config->>'timeout')::int,5)+1)<=now()) and
			(m.project_id is null or exists (select from active_projects p where p.id=m.project_id))
			order by m.due,m.id limit least($1::int,greatest(0,32-(select count(*) from monitors where claim is not null
				and claim+make_interval(secs=>coalesce((config->>'timeout')::int,5)+1)>now())))
			for update of m skip locked
		), claimed as (
			update monitors m set claim=now(),due=date_bin(r.period,now(),m.due)+r.period
			from ready r where m.id=r.id returning m.id,m.claim,m.config
		), recorded as (
			insert into monitor_checks(monitor_id,started_at) select id,claim from claimed
		) select * from claimed`, limit)
		if err != nil {
			return err
		}
		jobs, err = pgx.CollectRows(rows, pgx.RowToStructByPos[run])
		return err
	})
	return jobs, err
}

func (s *Service) Run(ctx context.Context) {
	var workers sync.WaitGroup
	defer workers.Wait()
	workers.Go(func() { s.watchHeartbeats(ctx) })
	workers.Go(func() {
		clock := time.NewTicker(100*time.Millisecond)
		defer clock.Stop()
		for {
			select {
			case <-ctx.Done(): return
			case <-clock.C:
				if err := s.sweepJobs(ctx); err != nil && ctx.Err() == nil { slog.Warn("cannot check job deadlines", "error", err) }
			}
		}
	})
	busy := make(chan struct{}, 8)
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
		if len(busy) == cap(busy) {
			continue
		}
		start := time.Now()
		jobs, err := s.claim(ctx, cap(busy)-len(busy))
		if err != nil {
			slog.Warn("cannot claim uptime checks")
			continue
		}
		for _, job := range jobs {
			busy <- struct{}{}
			workers.Go(func() {
				defer func() { <-busy }()
				if time.Since(start) > time.Second {
					return
				}
				begin := time.Now()
				reason := s.check(ctx, job.Config)
				if ctx.Err() == nil && s.finish(ctx, job, reason, time.Since(begin)) != nil {
					slog.Warn("cannot record uptime check", "monitor", job.ID)
				}
			})
		}
	}
}

// Signed streaks reset on an opposite result. Unknown checks leave them alone.
// A replacement claim, edit or deletion invalidates both writes together.
func (s *Service) finish(ctx context.Context, job run, reason string, elapsed time.Duration) error {
	// PostgreSQL can finish a blocked statement after a client dies. Require
	// the worker to send a separate COMMIT after the update returns.
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		var changed bool
		err := tx.QueryRow(ctx, `with result as (
		select id,case when $3 then least(100,greatest(streak,0)+1) else greatest(-100,least(streak,0)-1) end n,
			make_interval(secs=>$6::int) period
		from monitors where id=$1 and claim=$2 and claim+make_interval(secs=>$7::int)>clock_timestamp() for update
	), state as (
		update monitors m set claim=null,streak=r.n,
			due=date_bin(r.period,clock_timestamp(),m.due)+r.period,
			is_up=case when r.n >= $4 or r.n <= -$5::int then $3 else m.is_up end,
			last_change=case when (r.n >= $4 or r.n <= -$5::int) and m.is_up is distinct from $3 then $2 else last_change end
		from result r where m.id=r.id returning m.id,m.last_change
	) update monitor_checks c set duration_ms=$8,is_up=$3,reason=nullif($9,''),is_change=coalesce(s.last_change=$2,false)
	from state s where c.monitor_id=s.id and c.started_at=$2 returning c.is_change`, job.ID, job.Started, reason == "", job.Config.Recovery, job.Config.Failures, job.Config.Interval, int(job.Config.timeout()/time.Second)+1, elapsed.Milliseconds(), reason).Scan(&changed)
		if err == pgx.ErrNoRows {
			return nil
		}
		if err != nil || !changed {
			return err
		}
		return s.transitions(ctx, tx, job.ID)
	})
}
