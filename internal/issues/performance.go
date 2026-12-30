package issues

import (
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type transaction struct {
	ID          string    `json:"id"`
	Project     string    `json:"project"`
	Slug        string    `json:"slug"`
	Name        string    `json:"name"`
	Op          string    `json:"op"`
	Environment string    `json:"environment"`
	Status      string    `json:"status"`
	Method      string    `json:"method"`
	Sampled     bool      `json:"sampled"`
	Duration    float64   `json:"duration"`
	Started     time.Time `json:"started"`
}

func (s *Service) performance(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	switch q.Get("view") {
	case "trend":
		return s.durationTrend(w, r)
	case "spans":
		return s.slowQueries(w, r)
	}
	if q.Get("view") == "groups" {
		return s.transactionGroups(w, r)
	}
	start, end, err := transactionInterval(q, time.Now())
	if err != nil {
		return err
	}
	group, err := strconv.ParseInt(q.Get("group"), 10, 64)
	if q.Has("group") && (err != nil || group <= 0) {
		return httpapi.Invalid("group", "Choose a transaction group")
	}
	order := map[string]string{
		"": "t.started_at desc", "oldest": "t.started_at", "slowest": "t.duration desc", "fastest": "t.duration",
	}[q.Get("sort")]
	if order == "" {
		return httpapi.Invalid("sort", "Choose a time or duration order")
	}
	page, err := strconv.ParseUint(q.Get("page"), 10, 32)
	if q.Has("page") && err != nil {
		return httpapi.Invalid("page", "Choose a valid page")
	}
	ctx := r.Context()
	// Fetch only the leading rows per visible project. Joining all matching
	// observations first can force a sort of the entire interval.
	rows, err := s.db.Query(ctx, `select t.event_id::text,p.name,p.slug,t.name,t.op,t.environment,t.status,t.method,t.sampled,t.duration,t.started_at
		from `+identity.Projects(ctx)+` p cross join lateral (
			select * from transactions t where t.project_id=p.id and ($3='' or t.environment=$3)
			and ($4='' or t.op=$4) and ($5='' or t.status=$5) and ($6='' or strpos(lower(t.name),lower($6))>0)
			and t.started_at >= $8 and t.started_at < $9 and ($10::bigint=0 or t.group_id=$10 or (t.group_id is null and exists (
				select from transaction_groups g where g.id=$10 and (g.project_id,g.name,g.op,g.method)=(t.project_id,t.name,t.op,t.method))))
			order by `+order+`,t.event_id limit $7::bigint+51
		) t where p.organization_id=$1 and ($2='' or p.slug=$2)
		order by `+order+`,t.project_id,t.event_id limit 51 offset $7`, identity.From(ctx).Organization.ID,
		q.Get("project"), q.Get("environment"), q.Get("op"), q.Get("status"), q.Get("name"), page*50, start, end, group)
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[transaction])
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, items)
}
