package projects

import (
	"context"
	"net/http"
	"strconv"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

// RegisterPublic adds the routes of the Sentry API.
func (s *Service) RegisterPublic(mux *http.ServeMux, identities *identity.Service) {
	s.settings(mux, identities)
	identities.Public(mux, "GET /api/0/organizations/{org}/projects/", identity.ReadProjects, s.listPublic)
	identities.Public(mux, "GET /api/0/projects/{org}/{project}/", identity.ReadProjects, s.getPublic)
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
			select id from active_projects where organization_id = $1 and (slug = wanted.name or id::text = wanted.name)
			order by slug = wanted.name desc limit 1
		) p`, organizationID, known)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[int64])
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
		"firstEvent": p.FirstEventAt, "status": "active", "hasAccess": true, "isMember": true, "isBookmarked": false,
		"isInternal": false, "isPublic": false, "features": []string{}, "teams": []string{},
	}
}

func (s *Service) listPublic(w http.ResponseWriter, r *http.Request) error {
	rows, err := s.db.Query(r.Context(), selectProject+" order by lower(p.name), p.id", identity.From(r.Context()).Organization.ID)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, s.scan)
	if err != nil {
		return err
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
	rows, err := s.db.Query(r.Context(), selectProject+" and p.id = $2", organization.ID, id)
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
