// Package issues shows the issues that the events of a project belong to.
package issues

import (
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

// Service reads issues. The package events creates them.
type Service struct{ db *pgxpool.Pool }

// New returns the issue service.
func New(db *pgxpool.Pool) *Service { return &Service{db: db} }

// Issue is a set of events with the same fingerprint.
type Issue struct {
	ID         int64     `json:"id"`
	Title      string    `json:"title"`
	Culprit    string    `json:"culprit"`
	Level      string    `json:"level"`
	Project    Project   `json:"project"`
	EventCount int64     `json:"event_count"`
	FirstSeen  time.Time `json:"first_seen"`
	LastSeen   time.Time `json:"last_seen"`
}

// Project is the project of an issue.
type Project struct {
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// Register adds the routes of the private API.
func (s *Service) Register(mux *http.ServeMux) {
	mux.Handle("GET /internal/issues", httpapi.Handler(s.list))
}

// list returns the issues with the most recent events. An issue has no events
// if two different events with one ID arrived at the same time.
func (s *Service) list(w http.ResponseWriter, r *http.Request) error {
	rows, err := s.db.Query(r.Context(), `
		select i.id, i.title, i.culprit, i.level, p.name, p.slug, i.event_count, i.first_seen, i.last_seen
		from issues i join projects p on p.id = i.project_id
		where p.organization_id = $1 and i.event_count > 0
		order by i.last_seen desc, i.id desc limit 100`, identity.From(r.Context()).Organization.ID)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (i Issue, err error) {
		err = row.Scan(&i.ID, &i.Title, &i.Culprit, &i.Level, &i.Project.Name, &i.Project.Slug, &i.EventCount, &i.FirstSeen, &i.LastSeen)
		return i, err
	})
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, all)
}
