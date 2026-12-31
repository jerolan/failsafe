package issues

import (
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type traceLink struct {
	Slug  string `json:"slug"`
	ID    string `json:"id"`
	Issue int64  `json:"issue,omitempty"`
	Title string `json:"title"`
}

// Recheck the live object: issue moves, deletions and partition drops can
// change the destination. OFFSET keeps the day on the outer side of the scan.
func (s *Service) traceLinks(r *http.Request, trace [16]byte, isError bool) ([]traceLink, error) {
	ctx := r.Context()
	lookup := `select 0 as issue,t.name as title from transactions t
		where (t.project_id,t.event_id,t.day,t.trace_id)=(l.project_id,l.event_id,l.day,l.trace_id)`
	if isError {
		lookup = `select i.id as issue,i.title from events e join issues i on i.id=e.issue_id
			where (e.project_id,e.event_id,e.day)=(l.project_id,l.event_id,l.day)
			and e.received_at=l.received_at and i.project_id=l.project_id and i.event_count>0`
	}
	rows, err := s.db.Query(ctx, `select p.slug,replace(l.event_id::text,'-',''),dest.issue,dest.title
		from trace_entries($2) l join `+identity.Projects(ctx)+` p on p.id=l.project_id
		cross join lateral (`+lookup+` offset 0) dest
		where p.organization_id=$1 and l.is_error=$3
		order by l.project_id,l.day,l.event_id limit 101`, identity.From(ctx).Organization.ID, trace, isError)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[traceLink])
}

type waterfallSpan struct {
	ID          string  `json:"id"`
	Parent      string  `json:"parent"`
	Op          string  `json:"op"`
	Description string  `json:"description"`
	Status      string  `json:"status"`
	Start       float64 `json:"start"`
	Duration    float64 `json:"duration"`
}

func (s *Service) waterfall(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	var event pgtype.UUID
	if event.Scan(r.PathValue("transaction")) != nil || !event.Valid {
		return httpapi.ErrNotFound
	}
	var project int64
	var trace pgtype.UUID
	var root waterfallSpan
	var started time.Time
	var name, environment string
	err := s.db.QueryRow(ctx, `select p.id,p.name,t.trace_id,encode(t.span_id,'hex'),t.op,t.name,t.status,t.duration,t.started_at,t.environment
		from `+identity.Projects(ctx)+` p cross join lateral (
			select day from transaction_receipts where project_id=p.id and event_id=$3
			union select day from transaction_backfill
		) d cross join lateral (select * from transactions where project_id=p.id and event_id=$3 and day=d.day offset 0) t
		where p.organization_id=$1 and p.slug=$2`, identity.From(ctx).Organization.ID, r.PathValue("slug"), event).
		Scan(&project, &name, &trace, &root.ID, &root.Op, &root.Description, &root.Status, &root.Duration, &started, &environment)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	rows, err := s.db.Query(ctx, `select encode(s.span_id,'hex'),coalesce(encode(s.parent_span_id,'hex'),''),s.op,s.description,s.status,
		extract(epoch from s.started_at-$4::timestamptz)::float8*1000,s.duration
		from span_days d cross join lateral (select * from spans where project_id=$1 and trace_id=$2
			and day=d.day and segment_id=decode($3,'hex') and span_id<>segment_id offset 0) s
		where d.project_id=$1 and d.trace_id=$2 order by s.started_at,s.span_id limit 20001`, project, trace, root.ID, started)
	if err != nil {
		return err
	}
	spans, err := pgx.CollectRows(rows, pgx.RowToStructByPos[waterfallSpan])
	if err != nil {
		return err
	}
	rows, err = s.db.Query(ctx, `select kind,encode(query_id,'hex'),encode(source_id,'hex'),encode(parent_id,'hex'),
		array(select encode(substr(offenders,i,8),'hex') from generate_series(1,length(offenders),8) i),repetitions,elapsed
		from query_findings where project_id=$1 and event_id=$2 order by kind,query_id`,project,event)
	if err != nil { return err }
	findings, err := pgx.CollectRows(rows, pgx.RowToStructByPos[findingDetail])
	if err != nil { return err }
	links, err := s.traceLinks(r, trace.Bytes, true)
	if err != nil {
		return err
	}
	return httpapi.Write(w, 200, map[string]any{
		"root": root, "findings": findings, "started": started, "project": name, "environment": environment,
		"trace": strings.ReplaceAll(trace.String(), "-", ""), "errors": links,
		"spans": spans[:min(len(spans), 20000)], "truncated": len(spans) > 20000,
	})
}

