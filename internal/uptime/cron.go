package uptime

import (
	"context"
	"errors"
	"math"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"golang.org/x/text/unicode/norm"
	"github.com/jackc/pgx/v5"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/events"
)

type CheckIn struct {
	Slug string `json:"monitor_slug"`
	ID uuid.UUID `json:"check_in_id"`
	Status string `json:"status"`
	Environment string `json:"environment"`
	Duration *float64 `json:"duration"`
	Config *CronConfig `json:"monitor_config"`
}

func (msg *CheckIn) valid() bool {
	if len(msg.Slug) > 1024 { return false }
	var slug strings.Builder
	separator := false
	for _,r := range strings.ToLower(norm.NFKD.String(msg.Slug)) {
		switch {
		case r == '-' || r == ' ' || r >= '\t' && r <= '\r': separator = true
		case r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_':
			if separator && slug.Len() > 0 { slug.WriteByte('-') }
			separator = false
			slug.WriteRune(r)
		}
	}
	msg.Slug = strings.Trim(slug.String(),"-_")
	if len(msg.Slug)>50 { msg.Slug = strings.TrimRight(msg.Slug[:50],"-") }
	if msg.Environment == "" { msg.Environment = "production" }
	if d := msg.Duration; d != nil && (math.IsNaN(*d) || *d < 0 || *d > 2147483) { return false }
	return msg.Slug != "" && httpapi.IsText(msg.Slug) && utf8.RuneCountInString(msg.Slug) <= 50 &&
		httpapi.IsText(msg.Environment) && utf8.RuneCountInString(msg.Environment) <= 64 &&
		(msg.Status == "ok" || msg.Status == "error" || msg.Status == "in_progress") && (msg.Config == nil || msg.Config.valid())
}

type job struct {
	ID int64
	Config CronConfig
	Next time.Time
	Now time.Time
	Since time.Time
}

func lockJob(ctx context.Context, tx pgx.Tx, id int64) (job,error) {
	j := job{ID:id}
	err := tx.QueryRow(ctx, `select cron_config,cron_next,statement_timestamp(),
		case when observed_until<statement_timestamp()-interval '500 milliseconds' then statement_timestamp() else observed_since end
		from monitors cross join cron_clock where id=$1 and not cron_disabled for update of monitors`,id).Scan(&j.Config,&j.Next,&j.Now,&j.Since)
	return j,err
}

func (c CronConfig) arm(ctx context.Context, tx pgx.Tx, id int64, anchor time.Time) error {
	next := c.next(anchor)
	if next.IsZero() { return errors.New("invalid cron recurrence") }
	_,err := tx.Exec(ctx,`update monitors set cron_next=$2,cron_due=case when not cron_disabled then $3::timestamptz end where id=$1`,id,next,next.Add(time.Duration(c.Margin)*time.Minute))
	return err
}

// Serialize creation as well as settings changes. A project key can supply
// schedule fields only. Disabled and muted are management decisions.
func (msg CheckIn) configure(ctx context.Context, tx pgx.Tx, project int64, name string) (int64,error) {
	var org int64
	if err := tx.QueryRow(ctx,`select organization_id from active_projects where id=$1 for update`,project).Scan(&org); err != nil { return 0,err }
	var id int64
	var existing CronConfig
	var disabled bool
	var count int
	err := tx.QueryRow(ctx,`select m.id,m.cron_config,m.cron_disabled,count(*) over() from monitors m join project_environments e on e.id=m.environment_id
		where m.project_id=$1 and m.cron_slug=$2 order by (e.name=$3) desc,m.id limit 1`,project,msg.Slug,msg.Environment).Scan(&id,&existing,&disabled,&count)
	if err != nil && !errors.Is(err,pgx.ErrNoRows) { return 0,err }
	if name == "" && disabled { return 0,pgx.ErrNoRows }
	if count == 0 && msg.Config == nil { return 0,nil }
	if msg.Config == nil { msg.Config = &existing }
	var env int64
	if count >= 1000 {
		if err := tx.QueryRow(ctx,`select e.id from project_environments e join monitors m on m.environment_id=e.id where e.project_id=$1 and e.name=$2 and m.cron_slug=$3`,project,msg.Environment,msg.Slug).Scan(&env); err != nil { return 0,err }
	} else if err := tx.QueryRow(ctx,`insert into project_environments(project_id,name) values($1,$2) on conflict(project_id,name) do update set name=excluded.name returning id`,project,msg.Environment).Scan(&env); err != nil { return 0,err }
	var now time.Time
	if err := tx.QueryRow(ctx,`select statement_timestamp()`).Scan(&now); err != nil { return 0,err }
	if count > 0 {
		rows,err := tx.Query(ctx,`update monitors set cron_config=$3 where project_id=$1 and cron_slug=$2 and cron_config<>$3 returning id`,project,msg.Slug,msg.Config)
		if err != nil { return 0,err }
		ids,err := pgx.CollectRows(rows,pgx.RowTo[int64])
		if err != nil { return 0,err }
		for _,other := range ids { if err := msg.Config.arm(ctx,tx,other,now); err != nil { return 0,err } }
	}
	err = tx.QueryRow(ctx,`select id from monitors where project_id=$1 and cron_slug=$2 and environment_id=$3 for update`,project,msg.Slug,env).Scan(&id)
	if err == nil {
		if name != "" {
			_,err = tx.Exec(ctx,`update monitors set config=jsonb_set(config,'{name}',to_jsonb($2::text)) where id=$1 and config->>'name'<>$2`,id,name)
		}
		return id,err
	}
	if !errors.Is(err,pgx.ErrNoRows) { return 0,err }
	if name == "" { name = msg.Slug }
	err = tx.QueryRow(ctx,`insert into monitors(organization_id,project_id,environment_id,config,due,cron_slug,cron_config,cron_disabled)
		values($1,$2,$3,$4,'infinity',$5,$6,$7) returning id`,org,project,env,config{Name:name,Kind:"Cron"},msg.Slug,msg.Config,disabled).Scan(&id)
	if err != nil { return 0,err }
	return id,msg.Config.arm(ctx,tx,id,now)
}

