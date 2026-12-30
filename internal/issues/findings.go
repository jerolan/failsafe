package issues

import (
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type queryFinding struct {
	Slug string `json:"slug"`
	Kind string `json:"kind"`
	Op string `json:"op"`
	Description string `json:"description"`
	Count int64 `json:"count"`
	Examples []string `json:"examples"`
}

func (s *Service) findings(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	rows, err := s.db.Query(ctx, `with visible as materialized (
		select id,slug from `+identity.Projects(ctx)+` where organization_id=$1 and ($2='' or slug=$2)
	), daily as (
		select f.* from finding_days f join visible p on p.id=f.project_id
		union all
		select day,project_id,kind,op,description,group_hash,count(*),(array_agg(distinct event_id order by event_id))[1:3]
		from query_findings f join visible p on p.id=f.project_id
		where not exists(select from finding_packs b where b.day=f.day)
		group by day,project_id,kind,op,description,group_hash
	), ranked as (
		select project_id,kind,op,description,group_hash,sum(occurrences)::bigint total
		from daily group by project_id,kind,op,description,group_hash
		order by total desc,project_id,kind,op,description,group_hash limit 100
	)
	select p.slug,a.kind,a.op,a.description,a.total,array(
		select replace(e.id::text,'-','') from daily d cross join lateral unnest(d.examples) e(id)
		where (d.project_id,d.kind,d.op,d.description,d.group_hash)=(a.project_id,a.kind,a.op,a.description,a.group_hash)
		and exists(select from transactions t where t.project_id=d.project_id and t.day=d.day and t.event_id=e.id)
		order by d.day desc,e.id limit 3)
	from ranked a join visible p on p.id=a.project_id order by a.total desc,p.slug,a.kind,a.op,a.description,a.group_hash`,
		identity.From(ctx).Organization.ID, r.URL.Query().Get("project"))
	if err != nil { return err }
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[queryFinding])
	if err != nil { return err }
	return httpapi.Write(w, http.StatusOK, items)
}

type findingDetail struct {
	Kind string `json:"kind"`
	Query string `json:"query"`
	Source string `json:"source"`
	Parent string `json:"parent"`
	Spans []string `json:"spans"`
	Count int `json:"count"`
	Duration float64 `json:"duration"`
}
