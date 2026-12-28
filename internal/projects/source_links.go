package projects

import (
	"net/http"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/sourcelinks"
)

func (s *Service) sourceLinks(w http.ResponseWriter, r *http.Request, project int64) error {
	ctx := r.Context()
	switch r.Method {
	case "GET":
		rules, err := sourcelinks.Load(ctx, s.db, project, "")
		if err != nil {
			return err
		}
		return httpapi.Write(w, 200, rules)
	case "DELETE":
		id, err := strconv.ParseInt(r.PathValue("mapping"), 10, 64)
		if err != nil {
			return httpapi.ErrNotFound
		}
		tag, err := s.db.Exec(ctx, `delete from source_links where project_id=$1 and id=$2`, project, id)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpapi.ErrNotFound
		}
		w.WriteHeader(204)
		return nil
	}
	var rule sourcelinks.Rule
	if err := httpapi.Read(w, r, &rule); err != nil {
		return err
	}
	for _, text := range []string{rule.Repository, rule.URL, rule.Stack, rule.Source, rule.Branch} {
		if len(text) > 2048 || strings.ContainsFunc(text, unicode.IsControl) || strings.TrimSpace(text) != text {
			return httpapi.Fail(400, "Use up to 2048 bytes per field without surrounding spaces or control characters")
		}
	}
	if rule.Repository == "" || rule.Repository == "." || rule.Repository == ".." || utf8.RuneCountInString(rule.Repository) > 255 {
		return httpapi.Invalid("repository", "Enter the repository name from your release, up to 255 characters")
	}
	if !rule.Normalize() {
		return httpapi.Fail(400, "Choose a provider, an HTTP or HTTPS URL without credentials, query or fragment, a branch and a source root inside the repository")
	}
	org := identity.From(ctx).Organization.ID
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var repo int64
		// Keep metadata registered by CI. A new repository can receive refs immediately.
		_, err := tx.Exec(ctx, `insert into repositories (organization_id,name,url,provider)
			values ($1,$2,$3,jsonb_build_object('id',lower($4::text),'name',$4::text)) on conflict do nothing`, org, rule.Repository, rule.URL, rule.Provider)
		if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `select id from repositories where organization_id=$1 and name=$2`, org, rule.Repository).Scan(&repo); err != nil {
			return err
		}
		err = tx.QueryRow(ctx, `insert into source_links (project_id,repository_id,url,provider,branch,stack_root,source_root)
			values ($1,$2,$3,$4,$5,$6,$7) on conflict do nothing returning id`, project, repo, rule.URL, rule.Provider, rule.Branch, rule.Stack, rule.Source).Scan(&rule.ID)
		if err == pgx.ErrNoRows {
			return httpapi.Invalid("stack", "Remove the existing mapping for this stack root first")
		}
		return err
	})
	if err != nil {
		return err
	}
	return httpapi.Write(w, 201, rule)
}
