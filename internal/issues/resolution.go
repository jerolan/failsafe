package issues

import (
	"context"
	"errors"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/events"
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
		observed := make([]string, len(matched))
		switch {
		case semantic:
			kind = "next_semver"
		case details.InNextRelease:
			kind = "next"
			if err := lastObserved(ctx, tx, matched, observed); err != nil {
				return err
			}
		default:
			details.InRelease = version
		}
		_, err = tx.Exec(ctx, `with changed as (
			update issues set status='resolved',regressed_at=null where id=any($1) returning id,project_id
		) insert into issue_resolutions(issue_id,project_id,version,created_at,kind)
		select c.id,c.project_id,coalesce(r.version,$2),coalesce(r.created_at,$3),$4
		from changed c join unnest($1::bigint[],$5::text[]) seen(id,version) on seen.id=c.id
		left join (release_projects rp join releases r on r.id=rp.release_id)
			on rp.project_id=c.project_id and r.version=seen.version
		order by c.id on conflict(issue_id) do update set version=excluded.version,created_at=excluded.created_at,kind=excluded.kind`,
			matched, version, created, kind, observed)
		return err
	})
}

// Look back past unversioned events. Older partitions have no search tags,
// so decode their payloads until we find a release or exhaust the history.
func lastObserved(ctx context.Context, tx pgx.Tx, ids []int64, versions []string) error {
	// Fetch at most one candidate per issue in each round. Normally the
	// indexed tags identify the release in one round for the entire batch.
	positions := make(map[int64]int, len(ids))
	for n, id := range ids {
		positions[id] = n
	}
	var times []time.Time
	var eventsBefore [][16]byte
	for len(ids) > 0 {
		rows, err := tx.Query(ctx, `select wanted.id,e.received_at,e.event_id,e.data
			from unnest($1::bigint[],$2::timestamptz[],$3::uuid[]) wanted(id,stamp,event)
			cross join lateral (
				select received_at,event_id,data from events where issue_id=wanted.id
				and (received_at,event_id)<(coalesce(wanted.stamp,'infinity'),wanted.event)
				and (search_tags is null or search_tags @> '[{"key":"release"}]'::jsonb
					or jsonb_array_length(search_tags)>=200)
				order by received_at desc,event_id desc limit 1
			) e`, ids, times, eventsBefore)
		if err != nil {
			return err
		}
		ids, times, eventsBefore = nil, nil, nil
		for rows.Next() {
			var id int64
			var stamp time.Time
			var event [16]byte
			var data []byte
			if err := rows.Scan(&id, &stamp, &event, &data); err != nil {
				rows.Close()
				return err
			}
			payload, err := events.Stored(data, nil)
			if err != nil {
				rows.Close()
				return err
			}
			if version := string(payload.Release); releases.ValidVersion(version) {
				versions[positions[id]] = version
				continue
			}
			ids = append(ids, id)
			times = append(times, stamp)
			eventsBefore = append(eventsBefore, event)
		}
		if err := rows.Err(); err != nil {
			return err
		}
	}
	return nil
}
