package projects

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

func (s *Service) settings(mux httpapi.Registrar, auth *identity.Service) {
	register := func(method, suffix, scope string, handle func(http.ResponseWriter, *http.Request, int64) error) {
		h := httpapi.Handler(func(w http.ResponseWriter, r *http.Request) error {
			member := identity.From(r.Context())
			if scope != identity.ReadProjects && member.Role != "owner" && member.Role != "admin" {
				return httpapi.Fail(403, "Only an owner or admin can change project settings")
			}
			var id int64
			var err error
			if auth == nil {
				p, e := s.find(r.Context(), member.Organization.ID, r.PathValue("slug"))
				id, err = p.ID, e
			} else {
				id, err = InPath(r, s.db)
			}
			if err != nil {
				return err
			}
			return handle(w, r, id)
		})
		if auth == nil {
			mux.Handle(method+" /internal/projects/{slug}"+suffix, h)
		} else {
			if method == "GET" {
				h = RedirectMoved(s.db, h)
			}
			auth.Public(mux, method+" /api/0/projects/{org}/{project}"+suffix+"/", scope, h)
		}
	}
	register("GET", "/environments", identity.ReadProjects, s.environments)
	if auth == nil {
		// Browsers normalize names like . and .. in paths. Send the name in the body.
		register("PUT", "/environments", identity.WriteProjects, s.setEnvironment)
	} else {
		register("PUT", "/environments/{environment}", identity.WriteProjects, s.setEnvironment)
	}
	register("GET", "/source-links", identity.ReadProjects, s.sourceLinks)
	register("POST", "/source-links", identity.WriteProjects, s.sourceLinks)
	register("DELETE", "/source-links/{mapping}", identity.WriteProjects, s.sourceLinks)
	register("PUT", "", identity.WriteProjects, s.update)
	register("DELETE", "", identity.AdminProjects, s.remove)
	register("GET", "/keys", identity.ReadProjects, s.keys)
	register("POST", "/keys", identity.WriteProjects, s.keys)
	register("GET", "/keys/{key}", identity.ReadProjects, s.keys)
	register("PUT", "/keys/{key}", identity.WriteProjects, s.keys)
	register("DELETE", "/keys/{key}", identity.AdminProjects, s.keys)
}

var slugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,99}$`)

func reserved(slug string) bool {
	switch slug {
	case "new", "api-keys", "audit-log", "auth", "members", "projects", "rate-limits", "repos", "settings", "teams", "billing", "payments", "legal", "subscription", "support", "integrations", "developer-settings", "usage":
		return true
	}
	return false
}

func validName(name string) bool {
	return strings.TrimSpace(name) != "" && httpapi.IsText(name) && utf8.RuneCountInString(name) <= 100
}

func (s *Service) update(w http.ResponseWriter, r *http.Request, id int64) error {
	type changes struct {
		DataScrubber         *bool     `json:"dataScrubber,omitempty"`
		DataScrubberDefaults *bool     `json:"dataScrubberDefaults,omitempty"`
		SafeFields           *[]string `json:"safeFields,omitempty"`
		SensitiveFields      *[]string `json:"sensitiveFields,omitempty"`
		ScrubEmails          *bool     `json:"scrubEmails,omitempty"`
		ScrubIPAddresses     *bool     `json:"scrubIPAddresses,omitempty"`
	}
	var in struct {
		Name, Slug, Platform *string
		changes
	}
	if err := httpapi.Read(w, r, &in); err != nil {
		return err
	}
	if in.Name != nil && !validName(*in.Name) {
		return httpapi.Invalid("name", "Enter a name of up to 100 characters")
	}
	if in.Slug != nil && (!slugPattern.MatchString(*in.Slug) || reserved(*in.Slug)) {
		return httpapi.Invalid("slug", "Choose an available slug with lowercase letters, numbers, underscores or hyphens")
	}
	if in.Platform != nil && !slices.Contains(Platforms, *in.Platform) {
		return httpapi.Invalid("platform", "Choose a platform from the list")
	}
	for key, fields := range map[string]*[]string{"safeFields": in.SafeFields, "sensitiveFields": in.SensitiveFields} {
		if fields == nil {
			continue
		}
		if len(*fields) > 32 {
			return httpapi.Invalid(key, "Enter up to 32 fields")
		}
		for _, field := range *fields {
			if !httpapi.IsText(field) || strings.TrimSpace(field) != field || len(field) == 0 || len(field) > 64 || strings.Contains(field, ",") {
				return httpapi.Invalid(key, "Use field names of 1 to 64 bytes without commas or surrounding spaces")
			}
		}
	}
	var slug string
	err := s.db.QueryRow(r.Context(), `update active_projects set name = coalesce(trim($2), name),
		slug = coalesce($3, slug), platform = coalesce($4, platform), privacy = privacy || $5::jsonb
		where id = $1 returning slug`, id, in.Name, in.Slug, in.Platform, in.changes).Scan(&slug)
	var conflict *pgconn.PgError
	if errors.As(err, &conflict) && conflict.Code == "23505" {
		return httpapi.Invalid("slug", "This slug is already in use")
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	p, err := s.find(r.Context(), identity.From(r.Context()).Organization.ID, slug)
	if err != nil {
		return err
	}
	if r.PathValue("org") != "" {
		return httpapi.Write(w, 200, public(p))
	}
	return httpapi.Write(w, 200, p)
}

func (s *Service) remove(w http.ResponseWriter, r *http.Request, id int64) error {
	var name *string
	if r.PathValue("org") == "" {
		var in struct{ Name string }
		if err := httpapi.Read(w, r, &in); err != nil {
			return err
		}
		name = &in.Name
	}
	var removed int64
	err := s.db.QueryRow(r.Context(), `with gone as (
		update projects set deleting_at = now(), slug = '$deleted-' || id
		where id = $1 and deleting_at is null and ($2::text is null or name = $2) returning id
	), revoked as (delete from project_keys where project_id in (select id from gone)) select id from gone`, id, name).Scan(&removed)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.Invalid("name", "Type the current project name to confirm")
	}
	if err == nil {
		w.WriteHeader(204)
	}
	return err
}

const keyFields = `replace(coalesce(public_key, disabled_key)::text, '-', ''), label, public_key is not null, created_at, rate_limit`

func (s *Service) keys(w http.ResponseWriter, r *http.Request, project int64) error {
	var in struct {
		Name      *string
		IsActive  *bool
		RateLimit json.RawMessage
	}
	if r.Method == "POST" || r.Method == "PUT" {
		if err := httpapi.Read(w, r, &in); err != nil {
			return err
		}
		if len(in.RateLimit) > 0 && string(in.RateLimit) != "null" {
			var limit struct {
				Count  *int64 `json:"count"`
				Window *int   `json:"window"`
			}
			if json.Unmarshal(in.RateLimit, &limit) != nil || (limit.Count != nil && *limit.Count < 0) || (limit.Window != nil && (*limit.Window < 0 || *limit.Window > 86400)) {
				return httpapi.Invalid("rateLimit", "Enter a nonnegative count and a window of 0 to 86400 seconds")
			}
			// Sentry treats either zero on a project key as unlimited.
			if limit.Count == nil || *limit.Count == 0 || limit.Window == nil || *limit.Window == 0 {
				in.RateLimit = json.RawMessage("null")
			} else {
				in.RateLimit, _ = json.Marshal(limit)
			}
		}
		if in.Name != nil && !validName(*in.Name) {
			return httpapi.Invalid("name", "Enter a name of up to 100 characters")
		}
	}
	ctx := r.Context()
	key := r.PathValue("key")
	if !httpapi.IsText(key) {
		return httpapi.ErrNotFound
	}
	const where = ` where project_id = $1 and replace(coalesce(public_key, disabled_key)::text, '-', '') = $2`
	status := 200
	var rows pgx.Rows
	var err error
	switch r.Method {
	case "POST":
		status = 201
		rows, err = s.db.Query(ctx, `insert into project_keys (project_id, label, rate_limit)
			select id, coalesce($2, 'Default'), nullif($3::jsonb, 'null') from active_projects where id = $1 for update returning `+keyFields, project, in.Name, in.RateLimit)
	case "PUT":
		rows, err = s.db.Query(ctx, `update project_keys set label = coalesce($3, label),
			rate_limit = nullif(coalesce($5::jsonb, rate_limit), 'null'),
			window_start = case when $5 is null or $5->'window'=rate_limit->'window' then window_start end,
			public_key = case when coalesce($4, public_key is not null) then coalesce(public_key, disabled_key) end,
			disabled_key = case when not coalesce($4, public_key is not null) then coalesce(public_key, disabled_key) end`+where+` returning `+keyFields, project, key, in.Name, in.IsActive, in.RateLimit)
	case "DELETE":
		tag, err := s.db.Exec(ctx, `delete from project_keys`+where, project, key)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpapi.ErrNotFound
		}
		w.WriteHeader(204)
		return nil
	default:
		if key == "" {
			rows, err = s.db.Query(ctx, `select `+keyFields+` from project_keys where project_id = $1 order by id`, project)
		} else {
			rows, err = s.db.Query(ctx, `select `+keyFields+` from project_keys`+where, project, key)
		}
	}
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (map[string]any, error) {
		var id, label string
		var active bool
		var created time.Time
		var limit json.RawMessage
		err := row.Scan(&id, &label, &active, &created, &limit)
		return map[string]any{"id": id, "public": id, "name": label, "isActive": active, "dateCreated": created,
			"rateLimit": limit, "projectId": project, "dsn": map[string]string{"public": s.dsn(project, id)}}, err
	})
	if err != nil {
		return err
	}
	if key == "" && r.Method == "GET" {
		return httpapi.Write(w, status, all)
	}
	if len(all) == 0 {
		return httpapi.ErrNotFound
	}
	return httpapi.Write(w, status, all[0])
}
