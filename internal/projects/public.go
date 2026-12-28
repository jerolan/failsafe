package projects

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

// RegisterPublic adds the routes of the Sentry API.
func (s *Service) RegisterPublic(mux httpapi.Registrar, identities *identity.Service) {
	s.settings(mux, identities)
	identities.Public(mux, "POST /api/0/teams/{org}/{team}/projects/", identity.WriteProjects, s.create)
	identities.Public(mux, "GET /api/0/organizations/{org}/environments/", identity.ReadOrganization, s.organizationEnvironments)
	identities.Public(mux, "GET /api/0/organizations/{org}/projects/", identity.ReadProjects, s.listPublic)
	identities.Public(mux, "GET /api/0/projects/{org}/{project}/", identity.ReadProjects, RedirectMoved(s.db, s.getPublic))
}

// Resolve returns the IDs of projects from their slugs or IDs. The result has
// no row for an unknown project. A slug can look like an ID, and then it wins.
func Resolve(ctx context.Context, db *pgxpool.Pool, organizationID int64, names ...string) ([]int64, error) {
	known := []string{}
	for _, name := range names {
		if httpapi.IsText(name) {
			known = append(known, name)
		}
	}
	rows, err := db.Query(ctx, `
		select p.id from unnest($2::text[]) as wanted (name), lateral (
			select id from `+identity.Projects(ctx)+` where organization_id = $1 and (slug = wanted.name or id::text = wanted.name or id = (
				select project_id from project_aliases where organization_id = $1 and slug = wanted.name
			)) order by slug = wanted.name desc, id::text = wanted.name desc limit 1
		) p`, organizationID, known)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[int64])
}

// RedirectMoved runs after authentication. Serve writes directly because a
// client following a 302 may change POST to GET or discard its request body.
func RedirectMoved(db *pgxpool.Pool, next httpapi.Handler) httpapi.Handler {
	return func(w http.ResponseWriter, r *http.Request) error {
		name := r.PathValue("project")
		if name == "" || !httpapi.IsText(name) {
			return next(w, r)
		}
		var slug string
		err := db.QueryRow(r.Context(), `select p.slug from project_aliases a join `+identity.Projects(r.Context())+` p on p.id = a.project_id
			where a.organization_id = $1 and a.slug = $2 and not exists (
				select from `+identity.Projects(r.Context())+` where organization_id = $1 and (slug = $2 or id::text = $2)
			)`, identity.From(r.Context()).Organization.ID, name).Scan(&slug)
		if errors.Is(err, pgx.ErrNoRows) {
			return next(w, r)
		}
		if err != nil {
			return err
		}
		parts := strings.Split(r.URL.EscapedPath(), "/")
		parts[5] = slug // /api/0/projects/{org}/{project}
		location := strings.Join(parts, "/")
		if r.URL.RawQuery != "" {
			location += "?" + r.URL.RawQuery
		}
		w.Header().Set("Location", location)
		extra := map[string]string{"url": location, "slug": slug}
		return httpapi.Write(w, http.StatusFound, map[string]any{"slug": slug, "detail": map[string]any{"extra": extra}})
	}
}

// InPath returns the ID of the {project} in the path.
func InPath(r *http.Request, db *pgxpool.Pool) (int64, error) {
	ids, err := Resolve(r.Context(), db, identity.From(r.Context()).Organization.ID, r.PathValue("project"))
	if err == nil && len(ids) == 0 {
		err = httpapi.ErrNotFound
	}
	if err != nil {
		return 0, err
	}
	return ids[0], nil
}

func public(p Project) map[string]any {
	var platform *string
	if p.Platform != "" {
		platform = &p.Platform
	}
	return map[string]any{
		"id": strconv.FormatInt(p.ID, 10), "name": p.Name, "slug": p.Slug, "platform": platform, "dateCreated": p.CreatedAt,
		"firstEvent": p.FirstEventAt, "status": "active", "hasAccess": true, "isMember": p.IsMember, "isBookmarked": false,
		"dataScrubber": p.DataScrubber, "dataScrubberDefaults": p.DataScrubberDefaults,
		"safeFields": p.SafeFields, "sensitiveFields": p.SensitiveFields,
		"scrubEmails": p.ScrubEmails, "scrubIPAddresses": p.ScrubIPAddresses,
		"isInternal": false, "isPublic": false, "features": []string{}, "teams": p.Teams,
	}
}

func (s *Service) listPublic(w http.ResponseWriter, r *http.Request) error {
	rows, err := s.db.Query(r.Context(), selectProject(r.Context())+" order by lower(p.name), p.id", identity.From(r.Context()).Organization.ID)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, s.scan)
	if err != nil {
		return err
	}
	// The team editor uses the positive and negative forms to populate its
	// two lists. Always start with the caller's visible projects.
	for _, term := range strings.Fields(r.URL.Query().Get("query")) {
		key, slug, ok := strings.Cut(term, ":")
		if !ok || (key != "team" && key != "!team") {
			continue
		}
		all = slices.DeleteFunc(all, func(p Project) bool {
			linked := slices.ContainsFunc(p.Teams, func(t map[string]string) bool { return t["slug"] == slug })
			return linked != (key == "team")
		})
	}
	answer := make([]map[string]any, len(all))
	for i, project := range all {
		answer[i] = public(project)
	}
	return httpapi.Write(w, http.StatusOK, answer)
}

func (s *Service) getPublic(w http.ResponseWriter, r *http.Request) error {
	id, err := InPath(r, s.db)
	if err != nil {
		return err
	}
	organization := identity.From(r.Context()).Organization
	rows, err := s.db.Query(r.Context(), selectProject(r.Context())+" and p.id = $2", organization.ID, id)
	if err != nil {
		return err
	}
	project, err := pgx.CollectExactlyOneRow(rows, s.scan)
	if err != nil {
		return err
	}
	answer := public(project)
	answer["organization"] = map[string]string{"id": strconv.FormatInt(organization.ID, 10), "name": organization.Name, "slug": organization.Slug}
	return httpapi.Write(w, http.StatusOK, answer)
}
