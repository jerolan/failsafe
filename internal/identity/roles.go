package identity

import (
	"net/http"
	"slices"
	"strconv"

	"github.com/jerolan/failsafe/internal/httpapi"
)

const (
	ReadTeams = "team:read"
	WriteTeams = "team:write"
	AdminTeams = "team:admin"
	ReadMembers  = "member:read"
	WriteMembers = "member:write"
	AdminMembers = "member:admin"
	WriteAlerts  = "alerts:write"
)

// Each role inherits the scopes of the roles below it.
var roles = []string{"member", "admin", "manager", "owner"}
var roleScopes = func() map[string][]string {
	member := []string{ReadTeams, ReadOrganization, ReadMembers, ReadProjects, ManageReleases, ReadEvents, WriteEvents, AdminEvents, WriteAlerts}
	admin := append(member, WriteTeams, AdminTeams, WriteProjects, AdminProjects)
	manager := append(admin, WriteOrganization, WriteMembers, AdminMembers)
	return map[string][]string{"member": member, "admin": admin, "manager": manager, "owner": append(manager, AdminOrganization)}
}()

var managingRoles = slices.DeleteFunc(slices.Clone(roles), func(role string) bool {
	return !slices.Contains(roleScopes[role], WriteOrganization)
})

func assignable(role string) []string {
	if !slices.Contains(roleScopes[role], WriteMembers) {
		return []string{}
	}
	return roles[:slices.Index(roles, role)+1]
}

func (m *Member) allows(scope string, r *http.Request) bool {
	// Leaving needs no authority over other members. A token still needs
	// member:admin, and the transaction verifies the actor again after locking.
	if scope == WriteTeams && r.PathValue("member") != "" {
		return true // The locked team and target decide whether this is self-service.
	}
	if scope == AdminMembers && r.PathValue("member") == strconv.FormatInt(m.ID, 10) {
		return true
	}
	return slices.Contains(roleScopes[m.Role], scope)
}

// Scoped runs after session authentication, or after Public checks token grants.
func Scoped(scope string, next httpapi.Handler) httpapi.Handler {
	return func(w http.ResponseWriter, r *http.Request) error {
		if !From(r.Context()).allows(scope, r) {
			return httpapi.Fail(403, "Your organization role does not allow this action.")
		}
		return next(w, r)
	}
}
