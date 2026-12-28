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
	Duration    float64   `json:"duration"`
	Started     time.Time `json:"started"`
}

func (s *Service) performance(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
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
	rows, err := s.db.Query(ctx, `select t.event_id::text,p.name,p.slug,t.name,t.op,t.environment,t.status,t.duration,t.started_at
		from transactions t join `+identity.Projects(ctx)+` p on p.id=t.project_id
		where p.organization_id=$1 and ($2='' or p.slug=$2) and ($3='' or t.environment=$3)
		and ($4='' or t.op=$4) and ($5='' or t.status=$5) and strpos(lower(t.name),lower($6))>0
		order by `+order+`,t.project_id,t.event_id limit 51 offset $7`, identity.From(ctx).Organization.ID,
		q.Get("project"), q.Get("environment"), q.Get("op"), q.Get("status"), q.Get("name"), page*50)
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[transaction])
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, items)
}
