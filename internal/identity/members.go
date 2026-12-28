package identity

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

// RegisterMembers exposes the same membership operations to people and tokens.
func (s *Service) RegisterMembers(private, public httpapi.Registrar) {
	register := func(method, suffix, scope string, h httpapi.Handler) {
		private.Handle(method+" /internal/members"+suffix, Scoped(scope, h))
		s.Public(public, method+" /api/0/organizations/{org}/members"+suffix+"/", scope, h)
	}
	register("GET", "", ReadMembers, s.members)
	register("GET", "/{member}", ReadMembers, s.members)
	register("PUT", "/{member}", WriteMembers, s.changeMember)
	register("DELETE", "/{member}", AdminMembers, s.changeMember)
}

type membership struct {
	ID      string
	User    string
	Email   string
	Name    string
	Role    string
	Created time.Time
	Teams   []string
	Active  bool
}

func (m membership) response(actor *Member) map[string]any {
	return map[string]any{
		"id": m.ID, "email": m.Email, "dateCreated": m.Created, "pending": false,
		"user": map[string]any{"id": m.User, "name": m.Name, "email": m.Email, "username": m.Email, "isActive": m.Active},
		"role": m.Role, "orgRole": m.Role, "roleName": strings.ToUpper(m.Role[:1]) + m.Role[1:],
		"isMe": m.ID == strconv.FormatInt(actor.ID, 10), "isOwner": m.Role == "owner", "teams": m.Teams,
	}
}

const selectMembers = `select m.id::text, u.id::text, u.email, u.name, m.role, m.created_at,
	array(select t.slug from team_members tm join teams t on t.id=tm.team_id where tm.member_id=m.id order by t.slug), not u.suspended
	from members m join users u on u.id=m.user_id where m.organization_id=$1`

func (s *Service) members(w http.ResponseWriter, r *http.Request) error {
	actor := From(r.Context())
	id := r.PathValue("member")
	if !httpapi.IsText(id) {
		return httpapi.ErrNotFound
	}
	rows, err := s.db.Query(r.Context(), selectMembers+" and ($2='' or m.id::text=$2) and ($3='' or exists(select from team_members tm join teams t on t.id=tm.team_id where tm.member_id=m.id and t.slug=$3)) order by m.id", actor.Organization.ID, id, r.PathValue("team"))
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[membership])
	if err != nil {
		return err
	}
	if id != "" {
		if len(all) == 0 {
			return httpapi.ErrNotFound
		}
		return httpapi.Write(w, 200, all[0].response(actor))
	}
	result := make([]map[string]any, 0, len(all))
	for _, m := range all {
		result = append(result, m.response(actor))
	}
	if r.PathValue("organization") != "" {
		return httpapi.Write(w, 200, map[string]any{"organization": actor.Organization, "members": result,
			"assignable": assignable("owner"), "scopes": []string{WriteMembers, AdminMembers}})
	}
	return httpapi.Write(w, 200, result)
}

// Read after acquiring the organization lock: a waiting actor may have lost access.
func currentRole(ctx context.Context, tx pgx.Tx, actor *Member, scope string) (string, error) {
	var role string
	err := tx.QueryRow(ctx, "select m.role from members m join users u on u.id=m.user_id where m.organization_id=$1 and m.id=$2 and not u.suspended", actor.Organization.ID, actor.ID).Scan(&role)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", httpapi.ErrNotFound
	}
	if err == nil && !slices.Contains(roleScopes[role], scope) {
		return "", httpapi.Fail(403, "Your organization role does not allow this action.")
	}
	return role, err
}

func (s *Service) changeMember(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	actor := From(ctx)
	org := actor.Organization.ID
	id, err := strconv.ParseInt(r.PathValue("member"), 10, 64)
	if err != nil || id < 1 {
		return httpapi.ErrNotFound
	}
	remove := r.Method == http.MethodDelete
	var input struct{ OrgRole, Role string }
	scope := WriteMembers
	if remove {
		scope = AdminMembers
		if actor.ID == id {
			scope = ReadMembers
		}
	} else {
		if err := httpapi.Read(w, r, &input); err != nil {
			return err
		}
		if input.OrgRole == "" {
			input.OrgRole = input.Role
		}
		if !slices.Contains(roles, input.OrgRole) {
			return httpapi.Invalid("orgRole", "Choose an organization role.")
		}
	}
	var target membership
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// All membership changes serialize on one row before reading any roles.
		if _, err := tx.Exec(ctx, "select id from organizations where id=$1 for update", org); err != nil {
			return err
		}
		operator := r.PathValue("organization") != ""
		role := "owner"
		var err error
		if operator {
			err = recentOperator(r, tx)
		} else {
			role, err = currentRole(ctx, tx, actor, scope)
		}
		if err != nil {
			return err
		}
		rows, err := tx.Query(ctx, selectMembers+" and m.id=$2", org, id)
		if err != nil {
			return err
		}
		target, err = pgx.CollectOneRow(rows, pgx.RowToStructByPos[membership])
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.ErrNotFound
		}
		if err != nil {
			return err
		}
		ceiling := slices.Index(roles, role)
		if slices.Index(roles, target.Role) > ceiling {
			if remove {
				return httpapi.Fail(400, "You cannot remove a member who has more access than you.")
			}
			return httpapi.Fail(403, "You do not have permission to assign a role to the given user.")
		}
		if slices.Index(roles, input.OrgRole) > ceiling {
			return httpapi.Fail(403, "You do not have permission to assign the given role.")
		}
		if target.User == strconv.FormatInt(actor.UserID, 10) && !remove && input.OrgRole != target.Role {
			return httpapi.Fail(400, "You cannot make changes to your own role.")
		}
		if slices.Contains(roleScopes[target.Role], WriteOrganization) && !slices.Contains(roleScopes[input.OrgRole], WriteOrganization) {
			var another bool
			err = tx.QueryRow(ctx, `select exists(select from members where organization_id=$1 and id<>$2 and role=any($3))`, org, id, managingRoles).Scan(&another)
			if err != nil {
				return err
			}
			if !another {
				return httpapi.Fail(403, "You cannot remove the only remaining owner or manager of the organization.")
			}
		}
		if operator {
			action := "role:" + input.OrgRole
			if remove {
				action = "remove-member"
			}
			user, err := strconv.ParseInt(target.User, 10, 64)
			if err != nil {
				return err
			}
			if err := audit(ctx, tx, actor.UserID, action, user, org); err != nil {
				return err
			}
		}
		if remove {
			_, err = tx.Exec(ctx, "delete from members where organization_id=$1 and id=$2", org, id)
		} else {
			target.Role = input.OrgRole
			_, err = tx.Exec(ctx, "update members set role=$3 where organization_id=$1 and id=$2", org, id, target.Role)
		}
		return err
	})
	if err != nil {
		return err
	}
	if remove {
		w.WriteHeader(204)
		return nil
	}
	return httpapi.Write(w, 200, target.response(actor))
}
