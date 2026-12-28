package identity

import (
	_ "embed"
	"errors"
	"net/http"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

// Match the method and the registered pattern, never a user-controlled prefix.
// The route inventory test requires a decision for every new endpoint.
//go:embed organization-routes.txt
var organizationRoutes string

var routeAccess = func() map[string]string {
	routes := make(map[string]string)
	for line := range strings.SplitSeq(organizationRoutes, "\n") {
		decision, route, _ := strings.Cut(line, " ")
		routes[route] = decision
	}
	return routes
}()

func organizationAccess(pattern string) string {
	return routeAccess[strings.TrimSuffix(strings.TrimSuffix(pattern, "{$}"), "/")]
}

func cappedRole(role string) string {
	if role == "owner" {
		return "manager"
	}
	return role
}

func organizationScopes(role string) []string {
	return slices.DeleteFunc(slices.Clone(roleScopes[cappedRole(role)]), func(scope string) bool {
		return scope == WriteMembers || scope == AdminMembers
	})
}

func (s *Service) organizationSession(r *http.Request, token, slug string) (*Member, error) {
	var m Member
	err := s.db.QueryRow(r.Context(), `select m.id,m.user_id,o.id,o.slug,o.name,o.open_membership,m.role,i.id,p.name,
		coalesce(provider_label(o.id,u.id,i.id),u.email),can_onboard(u.id,i.id),u.name,u.timezone,u.clock_24,u.theme,u.stack_order,
		case when i.provisioned and u.email='member:'||u.id then u.email else '' end
		from sessions s join organization_identities i on i.id=s.identity_id and i.user_id=s.user_id
		join organization_providers p on p.id=i.provider_id
		join members m on m.id=i.member_id and m.user_id=s.user_id and m.organization_id=i.organization_id
		join organizations o on o.id=m.organization_id join users u on u.id=m.user_id
		where s.token_hash=$1 and s.expires_at>now() and not u.suspended and o.delete_after is null`, loginDigest(token)).
		Scan(&m.ID, &m.UserID, &m.Organization.ID, &m.Organization.Slug, &m.Organization.Name, &m.OpenMembership,
			&m.Role, &m.identity, &m.Provider, &m.Email, &m.Onboarding, &m.Name, &m.Options.Timezone,
			&m.Options.Clock24Hours, &m.Options.PreferredTheme, &m.Options.StackOrder, &m.Account)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if slug != "" && slug != m.Organization.Slug {
		return nil, httpapi.ErrNotFound
	}
	decision := organizationAccess(r.Pattern)
	if decision != "allow" && !(decision == "onboard" && m.Onboarding) {
		return nil, httpapi.ErrNotFound
	}
	m.Scoped, m.Role = true, cappedRole(m.Role)
	m.Scopes, m.Assignable = organizationScopes(m.Role), []string{}
	m.Mail = s.Mailer != nil
	if !m.Onboarding {
		m.Options = preferences{Timezone: "UTC", PreferredTheme: "system", StackOrder: -1}
	}
	return &m, nil
}
