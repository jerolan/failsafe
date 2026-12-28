package issues

import (
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type feedback struct {
	EventID *string   `json:"eventId"`
	ID      int64     `json:"id,string"`
	Project string    `json:"project"`
	Issue   *int64    `json:"issue"`
	Title   *string   `json:"title"`
	Name    string    `json:"name"`
	Email   string    `json:"email"`
	Message string    `json:"message"`
	Created time.Time `json:"created"`
}

// Probe by report, even for a count. A semi-join in the other direction
// can scan every event of a large issue. The bounds let PostgreSQL prune
// partitions at execution time unless the report arrived before its event.
const reportOwner = `select issue_id from events where project_id=f.project_id and event_id=f.event_id
	and day between coalesce(f.event_day,'-infinity'::date) and coalesce(f.event_day,'infinity'::date)
	order by day desc limit 1`

// Include sources still being merged. Keep this join out of issue lists.
const onIssue = `f.project_id=$1 and (` + reportOwner + `)=any(
	array[$2::bigint] || array(select source from issue_moves where destination=$2 and not split))`

const reportFields = `replace(f.event_id::text,'-',''),f.id,p.name,i.id,i.title,f.name,f.email,f.message,f.created_at`

func (f feedback) public() map[string]any {
	return map[string]any{"id": f.ID, "eventId": f.EventID, "event": map[string]any{"eventId": f.EventID},
		"name": f.Name, "email": f.Email, "comments": f.Message, "dateCreated": f.Created, "user": nil}
}

func (s *Service) eventReport(r *http.Request, issue Issue, id string) (*feedback, error) {
	rows, err := s.db.Query(r.Context(), `select `+reportFields+` from feedback f
		join `+identity.Projects(r.Context())+` p on p.id=f.project_id join issues i on i.project_id=p.id and i.id=$2
		where f.project_id=$1 and f.event_id=$3::uuid order by f.id desc limit 1`, issue.Project.ID, issue.ID, id)
	if err != nil {
		return nil, err
	}
	f, err := pgx.CollectOneRow(rows, pgx.RowToAddrOfStructByPos[feedback])
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	return f, err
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
		rows, err = s.db.Query(r.Context(), `select `+reportFields+` from feedback f
			join `+identity.Projects(r.Context())+` p on p.id=f.project_id join issues i on i.project_id=p.id and i.id=$2
			where `+onIssue+` and f.id<coalesce($3::bigint,9223372036854775807)
			order by f.id desc limit $4`, issue.Project.ID, issue.ID, before, pageSize+1)
	} else {
		rows, err = s.db.Query(r.Context(), `select `+reportFields+`
			from feedback f join `+identity.Projects(r.Context())+` p on p.id=f.project_id
			left join lateral (`+reportOwner+`) e on true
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
	if strings.HasPrefix(r.URL.Path, "/api/") {
		if more {
			w.Header().Set("Link", `<?before=`+strconv.FormatInt(all[pageSize-1].ID, 10)+`>; rel="next"`)
		}
		out := make([]map[string]any, len(all))
		for n, f := range all {
			out[n] = f.public()
		}
		return httpapi.Write(w, 200, out)
	}
	return httpapi.Write(w, 200, map[string]any{"items": all, "more": more})
}
