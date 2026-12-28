package identity

import (
	"net/http"
	"strconv"

	"github.com/jerolan/failsafe/internal/httpapi"
)

func ownSettings(w http.ResponseWriter, r *http.Request) bool {
	w.Header().Set("Cache-Control", "no-store")
	key := r.PathValue("account")
	return key == "me" || key == strconv.FormatInt(From(r.Context()).UserID, 10)
}

func (s *Service) notifications(w http.ResponseWriter, r *http.Request) error {
	if !ownSettings(w, r) {
		return httpapi.ErrNotFound
	}
	id := From(r.Context()).UserID
	var data struct {
		Enabled *bool `json:"subscribeByDefault"`
	}
	if r.Method == "PUT" {
		if err := httpapi.Read(w, r, &data); err != nil {
			return err
		}
		if data.Enabled == nil {
			return httpapi.Fail(400, "Choose a default")
		}
		if _, err := s.db.Exec(r.Context(), "update users set subscribe_by_default=$2 where id=$1", id, data.Enabled); err != nil {
			return err
		}
	} else if err := s.db.QueryRow(r.Context(), "select subscribe_by_default from users where id=$1", id).Scan(&data.Enabled); err != nil {
		return err
	}
	return httpapi.Write(w, 200, data)
}

const visibleSubscriptions = ` from active_projects p join organizations o on o.id=p.organization_id
	join members m on m.organization_id=o.id and m.user_id=$1 where ` + canSeeProject

func (s *Service) projectNotifications(w http.ResponseWriter, r *http.Request) error {
	if !ownSettings(w, r) {
		return httpapi.ErrNotFound
	}
	ctx := r.Context()
	id := From(ctx).UserID
	if r.Method == "GET" {
		rows, err := s.db.Query(ctx, `select project_id::text, enabled::int from project_subscriptions
			where user_id=$1 and project_id in (select p.id`+visibleSubscriptions+`)`, id)
		if err != nil {
			return err
		}
		defer rows.Close()
		out := map[string]int{}
		for rows.Next() {
			var key string
			var status int
			if err := rows.Scan(&key, &status); err != nil {
				return err
			}
			out[key] = status
		}
		if err := rows.Err(); err != nil {
			return err
		}
		return httpapi.Write(w, 200, out)
	}
	var input map[string]*int
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	if len(input) != 1 {
		return httpapi.Fail(400, "Choose one project")
	}
	for key, value := range input {
		project, err := strconv.ParseInt(key, 10, 64)
		if err != nil || project <= 0 || value == nil || *value < -1 || *value > 1 {
			return httpapi.Fail(400, "Choose a project and a setting: -1, 0 or 1")
		}
		// Use the same snapshot for the grant and the change, including reset
		// when there is no override yet.
		var visible bool
		err = s.db.QueryRow(ctx, `with allowed as (select p.id`+visibleSubscriptions+` and p.id=$2),
			removed as (delete from project_subscriptions where user_id=$1 and project_id in (select id from allowed) and $3::int=-1),
			saved as (insert into project_subscriptions(user_id,project_id,enabled)
				select $1,id,$3::int=1 from allowed where $3::int<>-1
				on conflict(project_id,user_id) do update set enabled=excluded.enabled)
			select exists(select from allowed)`, id, project, *value).Scan(&visible)
		if err != nil {
			return err
		}
		if !visible {
			return httpapi.ErrNotFound
		}
	}
	w.WriteHeader(204)
	return nil
}
