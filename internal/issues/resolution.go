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
		// Take the eventual update lock before the snapshot that checks moves.
		// A split must not delete the tags between that check and anchor selection.
		if details.InNextRelease {
			if _, err := tx.Exec(ctx, "lock table issues in row exclusive mode"); err != nil {
				return err
			}
		}
		rows, err := tx.Query(ctx, `select i.id,i.project_id,
			exists(select from issue_moves where source=i.id or destination=i.id)
			from issues i join active_projects p on p.id=i.project_id
			where i.id=any($1) and i.event_count>0 and p.organization_id=$2 and ($3::bigint=0 or p.id=$3)
			order by i.id for no key update of i`, ids, identity.From(ctx).Organization.ID, project)
		if err != nil {
			return err
		}
		type match struct {
			ID, Project int64
			Moving      bool
		}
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
			if issue.Moving && details.InNextRelease {
				return busy
			}
			matched[n] = issue.ID
			if issue.Project != found[0].Project {
				return httpapi.Invalid("ids", "Choose issues from one project to resolve in a release")
			}
		}
		// Current uses the project date order. Next uses the greatest
		// semantic version when the project follows semantic versioning.
		var created time.Time
		var semantic bool
		err = tx.QueryRow(ctx, `with scheme as materialized (select $3::boolean and project_uses_semver($1) as semantic)
			select r.version,r.created_at,semantic from release_projects rp join releases r on r.id=rp.release_id, scheme
			where rp.project_id=$1 and ($2='latest' or r.version=$2)
			order by (case when semantic then release_key(r.version) end) collate "C" desc nulls last,
				coalesce(r.released_at,r.created_at) desc,r.id desc limit 1`,
			found[0].Project, version, details.InNextRelease).Scan(&version, &created, &semantic)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Invalid("statusDetails", "No matching release in this project")
		}
		if err != nil {
			return err
		}
		kind := "release"
		switch {
		case semantic:
			kind = "next_semver"
		case details.InNextRelease:
			kind = "next"
		default:
			details.InRelease = version
		}
		_, err = tx.Exec(ctx, storeResolution, matched, version, created, kind, found[0].Project)
		return err
	})
}

// Only date-based Next needs issue history. Keep the newest UTC day with
// an eligible release. Only a tie reads events, confined to that day's
// partition. Legacy events have no indexed tags, so use release order.
const storeResolution = `
	with latest as (
		select distinct on (t.issue_id) t.issue_id,t.day,
			array_agg(r.version order by r.created_at desc,r.id desc) versions
		from issue_tags t join releases r on r.version=t.value
		join release_projects rp on rp.release_id=r.id and rp.project_id=$5
		where $4='next' and t.issue_id=any($1) and t.key='release'
		group by t.issue_id,t.day order by t.issue_id,t.day desc
	), anchors as materialized (
		select issue_id,coalesce(case when cardinality(versions)>1 then (
			select tag->>'value' from events e cross join lateral jsonb_array_elements(e.search_tags) tag
			where e.issue_id=l.issue_id and e.day=l.day and tag->>'key'='release'
				and tag->>'value'=any(l.versions)
			order by e.received_at desc,e.event_id desc limit 1
		) end,versions[1]) version from latest l
	), changed as (
		update issues set status='resolved',regressed_at=null where id=any($1) returning id,project_id
	)
	insert into issue_resolutions(issue_id,project_id,version,created_at,kind)
	select c.id,c.project_id,coalesce(r.version,$2),coalesce(r.created_at,$3),$4
	from changed c left join anchors a on a.issue_id=c.id
	left join (release_projects rp join releases r on r.id=rp.release_id)
		on rp.project_id=c.project_id and r.version=a.version
	order by c.id on conflict(issue_id) do update set version=excluded.version,created_at=excluded.created_at,kind=excluded.kind`
