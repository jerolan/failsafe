package uptime

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

func (s *Service) rotate(ctx context.Context, tx pgx.Tx, id int64) (json.RawMessage, error) {
	secret := uuid.NewString()
	digest := sha256.Sum256([]byte(secret))
	tag, err := tx.Exec(ctx, `update monitors set heartbeat_digest=$2 where id=$1 and heartbeat_due is not null`, id, digest[:])
	if err != nil {
		return nil, err
	}
	if tag.RowsAffected() == 0 {
		return nil, httpapi.ErrNotFound
	}
	path := "/api/0/organizations/" + identity.From(ctx).Organization.Slug + "/heartbeat_check/" + secret + "/"
	return json.Marshal(map[string]string{"heartbeatEndpoint": s.BaseURL + path})
}

const eligible = ` from monitors m join organizations o on o.id=m.organization_id
	where m.heartbeat_due is not null and o.delete_after is null and
	(m.project_id is null or exists(select from active_projects p where p.id=m.project_id))`

func (s *Service) receive(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Referrer-Policy", "no-referrer")
	secret := r.PathValue("secret")
	r.URL.Path = "/heartbeat_check/"
	if len(secret) != 36 || !httpapi.IsText(r.PathValue("org")) {
		return httpapi.ErrNotFound
	}
	digest := sha256.Sum256([]byte(secret))
	ctx := r.Context()
	var at time.Time
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		var id int64
		if err := tx.QueryRow(ctx, `select m.id`+eligible+` and o.slug=$1 and m.heartbeat_digest=$2 for update of m`, r.PathValue("org"), digest[:]).Scan(&id); err != nil {
			return err
		}
		var allowed bool
		err := tx.QueryRow(ctx, `update monitors set
			receipts=case when receipt_window>statement_timestamp() then receipts+1 else 1 end,
			receipt_window=case when receipt_window>statement_timestamp() then receipt_window else statement_timestamp()+interval '10 seconds' end
			where id=$1 returning receipts<=12`, id).Scan(&allowed)
		if err != nil {
			return err
		}
		if !allowed {
			return httpapi.Fail(429, "Too many heartbeats")
		}
		at, err = s.advance(ctx, tx, id, true)
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	return httpapi.Write(w, 200, map[string]any{"start_check": at, "is_up": true, "reason": nil})
}

// Keep observation independent of outbound capacity. Replicas share a clock;
// five missed ticks end a continuous period of coverage.
func (s *Service) watchHeartbeats(ctx context.Context) {
	tick := time.NewTicker(100 * time.Millisecond)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			if err := s.sweep(ctx); err != nil && ctx.Err() == nil {
				slog.Warn("cannot check heartbeat deadlines")
			}
		}
	}
}

func (s *Service) sweep(ctx context.Context) error {
	_, err := s.DB.Exec(ctx, `update heartbeat_clock set observed_until=statement_timestamp(),
		observed_since=case when observed_until<statement_timestamp()-interval '500 milliseconds' then statement_timestamp() else observed_since end
		where observed_until<statement_timestamp()-interval '50 milliseconds'`)
	if err != nil {
		return err
	}
	return pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `select m.id`+eligible+` and m.heartbeat_due<=now() order by m.heartbeat_due,m.id limit 32 for update of m skip locked`)
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			return err
		}
		for _, id := range ids {
			if _, err := s.advance(ctx, tx, id, false); err != nil {
				return err
			}
		}
		return nil
	})
}

// Both callers hold the monitor lock before reading database time. A receipt
// at or after a deadline closes every elapsed slot before starting a new one.
func (s *Service) advance(ctx context.Context, tx pgx.Tx, id int64, receipt bool) (time.Time, error) {
	var now, due, since time.Time
	var c config
	err := tx.QueryRow(ctx, `select statement_timestamp(),heartbeat_due,config,
		case when observed_until<statement_timestamp()-interval '500 milliseconds' then statement_timestamp() else observed_since end
		from monitors cross join heartbeat_clock where id=$1`, id).Scan(&now, &due, &c, &since)
	if err != nil {
		return now, err
	}
	period := time.Duration(c.Interval) * time.Second
	// Collapse an extended outage to its last blind deadline. Never insert
	// into expired partitions or synthesize failures for unobserved time.
	if due.Before(since) {
		due = due.Add(since.Sub(due) / period * period)
		if now.Sub(due) >= period {
			due = due.Add(period)
		}
	}
	for !due.After(now) {
		if due.Add(-period).Before(since) {
			_, err = tx.Exec(ctx, `insert into monitor_checks(monitor_id,started_at,reason) values($1,$2,'Observation interrupted')`, id, due)
		} else {
			err = s.recordHeartbeat(ctx, tx, id, due, false, c)
		}
		if err != nil {
			return now, err
		}
		if due.Equal(now) {
			now = now.Add(time.Microsecond)
		}
		due = due.Add(period)
	}
	if receipt {
		if err := s.recordHeartbeat(ctx, tx, id, now, true, c); err != nil {
			return now, err
		}
		due = now.Add(period)
	}
	_, err = tx.Exec(ctx, `update monitors set heartbeat_due=$2,last_receipt=case when $3 then $4 else last_receipt end where id=$1`, id, due, receipt, now)
	return now, err
}

func (s *Service) recordHeartbeat(ctx context.Context, tx pgx.Tx, id int64, at time.Time, up bool, c config) error {
	_, err := tx.Exec(ctx, `with result as (
		select case when $3 then least(100,greatest(streak,0)+1) else greatest(-100,least(streak,0)-1) end n from monitors where id=$1
	), state as (
		update monitors m set streak=n,
			is_up=case when n >= $4 or n <= -$5::int then $3 else is_up end,
			last_change=case when (n >= $4 or n <= -$5::int) and is_up is distinct from $3 then $2 else last_change end
		from result where m.id=$1 returning last_change
	) insert into monitor_checks(monitor_id,started_at,is_up,reason,is_change)
	select $1,$2,$3,case when $3 then 'Heartbeat received' else 'Missed heartbeat' end,coalesce(last_change=$2,false) from state`, id, at, up, c.Recovery, c.Failures)
	if err != nil {
		return err
	}
	return s.transitions(ctx, tx, id)
}
