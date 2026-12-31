package issues

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/projects"
)

// RegisterMoves exposes the same operations to scoped tokens.
func (s *Service) RegisterMoves(mux httpapi.Registrar, auth *identity.Service) {
	const list = "/api/0/organizations/{org}/issues/"
	const logs = "/api/0/organizations/{org}/logs/"
	auth.Public(mux, "GET "+logs, identity.ReadEvents, s.logs)
	auth.Public(mux, "GET "+logs+"{log}/", identity.ReadEvents, s.logs)
	auth.Public(mux, "GET "+logs+"resources/", identity.ReadEvents, s.logResources)
	auth.Public(mux, "GET "+logs+"stats/", identity.ReadEvents, s.logStats)
	auth.Public(mux, "PUT "+list, identity.WriteEvents, s.bulk)
	auth.Public(mux, "PUT /api/0/projects/{org}/{project}/issues/", identity.WriteEvents, s.bulk)
	auth.Public(mux, "DELETE "+list, identity.AdminEvents, s.bulk)
	for _, path := range []string{list + "{issue}/", "/api/0/issues/{issue}/"} {
		auth.Public(mux, "PUT "+path, identity.WriteEvents, s.bulk)
		auth.Public(mux, "DELETE "+path, identity.AdminEvents, s.bulk)
		auth.Public(mux, "GET "+path+"hashes/", identity.ReadEvents, s.hashes)
		auth.Public(mux, "PUT "+path+"hashes/", identity.WriteEvents, s.split)
	}
}

var busy = httpapi.Fail(409, "An issue is changing. Refresh and try again.")

// lockForChange comes before row locks. A move locks the table first, so a
// writer that asks for the table last would wait for it in a circle.
const lockForChange = "lock table issues in row exclusive mode"

// Writers take RowExclusive before looking up even a known fingerprint. Drain
// those writers before switching routes. Never walk events under this lock.
func (s *Service) route(r *http.Request, ids []int64, change func(pgx.Tx, []Issue) error) error {
	ctx := r.Context()
	project, err := s.projectFilter(r)
	if err != nil {
		return err
	}
	// Release the queued table lock between attempts so ingestion can pass.
	for attempt := range 4 {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(100 * time.Millisecond):
			}
		}
		err = s.routeOnce(ctx, ids, project, change)
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || (pgErr.Code != "55P03" && pgErr.Code != "40P01") {
			return err
		}
	}
	return httpapi.Fail(http.StatusConflict, "Issues are busy. Please try again in a few seconds.")
}

func (s *Service) projectFilter(r *http.Request) (int64, error) {
	if r.PathValue("project") == "" {
		return 0, nil
	}
	return projects.InPath(r, s.db)
}

func (s *Service) routeOnce(ctx context.Context, ids []int64, project int64, change func(pgx.Tx, []Issue) error) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := identity.LockAccess(ctx, tx, identity.WriteEvents); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, "set local lock_timeout = '500ms'; lock table issues in share row exclusive mode"); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, selectIssues(ctx)+`and i.id = any($2) and ($3::bigint = 0 or p.id = $3)
			order by i.first_seen, i.event_count desc, i.id for share of p`, identity.From(ctx).Organization.ID, ids, project)
		if err != nil {
			return err
		}
		selected, err := pgx.CollectRows(rows, scan)
		if err != nil {
			return err
		}
		if len(selected) != len(ids) {
			return httpapi.ErrNotFound
		}
		for _, issue := range selected {
			if issue.Moving {
				return busy
			}
		}
		return change(tx, selected)
	})
}

func issueIDs(r *http.Request) ([]int64, error) {
	values := r.URL.Query()["id"]
	if id := r.PathValue("issue"); id != "" {
		values = []string{id}
	}
	if len(values) == 0 || len(values) > maxChanges {
		return nil, httpapi.Invalid("id", "Select issues by ID")
	}
	var ids []int64
	for _, text := range values {
		id, err := strconv.ParseInt(text, 10, 64)
		if err != nil || id < 1 {
			return nil, httpapi.Invalid("id", "Invalid issue ID")
		}
		ids = append(ids, id)
	}
	slices.Sort(ids)
	return slices.Compact(ids), nil
}

