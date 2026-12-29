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
		from trace_links l join `+identity.Projects(ctx)+` p on p.id=l.project_id
		cross join lateral (`+lookup+` offset 0) dest
		where p.organization_id=$1 and l.trace_id=$2 and l.is_error=$3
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
	links, err := s.traceLinks(r, trace.Bytes, true)
	if err != nil {
		return err
	}
	return httpapi.Write(w, 200, map[string]any{
		"root": root, "started": started, "project": name, "environment": environment,
		"trace": strings.ReplaceAll(trace.String(), "-", ""), "errors": links,
		"spans": spans[:min(len(spans), 20000)], "truncated": len(spans) > 20000,
	})
}
