package projects

import (
	"encoding/json"
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

func (s *Service) limits(w http.ResponseWriter, r *http.Request) error {
	var body json.RawMessage
	err := s.db.QueryRow(r.Context(), `with month as (
		select date_trunc('month',now(),'UTC') as start
	), totals as (
		select p.*,coalesce(u.used,0) as used,coalesce(u.refused,0) as refused
		from `+identity.Projects(r.Context())+` p cross join month left join quota_usage u on u.project_id=p.id and u.period=month.start
		where p.organization_id=$1
	)
	select jsonb_build_object('monthly',o.monthly_events,'monthlyLogs',o.monthly_logs,'monthlyLogBytes',o.monthly_log_bytes,'used',coalesce((
		select sum(used) from quota_usage where organization_id=$1 and ($2 or project_id in (select id from totals)) and period=month.start),0),
		'refused',coalesce((select sum(org_refused) from quota_usage where organization_id=$1 and ($2 or project_id in (select id from totals)) and period=month.start),0),
		'resets',((month.start at time zone 'UTC') + interval '1 month') at time zone 'UTC',
		'projects',coalesce(jsonb_agg(jsonb_build_object('slug',t.slug,'name',t.name,'share',t.quota_share,
		'logs',(select jsonb_build_object('items',p.logs_per_minute,'bytes',p.log_bytes_per_minute,
			'accepted',coalesce(l.accepted,0),'acceptedBytes',coalesce(l.bytes,0),'invalid',coalesce(l.invalid,0),
			'filtered',coalesce(l.filtered,0),'refused',coalesce(l.refused,0),'refusedBytes',coalesce(l.refused_bytes,0),
			'discarded',coalesce(l.discarded,0),'discardedBytes',coalesce(l.discarded_bytes,0))
			from projects p left join log_usage l on l.project_id=p.id and l.month=(month.start at time zone 'UTC')::date where p.id=t.id),
		'used',t.used,'refused',t.refused,'keys',coalesce((
			select jsonb_agg(jsonb_build_object('id',replace(k.public_key::text,'-',''),'name',k.label,'rateLimit',k.rate_limit,
			'used',case when k.window_start=starts then k.window_used else 0 end,
			'refused',case when k.window_start=starts then k.window_refused else 0 end,
			'resets',starts+(k.rate_limit->>'window')::integer*interval '1 second') order by k.id)
			from project_keys k cross join lateral (select dsn_start($1,(k.rate_limit->>'window')::integer) starts) d
			where k.project_id=t.id and k.public_key is not null
		),'[]')) order by t.slug) filter(where t.id is not null),'[]'))
	from organizations o cross join month left join totals t on true where o.id=$1 group by o.id,month.start`,
		identity.From(r.Context()).Organization.ID, identity.From(r.Context()).Global()).Scan(&body)
	if err != nil {
		return err
	}
	return httpapi.Write(w, 200, body)
}

func (s *Service) setLimits(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	member := identity.From(ctx)
	if !member.Global() {
		return httpapi.Fail(403, "Only a manager can change quotas with closed membership.")
	}
	var in struct {
		Monthly *int64
		Shares  map[string]*int
	}
	if err := httpapi.Read(w, r, &in); err != nil {
		return err
	}
	if in.Monthly != nil && (*in.Monthly < 0 || *in.Monthly > 9007199254740991) {
		return httpapi.Invalid("monthly", "Enter a nonnegative whole number up to 9007199254740991")
	}
	org := member.Organization.ID
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(527,hashint8($1))`, org); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(551,hashint8($1))`, org); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `update organizations set monthly_events=$2 where id=$1`, org, in.Monthly); err != nil {
			return err
		}
		for slug, share := range in.Shares {
			if share != nil && (*share < 0 || *share > 100) {
				return httpapi.Invalid("shares", "Enter a project share from 0 to 100 percent")
			}
			tag, err := tx.Exec(ctx, `update active_projects set quota_share=$3 where organization_id=$1 and slug=$2`, org, slug, share)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return httpapi.ErrNotFound
			}
		}
		var allocated int64
		if err := tx.QueryRow(ctx, `select coalesce(sum(quota_share),0) from active_projects where organization_id=$1`, org).Scan(&allocated); err != nil {
			return err
		}
		if allocated > 100 {
			return httpapi.Invalid("shares", "Project shares cannot add up to more than 100 percent")
		}
		if in.Monthly == nil {
			_, err := tx.Exec(ctx, `delete from transaction_quota where organization_id=$1 and project_id in (select id from active_projects where organization_id=$1)`, org)
			if err != nil {
				return err
			}
		} else {
			_, err := tx.Exec(ctx, `insert into transaction_quota(organization_id,project_id,period,used)
			select p.organization_id,p.id,date_trunc('month',now(),'UTC'),(select count(*) from transactions where project_id=p.id and day >= date_trunc('month',now() at time zone 'UTC')::date)
			from active_projects p where p.organization_id=$1 and not exists (select from transaction_quota where project_id=p.id)`, org)
			if err != nil {
				return err
			}
		}
		if in.Monthly == nil {
			_, err := tx.Exec(ctx, `delete from span_quota where organization_id=$1 and project_id in (select id from active_projects where organization_id=$1)`, org)
			if err != nil {
				return err
			}
		} else {
			_, err := tx.Exec(ctx, `insert into span_quota(organization_id,project_id,period,used)
			select p.organization_id,p.id,date_trunc('month',now(),'UTC'),(select count(*) from spans where project_id=p.id and day >= date_trunc('month',now() at time zone 'UTC')::date)
			from active_projects p where p.organization_id=$1 and not exists (select from span_quota where project_id=p.id)`, org)
			if err != nil {
				return err
			}
		}
		if in.Monthly == nil {
			_, err := tx.Exec(ctx, `delete from quota_usage where organization_id=$1 and project_id in (select id from active_projects where organization_id=$1)`, org)
			return err
		}
		_, err := tx.Exec(ctx, `insert into quota_usage(organization_id,project_id,period,used)
			select p.organization_id,p.id,date_trunc('month',now(),'UTC'),(select count(*) from events where project_id=p.id and day >= date_trunc('month',now() at time zone 'UTC')::date)
			from active_projects p where p.organization_id=$1 and not exists (select from quota_usage where project_id=p.id)`, org)
		return err
	})
	if err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}