type issueUpdate struct {
	Assign   json.RawMessage `json:"assignedTo"`
	Merge    json.RawMessage `json:"merge"`
	Status   string          `json:"status"`
	Details  Resolution      `json:"statusDetails"`
	assigned *assignee
}

func (s *Service) bulk(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	ids, err := issueIDs(r)
	if err != nil {
		return err
	}
	var input issueUpdate
	if r.Method == "PUT" {
		if err := httpapi.Read(w, r, &input); err != nil {
			return err
		}
		if input.Status == "resolvedInNextRelease" {
			input.Status = "resolved"
			input.Details.InNextRelease = true
		}
		if len(input.Merge) > 0 {
			if len(ids) < 2 || (string(input.Merge) != "true" && string(input.Merge) != "1") || input.Status != "" || input.Details != (Resolution{}) {
				return httpapi.Invalid("merge", "Select at least two issues to merge")
			}
		} else if !slices.Contains(statuses, input.Status) && (input.Status != "" || input.Assign == nil) {
			return httpapi.Invalid("status", "Select a status or merge issues")
		}
	}
	result := map[string]any{}
	if r.Method == "PUT" && len(input.Merge) == 0 {
		if err := s.update(r, ids, &input); err != nil {
			return err
		}
		if input.Status != "" {
			result["status"] = input.Status
			if input.Details != (Resolution{}) || input.Assign != nil {
				result["statusDetails"] = input.Details
			}
		}
		if input.Assign != nil {
			result["assignedTo"] = input.assigned
		}
		return httpapi.Write(w, 200, result)
	}
	err = s.route(r, ids, func(tx pgx.Tx, selected []Issue) error {
		if r.Method == "DELETE" {
			result["status"] = "resolved"
			return retire(ctx, tx, ids, nil)
		}
		parent := selected[0]
		var children []int64
		for _, child := range selected[1:] {
			if child.Project.ID != parent.Project.ID {
				return httpapi.Invalid("id", "Merge issues from one project at a time")
			}
			children = append(children, child.ID)
		}
		if input.Assign != nil {
			// route holds the exclusive writer lock across assignment and retirement.
			actor, err := assign(ctx, tx, ids, input.Assign)
			if err != nil {
				return err
			}
			result["assignedTo"] = actor
		}
		result["merge"] = parent.ID
		return retire(ctx, tx, children, &parent.ID)
	})
	if err != nil {
		return err
	}
	if r.PathValue("issue") != "" {
		w.WriteHeader(204)
		return nil
	}
	return httpapi.Write(w, 200, result)
}

func retire(ctx context.Context, tx pgx.Tx, ids []int64, parent *int64) error {
	if parent == nil {
		if _, err := tx.Exec(ctx, "delete from issue_hashes where issue_id=any($1)", ids); err != nil {
			return err
		}
	} else {
		for _, query := range []string{
			`insert into issue_assignments(issue_id,member_id,team_id)
			 select $2,member_id,team_id from issue_assignments where issue_id=any($1) order by issue_id limit 1 on conflict do nothing`,
			`update assignment_activity set issue_id=$2 where issue_id=any($1)`,
			`update issue_hashes set issue_id=$2 where issue_id=any($1)`,
			`insert into alert_issues (issue_id, rule_id, alert_id)
			 select $2, rule_id, min(alert_id) from alert_issues where issue_id=any($1) group by rule_id on conflict do nothing`,
			`update issues set event_count=event_count+(select sum(event_count) from issues where id=any($1)),
			 (last_seen,title,culprit,level,search)=(select last_seen,title,culprit,level,search from issues
			 where id=any($1) or id=$2 order by last_seen desc,id desc limit 1) where id=$2`,
			// Old links open the survivor at once, also while events still move.
			`select redirect_issue_number(id,$2) from unnest($1::bigint[]) id`,
		} {
			if _, err := tx.Exec(ctx, query, ids, *parent); err != nil {
				return err
			}
		}
	}
	if _, err := tx.Exec(ctx, "delete from alert_issues where issue_id=any($1)", ids); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `with removed as (
		update issues set event_count=0 where id=any($1) returning id,fingerprint
	) insert into issue_moves(source,destination,legacy_hash) select id,$2,fingerprint from removed`, ids, parent)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, "update issues set fingerprint=null where id=any($1)", ids)
	return err
}

