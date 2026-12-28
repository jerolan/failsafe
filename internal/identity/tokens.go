package identity

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

// Scopes of an API token. The names are the same as in Sentry.
const (
	ReadEvents       = "event:read"
	WriteEvents      = "event:write"
	AdminEvents      = "event:admin"
	ReadOrganization = "org:read"
	ReadProjects     = "project:read"
	WriteProjects    = "project:write"
	AdminProjects    = "project:admin"
	ManageReleases   = "project:releases"
)

const AdminOrganization = "org:admin"
const WriteOrganization = "org:write"

var scopes = []string{ReadTeams, WriteTeams, AdminTeams, ReadMembers, WriteMembers, AdminMembers, ReadOrganization, WriteOrganization, AdminOrganization, ReadProjects, ManageReleases, WriteProjects, AdminProjects, ReadEvents, WriteEvents, AdminEvents}

// Token lets a program use the public API for its user.
type Token struct {
	ID        int64     `json:"id"`
	Name      string    `json:"name"`
	Scopes    []string  `json:"scopes"`
	CreatedAt time.Time `json:"created_at"`
}

// RegisterTokens adds the routes that manage the tokens of the member.
func (s *Service) RegisterTokens(mux httpapi.Registrar) {
	mux.Handle("GET /internal/tokens", httpapi.Handler(s.listTokens))
	mux.Handle("POST /internal/tokens", httpapi.Handler(s.createToken))
	mux.Handle("DELETE /internal/tokens/{id}", httpapi.Handler(s.revokeToken))
}

func (s *Service) listTokens(w http.ResponseWriter, r *http.Request) error {
	rows, err := s.db.Query(r.Context(), "select id, name, scopes, created_at from api_tokens where user_id = $1 order by id desc", From(r.Context()).UserID)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Token])
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, all)
}

func (s *Service) createToken(w http.ResponseWriter, r *http.Request) error {
	var input struct {
		Name   string
		Scopes []string
	}
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	name := strings.TrimSpace(input.Name)
	if name == "" || utf8.RuneCountInString(name) > 100 || !httpapi.IsText(name) {
		return httpapi.Invalid("name", "Enter a token name of up to 100 characters")
	}
	slices.Sort(input.Scopes)
	token := Token{Name: name, Scopes: slices.Compact(input.Scopes)}
	if len(token.Scopes) == 0 {
		return httpapi.Invalid("scopes", "Select one scope or more")
	}
	for _, scope := range token.Scopes {
		if !slices.Contains(scopes, scope) {
			return httpapi.Invalid("scopes", "The scopes must be from this list: "+strings.Join(scopes, ", "))
		}
	}
	secret := make([]byte, 32)
	_, _ = rand.Read(secret) // It never returns an error.
	text := hex.EncodeToString(secret)
	cookie, _ := r.Cookie(sessionCookie)
	err := s.db.QueryRow(r.Context(), `with actor as materialized (select id from users where id=$1 and not suspended for share)
		insert into api_tokens (user_id, name, token_hash, scopes) select a.id,$2,$3,$4 from actor a join sessions s on s.user_id=a.id
		where s.token_hash=$5 and s.expires_at>clock_timestamp() for share of s returning id, created_at`,
		From(r.Context()).UserID, token.Name, hashToken(text), token.Scopes, hashToken(cookie.Value)).Scan(&token.ID, &token.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.Fail(401, "Log in to continue")
	}
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusCreated, struct {
		Token
		Secret string `json:"token"`
	}{token, text})
}

