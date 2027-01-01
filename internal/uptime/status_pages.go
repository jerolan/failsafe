package uptime

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

func (s *Service) registerPages(private, public httpapi.Registrar, auth *identity.Service) {
	for _, route := range []struct{ method, path, scope string }{
		{"GET", "", identity.ReadOrganization}, {"POST", "", identity.WriteProjects},
		{"PUT", "/{page}", identity.WriteProjects},
	} {
		private.Handle(route.method+" /internal/status-pages"+route.path, identity.Scoped(route.scope, s.pages))
		auth.Public(public, route.method+" /api/0/organizations/{org}/status-pages"+route.path+"/", route.scope, s.pages)
	}
	public.Handle("GET /status-pages/{org}/{page}/{$}", auth.Preview(s.showPage))
	public.Handle("GET /status-pages/{org}/{page}", auth.Preview(s.showPage))
}

// Do not let a partial view of a page authorize publishing hidden projects.
func visiblePage(ctx context.Context) string {
	return `not exists (select from status_services ss join monitors x on x.id=ss.monitor_id
		where ss.page_id=m.id and (x.organization_id<>m.organization_id or
		(x.project_id is not null and not exists (select from ` + identity.Projects(ctx) + ` p where p.id=x.project_id))))`
}

type pageInput struct {
	Name     string  `json:"name"`
	Public   *bool   `json:"isPublic"`
	Monitors []int64 `json:"monitors"`
}

func (s *Service) pages(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	org := identity.From(ctx).Organization.ID
	var in pageInput
	scope, status := identity.ReadOrganization, 200
	if r.Method != "GET" {
		scope = identity.WriteProjects
		if err := httpapi.ReadUpTo(1<<20, w, r, &in); err != nil {
			return err
		}
	}
	var result json.RawMessage
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		if err := identity.LockAccess(ctx, tx, scope); err != nil {
			return err
		}
		if r.Method == "GET" && r.PathValue("org") == "" && r.URL.Query().Get("choices") == "1" {
			return tx.QueryRow(ctx, `select coalesce(jsonb_agg(jsonb_build_object('id',x.id,'name',x.config->>'name','project',p.name)
				order by x.config->>'name',x.id),'[]') from monitors x left join `+identity.Projects(ctx)+` p on p.id=x.project_id
				where x.organization_id=$1 and (x.project_id is null or p.id is not null)`, org).Scan(&result)
		}
		query := `select jsonb_build_object('name',m.name,'slug',m.slug,'isPublic',m.is_public,'monitors',
			(select coalesce(jsonb_agg(jsonb_build_object('id',x.id,'name',x.config->>'name','isUp',x.is_up,'lastChange',x.last_change)
			order by x.id),'[]') from status_services ss join monitors x on x.id=ss.monitor_id where ss.page_id=m.id))
			from status_pages m where m.organization_id=$1 and ` + visiblePage(ctx)
		if r.Method == "GET" {
			if sort := r.URL.Query().Get("sort"); sort != "" && sort != "created" && sort != "-created" {
				return httpapi.Invalid("sort", "Sort pages by creation time")
			}
			var err error
			result, err = list(w, r, tx, org, query)
			return err
		}
		var id int64
		if r.Method == "POST" {
			status = 201
			in.Name = strings.TrimSpace(in.Name)
			slug := httpapi.Slug(in.Name)
			if slug == "" || !httpapi.IsText(in.Name) || utf8.RuneCountInString(in.Name) > 200 {
				return httpapi.Invalid("name", "Use 1 to 200 characters including a Latin letter or digit")
			}
			err := tx.QueryRow(ctx, `insert into status_pages(organization_id,name,slug,is_public) values($1,$2,$3,coalesce($4,false))
				on conflict do nothing returning id`, org, in.Name, slug, in.Public).Scan(&id)
			if errors.Is(err, pgx.ErrNoRows) {
				return httpapi.Fail(409, "This page address already exists. Choose another name.")
			}
			if err != nil {
				return err
			}
		} else {
			if err := tx.QueryRow(ctx, `select id from status_pages m where organization_id=$1 and slug=$2 for update`, org, r.PathValue("page")).Scan(&id); err != nil {
				return err
			}
			if err := tx.QueryRow(ctx, `update status_pages m set is_public=coalesce($2,is_public) where id=$1 and `+visiblePage(ctx)+` returning id`, id, in.Public).Scan(&id); err != nil {
				return err
			}
		}
		if in.Monitors != nil {
			if _, err := tx.Exec(ctx, `delete from status_services where page_id=$1`, id); err != nil {
				return err
			}
			tag, err := tx.Exec(ctx, `insert into status_services(page_id,monitor_id)
				select $1,x.id from monitors x left join `+identity.Projects(ctx)+` p on p.id=x.project_id
				where x.organization_id=$2 and x.id=any($3) and (x.project_id is null or p.id is not null) order by x.id for share of x`, id, org, in.Monitors)
			if err != nil {
				return err
			}
			if tag.RowsAffected() != int64(len(in.Monitors)) {
				return httpapi.Invalid("monitors", "Select available monitors only once")
			}
		}
		return tx.QueryRow(ctx, query+` and m.id=$2`, org, id).Scan(&result)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	return httpapi.Write(w, status, result)
}
