// Package issues shows the issues that the events of a project belong to.
package issues

import (
	"encoding/hex"
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/events"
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
	ID   int64  `json:"-"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// Register adds the routes of the private API.
func (s *Service) Register(mux *http.ServeMux) {
	mux.Handle("GET /internal/issues", httpapi.Handler(s.list))
	mux.Handle("GET /internal/issues/{issue}", httpapi.Handler(s.get))
	mux.Handle("GET /internal/issues/{issue}/events/{event}", httpapi.Handler(s.event))
}

// An issue has no events if two different events with one ID arrived at the
// same time.
const selectIssues = `
	select i.id, i.title, i.culprit, i.level, p.id, p.name, p.slug, i.event_count, i.first_seen, i.last_seen
	from issues i join projects p on p.id = i.project_id
	where p.organization_id = $1 and i.event_count > 0 `

func scan(row pgx.CollectableRow) (i Issue, err error) {
	err = row.Scan(&i.ID, &i.Title, &i.Culprit, &i.Level, &i.Project.ID, &i.Project.Name, &i.Project.Slug, &i.EventCount, &i.FirstSeen, &i.LastSeen)
	return i, err
}

// find returns the issue in the address, if it belongs to the organization of
// the member.
func (s *Service) find(r *http.Request) (Issue, error) {
	id, err := strconv.ParseInt(r.PathValue("issue"), 10, 64)
	if err != nil {
		return Issue{}, httpapi.ErrNotFound
	}
	rows, err := s.db.Query(r.Context(), selectIssues+"and i.id = $2", identity.From(r.Context()).Organization.ID, id)
	if err != nil {
		return Issue{}, err
	}
	issue, err := pgx.CollectExactlyOneRow(rows, scan)
	if errors.Is(err, pgx.ErrNoRows) {
		err = httpapi.ErrNotFound
	}
	return issue, err
}

func (s *Service) get(w http.ResponseWriter, r *http.Request) error {
	issue, err := s.find(r)
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, issue)
}

// event returns one event of an issue. The ID "latest" is the last event.
func (s *Service) event(w http.ResponseWriter, r *http.Request) error {
	issue, err := s.find(r)
	if err != nil {
		return err
	}
	var id *[16]byte
	if text := r.PathValue("event"); text != "latest" {
		value, err := hex.DecodeString(text)
		if err != nil || len(value) != 16 {
			return httpapi.ErrNotFound
		}
		id = (*[16]byte)(value)
	}
	position, data, err := events.Find(r.Context(), s.db, issue.Project.ID, issue.ID, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	detail, err := events.ReadDetail(data)
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, struct {
		events.Position
		events.Detail
	}{position, detail})
}

// list returns the issues with the most recent events.
func (s *Service) list(w http.ResponseWriter, r *http.Request) error {
	rows, err := s.db.Query(r.Context(), selectIssues+"order by i.last_seen desc, i.id desc limit 100", identity.From(r.Context()).Organization.ID)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, scan)
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, all)
}
