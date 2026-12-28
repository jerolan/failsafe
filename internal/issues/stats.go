package issues

import (
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type series map[string][][2]int64

func window(r *http.Request) (string, int, time.Duration, error) {
	switch r.URL.Query().Get("statsPeriod") {
	case "", "24h":
		return "24h", 24, time.Hour, nil
	case "14d":
		return "14d", 14, 24 * time.Hour, nil
	default:
		return "", 0, 0, httpapi.Invalid("statsPeriod", "Choose 24h or 14d")
	}
}

// Read only the authorized page. A pending merge has already added the
// source to the total; a split transfers ownership one batch at a time.
func (s *Service) trends(r *http.Request, issues []Issue) error {
	period, n, step, err := window(r)
	if err != nil || len(issues) == 0 {
		return err
	}
	start := time.Now().UTC().Truncate(step).Add(-time.Duration(n-1) * step)
	ids := make([]int64, len(issues))
	byID := make(map[int64][][2]int64)
	for i := range issues {
		points := make([][2]int64, n)
		for j := range points {
			points[j][0] = start.Add(time.Duration(j) * step).Unix()
		}
		ids[i] = issues[i].ID
		byID[ids[i]] = points
		issues[i].Stats = series{period: points}
	}
	rows, err := s.db.Query(r.Context(), `with owners as (
		select id, id as source from unnest($1::bigint[]) id
		union all select destination, source from issue_moves where destination=any($1) and not split
	)
	select o.id, floor(extract(epoch from (e.received_at-$2::timestamptz))/$3::integer)::int, count(*)
	from owners o join events e on e.issue_id=o.source
	where e.day >= $4 and e.received_at >= $2 and e.received_at < $5
	group by 1,2`, ids, start, int(step/time.Second), start, start.Add(time.Duration(n)*step))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var id, count int64
		var index int
		if err := rows.Scan(&id, &index, &count); err != nil {
			return err
		}
		byID[id][index][1] = count
	}
	return rows.Err()
}

type usage struct {
	Name      string `json:"name"`
	Slug      string `json:"slug"`
	Accepted  int64  `json:"accepted"`
	Discarded int64  `json:"discarded"`
	Refused   int64  `json:"refused"`
}

func (s *Service) usage(w http.ResponseWriter, r *http.Request) error {
	_, n, step, err := window(r)
	if err != nil {
		return err
	}
	start := time.Now().UTC().Truncate(step).Add(-time.Duration(n-1) * step)
	rows, err := s.db.Query(r.Context(), `with visible as (
		select id,name,slug from active_projects where organization_id=$1
	), accepted as (
		select project_id,count(*) as total from events join visible on visible.id=project_id
		where day >= $2 and received_at >= $3 group by project_id
	), outcomes as (
		select project_id,sum(discarded) as discarded,sum(refused) as refused
		from ingestion_outcomes join visible on visible.id=project_id where bucket >= $3 group by project_id
	)
	select name,slug,coalesce(total,0),coalesce(discarded,0)::bigint,coalesce(refused,0)::bigint
	from visible left join accepted a on a.project_id=visible.id left join outcomes o on o.project_id=visible.id
	order by 3 desc,slug`, identity.From(r.Context()).Organization.ID, start, start)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[usage])
	if err != nil {
		return err
	}
	return httpapi.Write(w, 200, all)
}
