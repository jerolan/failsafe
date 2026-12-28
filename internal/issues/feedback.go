package issues

import (
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type feedback struct {
	ID      int64     `json:"id,string"`
	Project string    `json:"project"`
	Issue   *int64    `json:"issue"`
	Title   *string   `json:"title"`
	Name    string    `json:"name"`
	Email   string    `json:"email"`
	Message string    `json:"message"`
	Created time.Time `json:"created"`
}

func (s *Service) feedback(w http.ResponseWriter, r *http.Request) error {
	var issue Issue
	if r.PathValue("issue") != "" {
		i, err := s.find(r)
		if err != nil {
			return err
		}
		issue = i
	}
	var before *int64
	if cursor := r.URL.Query().Get("before"); cursor != "" {
		id, err := strconv.ParseInt(cursor, 10, 64)
		if err != nil || id < 1 {
			return httpapi.Invalid("before", "Use a feedback ID")
		}
		before = &id
	}
	// The event is the authority for the current issue, including after a
	// split. An early report becomes linked as soon as its event commits.
	var rows pgx.Rows
	var err error
	if issue.ID != 0 {
		// Let PostgreSQL start from the issue index for a small issue in a
		// project with many reports. Include sources still being merged.
		rows, err = s.db.Query(r.Context(), `select f.id,$1::text,$2::bigint,$3::text,f.name,f.email,f.message,f.created_at
			from feedback f where f.project_id=$4 and f.id<coalesce($5::bigint,9223372036854775807)
			and f.event_id in (select event_id from events where project_id=$4 and issue_id=any(
				array[$2::bigint] || array(select source from issue_moves where destination=$2 and not split)))
			order by f.id desc limit $6`, issue.Project.Name, issue.ID, issue.Title, issue.Project.ID, before, pageSize+1)
	} else {
		rows, err = s.db.Query(r.Context(), `select f.id,p.name,i.id,i.title,f.name,f.email,f.message,f.created_at
			from feedback f join active_projects p on p.id=f.project_id
			left join lateral (select issue_id from events where project_id=f.project_id and event_id=f.event_id
				order by day desc limit 1) e on true
			left join issue_moves m on m.source=e.issue_id and not m.split
			left join issues i on i.id=coalesce(m.destination,e.issue_id) and i.event_count>0
			where p.organization_id=$1 and (m.source is null or m.destination is not null)
			and f.id<coalesce($2::bigint,9223372036854775807) order by f.id desc limit $3`,
			identity.From(r.Context()).Organization.ID, before, pageSize+1)
	}
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[feedback])
	if err != nil {
		return err
	}
	more := len(all) > pageSize
	if more {
		all = all[:pageSize]
	}
	return httpapi.Write(w, 200, map[string]any{"items": all, "more": more})
}