// Only primary fingerprints identify sets of stored events. A secondary
// lookup alias has no events of its own.
type fingerprint struct {
	ID    string `json:"id"`
	Count int64  `json:"count"`
}

// Group UUIDs before converting them to display text. The query uses the
// existing event index and never adds work to ingestion.
const primaryHashes = `select coalesce(e.grouping_hash,i.fingerprint) as hash
	from events e join issues i on i.id=e.issue_id where i.id=$1`

func (s *Service) hashes(w http.ResponseWriter, r *http.Request) error {
	i, err := s.find(r)
	if err != nil {
		return err
	}
	if i.Moving {
		return busy
	}
	var after *[16]byte
	if cursor := r.URL.Query().Get("after"); cursor != "" {
		id, err := hex.DecodeString(cursor)
		if err != nil || len(id) != 16 {
			return httpapi.Invalid("after", "Invalid fingerprint cursor")
		}
		after = (*[16]byte)(id)
	}
	rows, err := s.db.Query(r.Context(), `select replace(hash::text,'-',''),count(*)
		from (`+primaryHashes+`) hashes where $2::uuid is null or hash > $2
		group by hash order by hash limit $3`, i.ID, after, pageSize+1)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[fingerprint])
	if err != nil {
		return err
	}
	var next string
	if len(all) > pageSize {
		all = all[:pageSize]
		next = all[pageSize-1].ID
		w.Header().Set("Link", "<"+r.URL.EscapedPath()+"?after="+next+">; rel=\"next\"")
	}
	if r.Pattern == "GET /internal/issues/{issue}/hashes" {
		return httpapi.Write(w, 200, struct {
			Fingerprints []fingerprint `json:"fingerprints"`
			Next         string        `json:"next"`
		}{all, next})
	}
	return httpapi.Write(w, 200, all)
}

func (s *Service) split(w http.ResponseWriter, r *http.Request) error {
	i, err := s.find(r)
	if err != nil {
		return err
	}
	if i.Moving {
		return busy
	}
	values := r.URL.Query()["id"]
	invalid := httpapi.Invalid("id", "Choose up to 1,000 fingerprints and leave at least one on this issue")
	if len(values) == 0 || len(values) > maxChanges {
		return invalid
	}
	selected := make([][16]byte, len(values))
	for n, value := range values {
		id, err := hex.DecodeString(value)
		if err != nil || len(id) != 16 {
			return invalid
		}
		selected[n] = [16]byte(id)
	}
	// Validate across all pages without sending every group to Go. Keep one
	// unselected fingerprint to recheck after waiting for another move.
	ctx := r.Context()
	var matches int
	var remaining *[16]byte
	err = s.db.QueryRow(ctx, `with groups as (select distinct hash from (`+primaryHashes+`) hashes)
		select count(*) filter(where hash=any($2)),
			(select hash from groups where hash<>all($2) limit 1) from groups`, i.ID, selected).Scan(&matches, &remaining)
	if err != nil {
		return err
	}
	if matches != len(selected) || remaining == nil {
		return invalid
	}
	err = s.route(r, []int64{i.ID}, func(tx pgx.Tx, _ []Issue) error {
		var dest int64
		err := tx.QueryRow(ctx, `insert into issues(project_id,title,culprit,level,search,status,first_seen,last_seen)
			select project_id,title,culprit,level,search,status,first_seen,last_seen from issues where id=$1 returning id`, i.ID).Scan(&dest)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `insert into issue_resolutions(issue_id,project_id,version,created_at,kind)
			select $2,project_id,version,created_at,kind from issue_resolutions where issue_id=$1`, i.ID, dest); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `update issue_hashes set issue_id=$2 where issue_id=$1 and hash=any($3)
			and exists(select from issue_hashes where issue_id=$1 and hash=$4)`, i.ID, dest, selected, *remaining)
		if err != nil {
			return err
		}
		if tag.RowsAffected() != int64(matches) {
			return busy
		}
		if _, err := tx.Exec(ctx, "delete from issue_tags where issue_id=$1", i.ID); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `insert into issue_moves(source,destination,split,legacy_hash) select id,$2,true,fingerprint from issues where id=$1`, i.ID, dest)
		return err
	})
	if err != nil {
		return err
	}
	w.WriteHeader(202)
	return nil
}