type tracePart struct {
	waterfallSpan
	Project string `json:"project"`
	Slug    string `json:"slug"`
	Event   string `json:"event,omitempty"`
	Issue   int64  `json:"issue,omitempty"`
}

func (s *Service) trace(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	var trace pgtype.UUID
	if trace.Scan(r.PathValue("trace")) != nil || !trace.Valid {
		return httpapi.ErrNotFound
	}
	// Match transaction roots within their own project. Either side can be
	// absent: older transactions have no spans, and spans can stream alone.
	rows, err := s.db.Query(ctx, `with visible as materialized (
		select id,name,slug from `+identity.Projects(ctx)+` where organization_id=$1
	), links as materialized (
		select l.* from trace_entries($2) l join visible p on p.id=l.project_id
	), tx as (
		select t.* from links l cross join lateral (select * from transactions
			where (project_id,trace_id,day,event_id)=(l.project_id,l.trace_id,l.day,l.event_id) offset 0) t
		where not l.is_error
	), recorded as (
		select s.* from visible p join span_days d on d.project_id=p.id
		cross join lateral (select * from spans where (project_id,trace_id,day)=(d.project_id,d.trace_id,d.day) offset 0) s
		where d.trace_id=$2
	), parts as materialized (
		select project_id,encode(span_id,'hex') id,coalesce(encode(t.parent_span_id,'hex'),encode(s.parent_span_id,'hex'),'') parent,
			coalesce(t.op,s.op) op,coalesce(t.name,s.description) description,coalesce(t.status,s.status) status,
			coalesce(t.started_at,s.started_at) started,coalesce(t.duration,s.duration) duration,t.event_id,0::bigint issue
		from tx t full join recorded s using(project_id,span_id)
		union all
		select l.project_id,'','','Error',e.title,'error',l.event_time,0,l.event_id,e.id
		from links l cross join lateral (select i.id,i.title from events e join issues i on i.id=e.issue_id
			where (e.project_id,e.event_id,e.day,e.received_at)=(l.project_id,l.event_id,l.day,l.received_at)
			and i.project_id=l.project_id and i.event_count>0 offset 0) e where l.is_error
	) select a.id,parent,op,description,status,started,duration,p.name,p.slug,coalesce(replace(event_id::text,'-',''),''),issue
	from parts a join visible p on p.id=a.project_id order by started,p.id,a.id,event_id limit 20001`, identity.From(ctx).Organization.ID, trace)
	if err != nil {
		return err
	}
	var first time.Time
	parts, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (tracePart, error) {
		var p tracePart
		var at time.Time
		err := row.Scan(&p.ID, &p.Parent, &p.Op, &p.Description, &p.Status, &at, &p.Duration, &p.Project, &p.Slug, &p.Event, &p.Issue)
		if first.IsZero() {
			first = at
		}
		p.Start = float64(at.Sub(first)) / float64(time.Millisecond)
		return p, err
	})
	if err != nil {
		return err
	}
	if len(parts) == 0 {
		// SDKs propagate trace IDs even when no transaction was sampled.
		var ns int64
		err := s.db.QueryRow(ctx, `select l.event_ns from `+identity.Projects(ctx)+` p cross join lateral (
			select event_ns from logs where project_id=p.id and trace=$2 order by event_ns limit 1
		) l where p.organization_id=$1 order by l.event_ns limit 1`, identity.From(ctx).Organization.ID, trace).Scan(&ns)
		if err == pgx.ErrNoRows {
			return httpapi.ErrNotFound
		}
		if err != nil {
			return err
		}
		return httpapi.Write(w, 200, map[string]any{
			"started": time.Unix(0, ns), "parts": []tracePart{}, "truncated": false, "partial": false,
		})
	}
	// Never use inaccessible rows for the time axis, ordering or limit.
	var partial bool
	if !identity.From(ctx).Global() {
		err = s.db.QueryRow(ctx, `select exists(select from active_projects p where p.organization_id=$1
			and p.id not in (select id from `+identity.Projects(ctx)+`)
			and (exists(select from span_days where project_id=p.id and trace_id=$2)
			or p.id in (select project_id from trace_entries($2))))`, identity.From(ctx).Organization.ID, trace).Scan(&partial)
		if err != nil {
			return err
		}
	}
	return httpapi.Write(w, 200, map[string]any{
		"started": first, "parts": parts[:min(len(parts), 20000)], "truncated": len(parts) > 20000, "partial": partial,
	})
}
