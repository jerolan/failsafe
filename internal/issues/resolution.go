package issues

import (
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/releases"
)

// Resolution is the release part of Sentry's statusDetails.
type Resolution struct {
	InRelease     string `json:"inRelease,omitempty"`
	InNextRelease bool   `json:"inNextRelease,omitempty"`
}

func (s *Service) resolve(r *http.Request, ids []int64, status string, details *Resolution) error {
	if status != "resolved" || (details.InNextRelease && details.InRelease != "") {
		return httpapi.Invalid("statusDetails", "Choose one release for a resolved issue")
	}
	version := details.InRelease
	if details.InNextRelease {
		version = "latest"
	}
	if !releases.ValidVersion(version) {
		return httpapi.Invalid("statusDetails", "Enter a valid release version")
	}
	project, err := s.projectFilter(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		rows, err := tx.Query(ctx, `select i.id,i.project_id from issues i join active_projects p on p.id=i.project_id
			where i.id=any($1) and i.event_count>0 and p.organization_id=$2 and ($3::bigint=0 or p.id=$3)
			order by i.id for no key update of i`, ids, identity.From(ctx).Organization.ID, project)
		if err != nil {
			return err
		}
		type match struct{ ID, Project int64 }
		found, err := pgx.CollectRows(rows, pgx.RowToStructByPos[match])
		if err != nil {
			return err
		}
		if len(found) == 0 {
			return httpapi.ErrNotFound
		}
		// Only the scoped, locked rows may be changed, even if other IDs exist.
		matched := make([]int64, len(found))
		for n, issue := range found {
			matched[n] = issue.ID
			if issue.Project != found[0].Project {
				return httpapi.Invalid("ids", "Choose issues from one project to resolve in a release")
			}
		}
		var created, selected time.Time
		err = tx.QueryRow(ctx, `select r.version,r.created_at,statement_timestamp() from releases r join release_projects rp on rp.release_id=r.id
			where rp.project_id=$1 and ($2='latest' or r.version=$2)
			order by coalesce(r.released_at,r.created_at) desc,r.id desc limit 1`, found[0].Project, version).Scan(&version, &created, &selected)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Invalid("statusDetails", "No matching release in this project")
		}
		if err != nil {
			return err
		}
		var since *time.Time
		if details.InNextRelease {
			since = &selected
		} else {
			details.InRelease = version
		}
		_, err = tx.Exec(ctx, `with changed as (
			update issues set status='resolved',regressed_at=null where id=any($1) returning id,project_id
		) insert into issue_resolutions(issue_id,project_id,version,created_at,pending_since)
		select id,project_id,$2,$3,$4 from changed order by id
		on conflict(issue_id) do update set version=$2,created_at=$3,pending_since=$4`, matched, version, created, since)
		return err
	})
}
