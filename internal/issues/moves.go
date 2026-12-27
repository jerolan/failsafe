package issues

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
	"strconv"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/projects"
)

// RegisterMoves exposes the same operations to scoped tokens.
func (s *Service) RegisterMoves(mux *http.ServeMux, auth *identity.Service) {
	const list = "/api/0/organizations/{org}/issues/"
	auth.Public(mux, "PUT "+list, identity.WriteEvents, s.bulk)
	auth.Public(mux, "PUT /api/0/projects/{org}/{project}/issues/", identity.WriteEvents, s.bulk)
	auth.Public(mux, "DELETE "+list, identity.AdminEvents, s.bulk)
	for _, path := range []string{list + "{issue}/", "/api/0/issues/{issue}/"} {
		auth.Public(mux, "DELETE "+path, identity.AdminEvents, s.bulk)
		auth.Public(mux, "GET "+path+"hashes/", identity.ReadEvents, s.hashes)
		auth.Public(mux, "PUT "+path+"hashes/", identity.WriteEvents, s.split)
	}
}

var busy = httpapi.Fail(409, "An issue is changing. Refresh and try again.")

// Writers take RowExclusive before looking up even a known fingerprint. Drain
// those writers before switching routes. Never walk events under this lock.
func (s *Service) route(r *http.Request, ids []int64, change func(pgx.Tx, []Issue) error) error {
	ctx := r.Context()
	var project int64
	if r.PathValue("project") != "" {
		id, err := projects.InPath(r, s.db)
		if err != nil {
			return err
		}
		project = id
	}
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "set local lock_timeout = '500ms'; lock table issues in share row exclusive mode"); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, selectIssues+`and i.id = any($2) and ($3::bigint = 0 or p.id = $3)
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

func (s *Service) bulk(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	values := r.URL.Query()["id"]
	if id := r.PathValue("issue"); id != "" {
		values = []string{id}
	}
	if len(values) == 0 || len(values) > maxChanges {
		return httpapi.Invalid("id", "Select issues by ID")
	}
	var ids []int64
	for _, text := range values {
		id, err := strconv.ParseInt(text, 10, 64)
		if err != nil || id < 1 {
			return httpapi.Invalid("id", "Invalid issue ID")
		}
		ids = append(ids, id)
	}
	slices.Sort(ids)
	ids = slices.Compact(ids)
	var input struct {
		Merge  json.RawMessage `json:"merge"`
		Status string          `json:"status"`
	}
	if r.Method == "PUT" {
		if err := httpapi.Read(w, r, &input); err != nil {
			return err
		}
		if len(input.Merge) > 0 {
			if len(ids) < 2 || (string(input.Merge) != "true" && string(input.Merge) != "1") || input.Status != "" {
				return httpapi.Invalid("merge", "Select at least two issues to merge")
			}
		} else if !slices.Contains(statuses, input.Status) {
			return httpapi.Invalid("status", "Select a status or merge issues")
		}
	}
	var result any
	err := s.route(r, ids, func(tx pgx.Tx, selected []Issue) error {
		if r.Method == "DELETE" {
			result = map[string]string{"status": "resolved"}
			return retire(ctx, tx, ids, nil)
		}
		if len(input.Merge) == 0 {
			result = map[string]string{"status": input.Status}
			_, err := tx.Exec(ctx, `update issues set status=$2, regressed_at=case when status=$2 then regressed_at end where id=any($1)`, ids, input.Status)
			return err
		}
		parent := selected[0]
		var children []int64
		for _, child := range selected[1:] {
			if child.Project.ID != parent.Project.ID {
				return httpapi.Invalid("id", "Merge issues from one project at a time")
			}
			children = append(children, child.ID)
		}
		result = map[string]int64{"merge": parent.ID}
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
			`update issue_hashes set issue_id=$2 where issue_id=any($1)`,
			`insert into alert_issues (issue_id, rule_id, alert_id)
			 select $2, rule_id, min(alert_id) from alert_issues where issue_id=any($1) group by rule_id on conflict do nothing`,
			`update issues set event_count=event_count+(select sum(event_count) from issues where id=any($1)),
			 (last_seen,title,culprit,level,search)=(select last_seen,title,culprit,level,search from issues
			 where id=any($1) or id=$2 order by last_seen desc,id desc limit 1) where id=$2`,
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

func (s *Service) fingerprints(r *http.Request, issue Issue) ([]fingerprint, error) {
	if issue.Moving {
		return nil, busy
	}
	rows, err := s.db.Query(r.Context(), `select replace(coalesce(e.grouping_hash,i.fingerprint)::text,'-',''),count(*)
		from events e join issues i on i.id=e.issue_id where i.id=$1
		group by 1 order by 1`, issue.ID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[fingerprint])
}

func (s *Service) hashes(w http.ResponseWriter, r *http.Request) error {
	i, err := s.find(r)
	if err != nil {
		return err
	}
	all, err := s.fingerprints(r, i)
	if err != nil {
		return err
	}
	return httpapi.Write(w, 200, all)
}

func (s *Service) split(w http.ResponseWriter, r *http.Request) error {
	i, err := s.find(r)
	if err != nil {
		return err
	}
	all, err := s.fingerprints(r, i)
	if err != nil {
		return err
	}
	selected := r.URL.Query()["id"]
	matches := 0
	for _, hash := range all {
		if slices.Contains(selected, hash.ID) {
			matches++
		}
	}
	if matches == 0 || matches != len(selected) || matches == len(all) {
		return httpapi.Invalid("id", "Choose fingerprints and leave at least one on this issue")
	}
	ctx := r.Context()
	err = s.route(r, []int64{i.ID}, func(tx pgx.Tx, _ []Issue) error {
		var dest int64
		err := tx.QueryRow(ctx, `insert into issues(project_id,title,culprit,level,search,status,first_seen,last_seen)
			select project_id,title,culprit,level,search,status,first_seen,last_seen from issues where id=$1 returning id`, i.ID).Scan(&dest)
		if err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `update issue_hashes set issue_id=$2 where issue_id=$1 and replace(hash::text,'-','')=any($3)`, i.ID, dest, selected)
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