type logBudget struct {
	Items *int64
	Bytes *int64
}

type logLimits struct {
	Monthly  logBudget
	Projects map[string]logBudget
}

func (b logBudget) valid() bool {
	for _, value := range []*int64{b.Items, b.Bytes} {
		if value != nil && (*value < 0 || *value > 9007199254740991) {
			return false
		}
	}
	return true
}

func (s *Service) setLogLimits(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	member := identity.From(ctx)
	if !member.Global() {
		return httpapi.Fail(403, "Only a manager can change quotas with closed membership.")
	}
	var in logLimits
	if err := httpapi.Read(w, r, &in); err != nil {
		return err
	}
	org := member.Organization.ID
	invalid := httpapi.Invalid("logs", "Enter a nonnegative whole number up to 9007199254740991")
	if !in.Monthly.valid() {
		return invalid
	}
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(560,hashint8($1))`, org); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `update organizations set monthly_logs=$2,monthly_log_bytes=$3 where id=$1`, org, in.Monthly.Items, in.Monthly.Bytes); err != nil {
			return err
		}
		for slug, budget := range in.Projects {
			if !budget.valid() {
				return invalid
			}
			tag, err := tx.Exec(ctx, `update projects set logs_per_minute=$3,log_bytes_per_minute=$4 where organization_id=$1 and slug=$2 and deleting_at is null`, org, slug, budget.Items, budget.Bytes)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return httpapi.ErrNotFound
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}
