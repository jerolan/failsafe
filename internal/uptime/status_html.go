package uptime

import (
	_ "embed"
	"errors"
	"html/template"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

//go:embed status.html
var statusHTML string

var statusTemplate = template.Must(template.New("status").Parse(statusHTML))

type serviceState struct {
	Name    string
	State   string
	Changed *time.Time
}

func (s *Service) showPage(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'")
	ctx := r.Context()
	var page struct {
		Title    string
		Services []serviceState
	}
	// Read publication, selection and state in one snapshot. Never hydrate the
	// application here: even the query result contains only display fields.
	const query = `select m.name, (select coalesce(jsonb_agg(jsonb_build_object('Name',x.config->>'name',
		'State',case x.is_up when true then 'Up' when false then 'Down' else 'Unknown' end,'Changed',x.last_change)
		order by x.config->>'name',x.id),'[]') from status_services ss join monitors x on x.id=ss.monitor_id
		where ss.page_id=m.id and x.organization_id=m.organization_id and (x.project_id is null or exists
		(select from active_projects p where p.id=x.project_id)))
		from status_pages m join organizations o on o.id=m.organization_id
		where o.delete_after is null and o.slug=$1 and m.slug=$2 and `
	org, slug := r.PathValue("org"), r.PathValue("page")
	if !httpapi.IsText(org) || !httpapi.IsText(slug) {
		return httpapi.ErrNotFound
	}
	err := s.DB.QueryRow(ctx, query+`m.is_public`, org, slug).Scan(&page.Title, &page.Services)
	if actor := identity.From(ctx); errors.Is(err, pgx.ErrNoRows) && actor != nil {
		err = pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
			if err := identity.LockAccess(ctx, tx, identity.ReadOrganization); err != nil {
				return err
			}
			return tx.QueryRow(ctx, query+`m.organization_id=$3 and `+visiblePage(ctx), org, slug, actor.Organization.ID).Scan(&page.Title, &page.Services)
		})
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	return statusTemplate.Execute(w, page)
}
