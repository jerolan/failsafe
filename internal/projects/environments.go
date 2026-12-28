package projects

import (
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type environment struct {
	ID       int64  `json:"id"`
	Name     string `json:"name"`
	IsHidden bool   `json:"isHidden"`
}

func visibility(r *http.Request) (*bool, error) {
	hidden := false
	query := r.URL.Query()
	if !query.Has("visibility") {
		return &hidden, nil
	}
	switch query.Get("visibility") {
	case "all":
		return nil, nil
	case "hidden":
		hidden = true
	case "visible":
	default:
		return nil, httpapi.Invalid("visibility", "Choose visible, hidden or all")
	}
	return &hidden, nil
}

func (s *Service) environments(w http.ResponseWriter, r *http.Request, id int64) error {
	hidden, err := visibility(r)
	if err != nil {
		return err
	}
	rows, err := s.db.Query(r.Context(), `select id, name, is_hidden from project_environments
		where project_id = $1 and ($2::boolean is null or is_hidden = $2) order by name`, id, hidden)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[environment])
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, all)
}

func (s *Service) organizationEnvironments(w http.ResponseWriter, r *http.Request) error {
	hidden, err := visibility(r)
	if err != nil {
		return err
	}
	// A shared name can qualify for both lists. Keep its ID independent of the filter.
	rows, err := s.db.Query(r.Context(), `select min(e.id), e.name from project_environments e
		join `+identity.Projects(r.Context())+` p on p.id = e.project_id where p.organization_id = $1
		group by e.name having $2::boolean is null or bool_or(e.is_hidden = $2) order by e.name`,
		identity.From(r.Context()).Organization.ID, hidden)
	if err != nil {
		return err
	}
	type item struct {
		ID   int64  `json:"id"`
		Name string `json:"name"`
	}
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[item])
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, all)
}

func (s *Service) setEnvironment(w http.ResponseWriter, r *http.Request, id int64) error {
	var in struct {
		Name     string `json:"name"`
		IsHidden *bool  `json:"isHidden"`
	}
	if err := httpapi.Read(w, r, &in); err != nil {
		return err
	}
	if in.IsHidden == nil {
		return httpapi.Invalid("isHidden", "Choose whether to hide this environment")
	}
	name := in.Name
	if r.PathValue("org") != "" {
		name = r.PathValue("environment")
	}
	// Sentry reserves the public path segment none for the unnamed environment.
	if !httpapi.IsText(name) || (name == "none" && r.PathValue("org") != "") {
		return httpapi.ErrNotFound
	}
	var e environment
	err := s.db.QueryRow(r.Context(), `update project_environments set is_hidden = $3
		where project_id = $1 and name = $2 returning id, name, is_hidden`, id, name, *in.IsHidden).Scan(&e.ID, &e.Name, &e.IsHidden)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, e)
}