func (s *Service) revokeToken(w http.ResponseWriter, r *http.Request) error {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		return httpapi.ErrNotFound
	}
	tag, err := s.db.Exec(r.Context(), "delete from api_tokens where id = $1 and user_id = $2", id, From(r.Context()).UserID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return httpapi.ErrNotFound
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

type tokenKey struct{}

// Public adds a route of the public API, which needs a token with the scope. An
// empty scope accepts all tokens. If the path has an {org}, which is a slug or
// an ID, the member is in that organization.
func (s *Service) Public(mux httpapi.Registrar, route, scope string, next httpapi.Handler) {
	handler := httpapi.Handler(func(w http.ResponseWriter, r *http.Request) error {
		if (route == "GET /api/0/users/me/" || route == "GET /api/0/users/") && r.Header.Get("Authorization") == "" {
			s.account(next).ServeHTTP(w, r)
			return nil
		}
		// The database reads each token again, so a revoked token stops on all
		// replicas.
		kind, secret, _ := strings.Cut(r.Header.Get("Authorization"), " ")
		var granted []string
		var m Member
		var id *int64
		var name, slug, role *string
		org := r.PathValue("org")
		// Legacy issue URLs have no organization segment. An explicit header
		// constrains them too; without one the global issue ID selects its owner.
		if org == "" && r.PathValue("issue") != "" {
			org = r.Header.Get("X-Organization")
		}
		if !httpapi.IsText(org) {
			return httpapi.ErrNotFound
		}
		err := pgx.ErrNoRows
		var issue int64
		if org == "" {
			issue, _ = strconv.ParseInt(r.PathValue("issue"), 10, 64)
		}
		if strings.EqualFold(kind, "Bearer") {
			err = s.db.QueryRow(r.Context(), `
				select t.scopes, coalesce(o.open_membership,false), coalesce(o.membership,0), u.id, u.email, u.name, o.role, o.id, o.name, o.slug
				from api_tokens t join users u on u.id = t.user_id
				left join lateral (
					select o.id, o.name, o.slug, o.open_membership, m.role, m.id as membership from members m join organizations o on o.id = m.organization_id
					where (o.delete_after is null or ($4 and m.role='owner')) and m.user_id = u.id and ($2 = '' or o.slug = $2 or o.id::text = $2 or o.id = (select organization_id from organization_aliases where slug = $2))
					and ($3::bigint = 0 or o.id = (select p.organization_id from issues i join projects p on p.id = i.project_id where i.id = $3::bigint))
					order by o.slug = $2 desc, m.created_at limit 1
				) o on true
				where not u.suspended and t.token_hash = $1`, hashToken(strings.TrimSpace(secret)), org, issue, route == "PUT /api/0/organizations/{org}/").
				Scan(&granted, &m.OpenMembership, &m.ID, &m.UserID, &m.Email, &m.Name, &role, &id, &name, &slug)
		}
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Fail(http.StatusUnauthorized, "The API token is not valid. Create a token in Failsafe and set SENTRY_AUTH_TOKEN")
		}
		if err != nil {
			return err
		}
		orgRead := scope == ReadOrganization && slices.Contains(granted, WriteOrganization) ||
			(scope == ReadOrganization || scope == WriteOrganization) && slices.Contains(granted, AdminOrganization)
		memberScope := scope == ReadMembers && slices.Contains(granted, WriteMembers) ||
			(scope == ReadMembers || scope == WriteMembers) && slices.Contains(granted, AdminMembers)
		teamScope := scope == ReadTeams && slices.Contains(granted, WriteTeams) ||
			(scope == ReadTeams || scope == WriteTeams) && slices.Contains(granted, AdminTeams)
		if scope != "" && !teamScope && !memberScope && !orgRead && !slices.Contains(granted, scope) && !higherProjectScope(granted, scope) && !higherEventScope(granted, scope) {
			return httpapi.Fail(http.StatusForbidden, fmt.Sprintf("The API token does not have the scope %s", scope))
		}
		if id == nil && route != "GET /api/0/organizations/" && route != "POST /api/0/organizations/" && route != "GET /api/0/" && route != "GET /api/0/users/me/" && route != "GET /api/0/users/" {
			return httpapi.ErrNotFound
		}
		if id != nil {
			m.Role, m.Organization = *role, Organization{ID: *id, Name: *name, Slug: *slug}
			if r.Method == http.MethodGet && r.PathValue("org") != "" && org != *slug && org != strconv.FormatInt(*id, 10) {
				parts := strings.Split(r.URL.EscapedPath(), "/")
				parts[4] = *slug
				location := strings.Join(parts, "/")
				if r.URL.RawQuery != "" {
					location += "?" + r.URL.RawQuery
				}
				w.Header().Set("Location", location)
				extra := map[string]string{"slug": *slug, "url": location}
				return httpapi.Write(w, 302, map[string]any{"slug": *slug, "detail": map[string]any{"extra": extra}})
			}
		}
		ctx := context.WithValue(r.Context(), contextKey{}, &m)
		r = r.WithContext(context.WithValue(ctx, tokenKey{}, granted))
		if r.PathValue("org") != "" || r.PathValue("issue") != "" {
			return Scoped(scope, next)(w, r)
		}
		return next(w, r)
	})
	// Clients write the path with and without the last slash.
	mux.Handle(route+"{$}", handler)
	mux.Handle(strings.TrimSuffix(route, "/"), handler)
}

