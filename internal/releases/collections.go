package releases

import (
	"encoding/json"
	"errors"
	"net/http"
	"strconv"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

const commitQuery = `select json_build_object('id', c.revision, 'message', c.message,
	'dateCreated', c.committed_at, 'author', json_build_object('name', c.author_name, 'email', c.author_email),
	'repository', ` + repoJSON + `) from release_commits c join repositories b on b.id = c.repository_id`

func (s *Service) commits(w http.ResponseWriter, r *http.Request) error {
	return s.collection(w, r, commitQuery+" where c.release_id = $1 order by position")
}

func (s *Service) deploys(w http.ResponseWriter, r *http.Request) error {
	// Sentry lists the latest deployment of each project and environment,
	// while deployCount counts every build.
	return s.collection(w, r, deployQuery+` where d.release_id = $1 and d.id in (
		select distinct on (p.id, a.environment) a.id from deploys a
		join deploy_projects dp on dp.deploy_id = a.id join `+identity.Projects(r.Context())+` p on p.id = dp.project_id
		where a.release_id = $1 order by p.id, a.environment, a.id desc
	) order by finished_at desc, d.id desc`)
}

func (s *Service) repositories(w http.ResponseWriter, r *http.Request) error {
	query := r.URL.Query().Get("query")
	if !text(query, 255) {
		return httpapi.Invalid("query", "Use up to 255 characters")
	}
	sql := "select " + repoJSON + ` from repositories b
		where b.organization_id = $1 and strpos(lower(b.name), lower($4)) > 0`
	if !identity.From(r.Context()).Global() {
		// A source mapping can register a repository implicitly. Hide it when
		// only inaccessible projects reference it. Unbound repositories are
		// organization resources registered in advance by a manager.
		sql += ` and (with linked as (
			select project_id from source_links where repository_id=b.id
			union all select project_id from release_heads join release_projects using(release_id) where repository_id=b.id
		) select not exists(select from linked) or exists(
			select from linked join ` + identity.Projects(r.Context()) + ` p on p.id=linked.project_id))`
	}
	return s.collection(w, r, sql+" order by b.name", query)
}

func (s *Service) issues(w http.ResponseWriter, r *http.Request) error {
	return s.collection(w, r, `select json_build_object('id', i.id::text, 'title', i.title, 'project', p.name)
		from issues i join `+identity.Projects(r.Context())+` p on i.project_id = p.id
		where i.first_release_id = $1 order by i.id desc`)
}

func (s *Service) collection(w http.ResponseWriter, r *http.Request, query string, filters ...any) error {
	id := identity.From(r.Context()).Organization.ID
	if r.PathValue("version") != "" {
		release, err := s.find(r)
		if err != nil {
			return err
		}
		id = release.ID
	}
	size, cursor := maxPageSize, 0
	var err error
	if v := r.URL.Query().Get("per_page"); v != "" {
		size, err = strconv.Atoi(v)
		if err != nil || size < 1 || size > maxPageSize {
			return httpapi.Invalid("per_page", "Choose a page size from 1 to 100")
		}
	}
	if v := r.URL.Query().Get("cursor"); v != "" {
		cursor, err = strconv.Atoi(v)
		if err != nil || cursor < 0 || cursor > 1<<31 {
			return httpapi.Invalid("cursor", "Invalid page cursor")
		}
	}
	args := append([]any{id, size + 1, cursor}, filters...)
	rows, err := s.db.Query(r.Context(), query+" limit $2 offset $3", args...)
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, pgx.RowTo[json.RawMessage])
	if err != nil {
		return err
	}
	next := ""
	if len(items) > size {
		next = strconv.Itoa(cursor + size)
		items = items[:size]
	}
	w.Header().Set("Link", s.link(r.URL, next))
	if r.PathValue("org") == "" {
		return httpapi.Write(w, http.StatusOK, map[string]any{"items": items, "next": next})
	}
	return httpapi.Write(w, http.StatusOK, items)
}

// Identify the binding, not just the shared blob. A replacement at the
// same path gets a different ID so a stale delete cannot remove it.
const fileKey = `md5(row(n.project_id, n.release_id, n.file_id, n.dist, n.name, n.bundle)::text)`
const fileQuery = `select json_build_object('id', ` + fileKey + `, 'name', n.name, 'dist', nullif(n.dist,''),
	'size', f.size, 'sha1', coalesce(encode(f.sha1,'hex'),''), 'dateCreated', n.uploaded_at, 'headers', json_build_object())
	from project_sources n join source_files f on n.file_id = f.id where n.release_id = $1`

func visibleFile(r *http.Request) string {
	return ` and n.project_id in (select id from ` + identity.Projects(r.Context()) + ` p)`
}

func (s *Service) files(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	if !text(q.Get("query"), 4096) || !text(q.Get("checksum"), 40) {
		return httpapi.Invalid("query", "Check the file name or checksum")
	}
	return s.collection(w, r, fileQuery+visibleFile(r)+`
		and strpos(lower(n.name), lower($4)) > 0 and ($5 = '' or encode(f.sha1,'hex') = $5)
		order by n.dist, n.name, n.project_id`, q.Get("query"), q.Get("checksum"))
}

func (s *Service) file(w http.ResponseWriter, r *http.Request) error {
	release, err := s.find(r)
	if err != nil {
		return err
	}
	var item json.RawMessage
	err = s.db.QueryRow(r.Context(), fileQuery+visibleFile(r)+" and "+fileKey+" = $2", release.ID, r.PathValue("file")).Scan(&item)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, item)
}

func (s *Service) deleteFile(w http.ResponseWriter, r *http.Request) error {
	release, err := s.find(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var id int64
		err := tx.QueryRow(ctx, `select f.id from project_sources n join source_files f on f.id = n.file_id
			where n.release_id = $1 and `+fileKey+` = $2`+visibleFile(r)+` for update of f`, release.ID, r.PathValue("file")).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.ErrNotFound
		}
		if err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `delete from project_sources n where release_id = $1 and `+fileKey+` = $2`+visibleFile(r), release.ID, r.PathValue("file"))
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpapi.ErrNotFound
		}
		_, err = tx.Exec(ctx, `delete from source_files where id = $1 and not exists (select from project_sources where file_id = $1)
			and not exists (select from source_names where file_id = $1)`, id)
		return err
	})
	if err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
