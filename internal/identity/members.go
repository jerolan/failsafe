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
	register("POST", "", WriteMembers, s.invite)
	for _, method := range []string{"GET", "POST"} {
		handler := http.NewCrossOriginProtection().Handler(httpapi.Handler(s.acceptInvitation))
		public.Handle(method+" /api/0/accept/{member}/{token}/{$}", handler)
		public.Handle(method+" /api/0/accept/{member}/{token}", handler)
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
	Expires *time.Time
	InviterRole string
}

func (m membership) response(actor *Member) map[string]any {
	result := map[string]any{
		"id": m.ID, "email": m.Email, "dateCreated": m.Created, "pending": false,
		"user": map[string]any{"id": m.User, "name": m.Name, "email": m.Email, "username": m.Email, "isActive": m.Active},
		"role": m.Role, "orgRole": m.Role, "roleName": strings.ToUpper(m.Role[:1]) + m.Role[1:],
		"isMe": m.ID == strconv.FormatInt(actor.ID, 10), "isOwner": m.Role == "owner", "teams": m.Teams,
	}
	if m.Expires != nil {
		result["pending"], result["user"], result["isOwner"] = true, nil, false
		result["expiresAt"] = m.Expires
		result["needsNewLink"] = !m.Expires.After(time.Now()) || !slices.Contains(assignable(m.InviterRole), m.Role)
	}
	return result
}

const selectMembers = `select m.id::text, u.id::text as user_id, coalesce(person.label,u.email) as email, coalesce(person.label,u.name) as name, m.role, m.created_at,
	array(select t.slug from team_members tm join teams t on t.id=tm.team_id where tm.member_id=m.id order by t.slug), not u.suspended, null::timestamptz, ''::text
	from members m join users u on u.id=m.user_id left join lateral (select provider_label(m.organization_id,u.id) as label) person on true where m.organization_id=$1`

func (s *Service) members(w http.ResponseWriter, r *http.Request) error {
	actor := From(r.Context())
	id := r.PathValue("member")
	if !httpapi.IsText(id) {
		return httpapi.ErrNotFound
	}
	rows, err := s.db.Query(r.Context(), `select * from (`+selectMembers+`
		and ($3='' or exists(select from team_members tm join teams t on t.id=tm.team_id where tm.member_id=m.id and t.slug=$3))
		union all `+selectInvitations+` and i.organization_id=$1 and $3='') as people
		where ($2='' or id=$2) order by id::bigint`, actor.Organization.ID, id, r.PathValue("team"))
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
		// Invitations require a real inviter membership, never operator authority.
		if r.PathValue("organization") != "" && m.Expires != nil {
			continue
		}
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
	if actor.Scoped {
		role = cappedRole(role)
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
	var input inviteInput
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
		if input.OrgRole != "" && !slices.Contains(roles, input.OrgRole) {
			return httpapi.Invalid("orgRole", "Choose an organization role.")
		}
	}
	var target membership
	var link string
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// All membership changes serialize on one row before reading any roles.
		if locked, err := tx.Exec(ctx, "select id from organizations where id=$1 and delete_after is null for update", org); err != nil {
			return err
		} else if locked.RowsAffected() == 0 {
			return httpapi.ErrNotFound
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
			if operator {
				return httpapi.ErrNotFound
			}
			target, link, err = s.editInvitation(ctx, tx, actor, role, id, input, remove)
			return err
		}
		if err != nil {
			return err
		}
		if r.URL.Query().Get("pending") == "true" || input.Regenerate || input.Reinvite {
			return httpapi.ErrNotFound
		}
		if !remove && input.OrgRole == "" {
			return httpapi.Invalid("orgRole", "Choose an organization role.")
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
	return s.inviteResponse(w, r, target, link, 200, input.SendInvite)
}