// RegisterPublic adds the routes of the Sentry API for users and organizations.
func (s *Service) RegisterPublic(mux httpapi.Registrar) {
	s.Public(mux, "GET /api/0/", "", func(w http.ResponseWriter, r *http.Request) error {
		return httpapi.Write(w, http.StatusOK, map[string]any{
			"version": "0", "user": publicUser(r), "auth": map[string]any{"scopes": r.Context().Value(tokenKey{})},
		})
	})
	s.registerProfile(mux)
	s.Public(mux, "DELETE /api/0/organizations/{org}/", AdminOrganization, s.deleteOrganization)
	s.Public(mux, "POST /api/0/organizations/", WriteOrganization, s.saveOrganization)
	s.Public(mux, "PUT /api/0/organizations/{org}/", WriteOrganization, s.saveOrganization)
	s.Public(mux, "GET /api/0/organizations/", ReadOrganization, s.listOrganizations)
	s.Public(mux, "GET /api/0/organizations/{org}/", ReadOrganization, s.getOrganization)
}

func publicUser(r *http.Request) map[string]any {
	m := From(r.Context())
	name := m.Name
	if name == "" {
		name = m.Email
	}
	return map[string]any{"id": strconv.FormatInt(m.UserID, 10), "email": m.Email, "username": m.Email, "name": name, "isActive": true}
}

const selectOrganization = `
	select o.id, o.name, o.slug, o.created_at from organizations o join members m on m.organization_id = o.id
	where o.delete_after is null and m.user_id = $1 `

func scanPublicOrganization(row pgx.CollectableRow) (map[string]any, error) {
	var id int64
	var name, slug string
	var created time.Time
	err := row.Scan(&id, &name, &slug, &created)
	return publicOrganization(id, name, slug, created), err
}

func publicOrganization(id int64, name, slug string, created time.Time) map[string]any {
	return map[string]any{
		"id": strconv.FormatInt(id, 10), "name": name, "slug": slug, "dateCreated": created, "isEarlyAdopter": false,
		"require2FA": false, "requireEmailVerification": false, "status": map[string]string{"id": "active", "name": "active"}, "features": []string{},
	}
}

func (s *Service) listOrganizations(w http.ResponseWriter, r *http.Request) error {
	all, err := s.organizations(r, From(r.Context()).UserID)
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, all)
}

func (s *Service) organizations(r *http.Request, user int64) ([]map[string]any, error) {
	rows, err := s.db.Query(r.Context(), selectOrganization+"order by o.name, o.id", user)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, scanPublicOrganization)
}

func (s *Service) getOrganization(w http.ResponseWriter, r *http.Request) error {
	m := From(r.Context())
	organization, err := organizationDetail(r.Context(), s.db, m.UserID, m.Organization.ID)
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, organization)
}

func higherEventScope(granted []string, scope string) bool {
	return scope == ReadEvents && slices.Contains(granted, WriteEvents) ||
		(scope == ReadEvents || scope == WriteEvents) && slices.Contains(granted, AdminEvents)
}

func higherProjectScope(granted []string, scope string) bool {
	return (scope == ReadProjects && slices.Contains(granted, WriteProjects)) ||
		((scope == ReadProjects || scope == WriteProjects) && slices.Contains(granted, AdminProjects))
}