func (s *Service) Report(ctx context.Context, project int64, msg CheckIn) error {
	if !msg.valid() { return nil }
	// An SDK may flush both messages concurrently. Give a racing first
	// configuration a short chance to commit without holding a connection.
	missing := errors.New("waiting for first cron configuration")
	store := func(tx pgx.Tx) error {
		id,err := msg.configure(ctx,tx,project,"")
		if err != nil { return err }
		if id == 0 {
			if msg.Config == nil && msg.ID != uuid.Nil && msg.Status != "in_progress" { return missing }
			return nil
		}
		var allowed bool
		err = tx.QueryRow(ctx,`update monitors set receipt_window=date_trunc('minute',statement_timestamp()),
			receipts=case when receipt_window=date_trunc('minute',statement_timestamp()) then receipts+1 else 1 end where id=$1 returning receipts<=6`,id).Scan(&allowed)
		if err != nil { return err }
		if !allowed { return pgx.ErrNoRows }
		j,err := lockJob(ctx,tx,id)
		if err != nil { return err }
		if err := s.expire(ctx,tx,j); err != nil { return err }
		var result *string
		var start time.Time
		var finished *time.Time
		var owner int64
		var key uuid.UUID
		err = tx.QueryRow(ctx,`select r.monitor_id,r.run_id,r.started,r.result,r.finished from cron_runs r join monitors m on m.id=r.monitor_id
			where m.project_id=$1 and m.cron_slug=$2 and (r.run_id=$3 or ($4 and r.monitor_id=$5 and r.deadline is not null)) order by started desc limit 1`,project,msg.Slug,msg.ID,msg.ID==uuid.Nil && msg.Status!="in_progress",id).Scan(&owner,&key,&start,&result,&finished)
		if errors.Is(err,pgx.ErrNoRows) {
			key,start = msg.ID,j.Now
			if key == uuid.Nil { key = uuid.New() }
			_,err = tx.Exec(ctx,`insert into cron_runs(monitor_id,run_id,started,deadline) values($1,$2,$3,$4)`,id,key,start,start.Add(time.Duration(j.Config.Runtime)*time.Minute))
			if err != nil { return err }
			if err := j.Config.arm(ctx,tx,id,start); err != nil { return err }
			if msg.Status == "in_progress" { return nil }
		} else if err != nil { return err
		} else if owner != id { return pgx.ErrNoRows
		} else if msg.Status == "in_progress" {
			_,err = tx.Exec(ctx,`update cron_runs set deadline=least(started+interval '7 days',$3) where monitor_id=$1 and run_id=$2 and deadline is not null`,id,key,j.Now.Add(time.Duration(j.Config.Runtime)*time.Minute))
			return err
		} else if result != nil && (*result != "Timed out" || j.Now.Sub(start)>7*24*time.Hour) { return nil }
		duration := int(j.Now.Sub(start).Milliseconds())
		if msg.Duration != nil { duration = int(*msg.Duration*1000) }
		if finished != nil {
			// A late finish supplies duration but the timeout remains a failure.
			_,err = tx.Exec(ctx,`update monitor_checks set duration_ms=$3 where monitor_id=$1 and started_at=$2 and duration_ms is null`,id,finished,duration)
			return err
		}
		reason := "Completed"
		if msg.Status == "error" { reason = "Job failed" }
		return s.outcome(ctx,tx,id,key,j.Now,reason,&duration,j.Config)
	}
	err := pgx.BeginFunc(ctx,s.DB,store)
	if err == missing {
		select {
		case <-ctx.Done(): return ctx.Err()
		case <-time.After(100*time.Millisecond): err = pgx.BeginFunc(ctx,s.DB,store)
		}
	}
	if errors.Is(err,pgx.ErrNoRows) || err == missing { return nil }
	return err
}

