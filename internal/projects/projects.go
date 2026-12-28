// Package projects owns projects and their DSNs.
package projects

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/privacy"
)

// Platforms are the values that have setup instructions in the UI. An empty
// platform means another one.
var Platforms = []string{"", "javascript", "node", "python", "go"}

// Service manages projects.
type Service struct {
	db        *pgxpool.Pool
	publicURL string
}

// New returns the project service. DSNs contain the public URL.
func New(db *pgxpool.Pool, publicURL string) *Service {
	return &Service{db: db, publicURL: publicURL}
}

// Project is one monitored application.
type Project struct {
	privacy.Settings
	ID           int64      `json:"id"`
	Name         string     `json:"name"`
	Slug         string     `json:"slug"`
	Platform     string     `json:"platform"`
	CreatedAt    time.Time  `json:"created_at"`
	FirstEventAt *time.Time `json:"first_event_at"`
	DSN          string     `json:"dsn"`
}

// Register adds the routes of the private API.
func (s *Service) Register(mux httpapi.Registrar) {
	s.settings(mux, nil)
	mux.Handle("GET /internal/limits", httpapi.Handler(s.limits))
	mux.Handle("PUT /internal/limits", identity.Scoped(identity.WriteProjects, s.setLimits))
	mux.Handle("GET /internal/projects", httpapi.Handler(s.list))
	mux.Handle("POST /internal/projects", identity.Scoped(identity.WriteProjects, s.create))
	mux.Handle("GET /internal/projects/{slug}", httpapi.Handler(s.get))
}

const selectProject = `
	select p.id, p.name, p.slug, p.platform, p.created_at, p.first_event_at, p.privacy,
		coalesce((select replace(k.public_key::text, '-', '') from project_keys k where k.project_id = p.id and k.public_key is not null order by k.id limit 1), '')
	from active_projects p where p.organization_id = $1`

func (s *Service) scan(row pgx.CollectableRow) (Project, error) {
	var p Project
	var key string
	err := row.Scan(&p.ID, &p.Name, &p.Slug, &p.Platform, &p.CreatedAt, &p.FirstEventAt, &p.Settings, &key)
	if key != "" {
		p.DSN = s.dsn(p.ID, key)
	}
	return p, err
}

func (s *Service) dsn(id int64, key string) string {
	address, err := url.Parse(s.publicURL)
	if err != nil {
		return "" // The settings check makes this impossible.
	}
	address.User = url.User(key)
	address.Path = fmt.Sprintf("/%d", id)
	return address.String()
}

func (s *Service) list(w http.ResponseWriter, r *http.Request) error {
	rows, err := s.db.Query(r.Context(), selectProject+" order by lower(p.name), p.id", identity.From(r.Context()).Organization.ID)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, s.scan)
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, all)
}

func (s *Service) get(w http.ResponseWriter, r *http.Request) error {
	project, err := s.find(r.Context(), identity.From(r.Context()).Organization.ID, r.PathValue("slug"))
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, project)
}

func (s *Service) find(ctx context.Context, organizationID int64, slug string) (Project, error) {
	rows, err := s.db.Query(ctx, selectProject+` and (p.slug = $2 or p.id = (
		select project_id from project_aliases where organization_id = $1 and slug = $2
	)) order by p.slug = $2 desc limit 1`, organizationID, slug)
	if err != nil {
		return Project{}, err
	}
	project, err := pgx.CollectExactlyOneRow(rows, s.scan)
	if errors.Is(err, pgx.ErrNoRows) {
		return Project{}, httpapi.ErrNotFound
	}
	return project, err
}

func (s *Service) create(w http.ResponseWriter, r *http.Request) error {
	var input struct{ Name, Platform string }
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	name := strings.TrimSpace(input.Name)
	if !validName(name) {
		return httpapi.Invalid("name", "Enter a project name of up to 100 characters")
	}
	if !slices.Contains(Platforms, input.Platform) {
		return httpapi.Invalid("platform", "Choose a platform from the list")
	}
	base := httpapi.Slug(name)
	if base == "" || reserved(base) { // The UI uses /projects/new.
		base = strings.TrimPrefix(base+"-project", "-")
	}

	organizationID := identity.From(r.Context()).Organization.ID
	for attempt := 1; attempt <= 100; attempt++ {
		slug := base
		if attempt > 1 {
			slug = fmt.Sprintf("%s-%d", base, attempt)
		}
		_, err := s.db.Exec(r.Context(), `
			with p as (insert into projects (organization_id, name, slug, platform) values ($1, $2, $3, $4) returning id)
			insert into project_keys (project_id) select id from p`, organizationID, name, slug, input.Platform)
		var conflict *pgconn.PgError
		if errors.As(err, &conflict) && conflict.ConstraintName == "projects_organization_id_slug_key" {
			continue
		}
		if err != nil {
			return err
		}
		project, err := s.find(r.Context(), organizationID, slug)
		if err != nil {
			return err
		}
		return httpapi.Write(w, http.StatusCreated, project)
	}
	return httpapi.Invalid("name", "Too many projects have this name. Choose another name")
}