func (s *Service) outcome(ctx context.Context, tx pgx.Tx, id int64, key uuid.UUID, at time.Time, reason string, duration *int, c CronConfig) error {
	if key != uuid.Nil {
		if _,err := tx.Exec(ctx,`update cron_runs set deadline=null,result=$3,finished=$4 where monitor_id=$1 and run_id=$2`,id,key,reason,at); err != nil { return err }
	}
	if reason == "Observation interrupted" {
		_,err := tx.Exec(ctx,`insert into monitor_checks(monitor_id,started_at,reason) values($1,$2,$3)`,id,at,reason)
		return err
	}
	_,err := tx.Exec(ctx,`with tally as (
		select case when $3 then greatest(streak,0)+1 else least(streak,0)-1 end n from monitors where id=$1
	), state as (
		update monitors set streak=n,is_up=case when n >= $4 or n <= -$5::int then $3 else is_up end,
		last_change=case when (n >= $4 or n <= -$5::int) and is_up is distinct from $3 then $2 else last_change end
		from tally where id=$1 returning last_change
	) insert into monitor_checks(monitor_id,started_at,is_up,reason,duration_ms,is_change)
	select $1,$2,$3,$6,$7,coalesce(last_change=$2,false) from state`,id,at,reason=="Completed",c.Recovery,c.Failures,reason,duration)
	if err != nil { return err }
	// A recovery while muted still closes an existing incident. Muting
	// prevents the transition trigger from queuing a notification.
	if reason == "Completed" {
		var incident int64
		err := tx.QueryRow(ctx,`select incident from monitors where id=$1 and cron_muted and is_up and incident is not null`,id).Scan(&incident)
		if err == nil {
			if err := events.ResolveDowntime(ctx,tx,incident); err != nil { return err }
			_,err = tx.Exec(ctx,`update monitors set incident=null where id=$1`,id)
			return err
		}
		if !errors.Is(err,pgx.ErrNoRows) { return err }
	}
	return s.transitions(ctx,tx,id)
}

func (s *Service) expire(ctx context.Context, tx pgx.Tx, j job) error {
	rows,err := tx.Query(ctx,`select run_id,started,deadline from cron_runs where monitor_id=$1 and deadline<=$2 order by deadline`,j.ID,j.Now)
	if err != nil { return err }
	type timeout struct { ID uuid.UUID; Start,Due time.Time }
	runs,err := pgx.CollectRows(rows,pgx.RowToStructByPos[timeout])
	if err != nil { return err }
	for i,run := range runs {
		reason := "Timed out"
		if run.Start.Before(j.Since) {
			reason = "Observation interrupted"
			// An extended shutdown may have expired the original partition.
			run.Due = j.Now.Add(-time.Duration(len(runs)-i)*time.Microsecond)
		}
		if err := s.outcome(ctx,tx,j.ID,run.ID,run.Due,reason,nil,j.Config); err != nil { return err }
	}
	if j.Next.Add(time.Duration(j.Config.Margin)*time.Minute).After(j.Now) { return nil }
	reason,anchor := "Missed start",j.Next
	if j.Next.Before(j.Since) { reason,anchor = "Observation interrupted",j.Now.Add(-time.Duration(len(runs)+1)*time.Microsecond) }
	if err := s.outcome(ctx,tx,j.ID,uuid.Nil,anchor,reason,nil,j.Config); err != nil { return err }
	return j.Config.arm(ctx,tx,j.ID,anchor)
}

func (s *Service) sweepJobs(ctx context.Context) error {
	_,err := s.DB.Exec(ctx,`update cron_clock set observed_until=statement_timestamp(),
		observed_since=case when observed_until<statement_timestamp()-interval '500 milliseconds' then statement_timestamp() else observed_since end
		where observed_until<statement_timestamp()-interval '50 milliseconds'`)
	if err != nil { return err }
	return pgx.BeginFunc(ctx,s.DB,func(tx pgx.Tx) error {
		rows,err := tx.Query(ctx,`select m.id from monitors m join active_projects p on p.id=m.project_id where not m.cron_disabled and
			(m.cron_due<=now() or m.id in (select monitor_id from cron_runs where deadline<=now())) order by m.id limit 32 for update of m skip locked`)
		if err != nil { return err }
		ids,err := pgx.CollectRows(rows,pgx.RowTo[int64])
		if err != nil { return err }
		for _,id := range ids {
			j,err := lockJob(ctx,tx,id)
			if err != nil { return err }
			if err := s.expire(ctx,tx,j); err != nil { return err }
		}
		return nil
	})
}
