package identity

import (
	"context"
	"errors"
	"fmt"
	"html"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/email"
	"github.com/jerolan/failsafe/internal/httpapi"
)

type inviteInput struct {
	Email, OrgRole, Role string
	Reinvite, Regenerate bool
	SendInvite *bool
	Teams []string
	TeamRoles []struct{ TeamSlug string }
}

const selectInvitations = `select i.id::text, '', i.email, '', i.role, i.created_at,
	array(select t.slug from invitation_teams it join teams t on t.id=it.team_id where it.invitation_id=i.id order by t.slug),
	false, i.expires_at, case when not inviter.suspended then m.role else '' end
	from invitations i left join members m on m.id=i.inviter_id
	left join users inviter on inviter.id=m.user_id where true`

func invitation(ctx context.Context, tx pgx.Tx, org, id int64) (membership, error) {
	rows, err := tx.Query(ctx, selectInvitations+` and i.organization_id=$1 and i.id=$2`, org, id)
	if err != nil {
		return membership{}, err
	}
	return pgx.CollectOneRow(rows, pgx.RowToStructByPos[membership])
}

// All three limits are shared by creation and replacement across replicas.
func limitInvites(ctx context.Context, tx pgx.Tx, actor *Member, address string) error {
	for _, rule := range []struct { key string; limit int }{
		{fmt.Sprintf("invite:user:%d", actor.UserID), 100},
		{fmt.Sprintf("invite:org:%d", actor.Organization.ID), 100},
		{fmt.Sprintf("invite:address:%d:%x", actor.Organization.ID, hashToken(strings.ToLower(address))), 10},
	} {
		ok, err := allow(ctx, tx, rule.key, rule.limit, 24*time.Hour)
		if err != nil {
			return err
		}
		if !ok {
			return httpapi.Fail(429, "Too many invitations. Try again later.")
		}
	}
	return nil
}

func (s *Service) invite(w http.ResponseWriter, r *http.Request) error {
	var input inviteInput
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	address, err := validEmail(input.Email)
	if err != nil {
		return err
	}
	ctx := r.Context()
	actor := From(ctx)
	org := actor.Organization.ID
	var target membership
	var token string
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select id from organizations where id=$1 for update", org); err != nil {
			return err
		}
		role, err := currentRole(ctx, tx, actor, WriteMembers)
		if err != nil {
			return err
		}
		var id int64
		err = tx.QueryRow(ctx, `select id from invitations where organization_id=$1 and lower(email)=lower($2)`, org, address).Scan(&id)
		if err == nil {
			if !input.Reinvite {
				return httpapi.Fail(409, "An invitation is already pending.")
			}
			// GlitchTip resends with an empty teamRoles array. Preserve the grants.
			target, token, err = editInvitation(ctx, tx, actor, role, id, inviteInput{Regenerate:true}, false)
			return err
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if input.OrgRole == "" {
			input.OrgRole = input.Role
		}
		if !slices.Contains(assignable(role), input.OrgRole) {
			return httpapi.Fail(403, "You cannot invite someone with this role.")
		}
		if err := limitInvites(ctx, tx, actor, address); err != nil {
			return err
		}
		token = NewToken()
		err = tx.QueryRow(ctx, `insert into invitations(organization_id,inviter_id,email,role,token_hash)
			select $1,$2,$3,$4,$5 where not exists(select from members m join users u on u.id=m.user_id
			where m.organization_id=$1 and lower(u.email)=lower($3)) returning id`, org, actor.ID, address, input.OrgRole, hashToken(token)).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Fail(409, "This person is already a member.")
		}
		if err != nil {
			return err
		}
		if err := inviteTeams(ctx, tx, org, id, input); err != nil {
			return err
		}
		target, err = invitation(ctx, tx, org, id)
		return err
	})
	if err != nil {
		return err
	}
	return s.inviteResponse(w, r, target, token, 201, input.SendInvite)
}

// Managers and owners can grant any team in their organization, even when closed.
func inviteTeams(ctx context.Context, tx pgx.Tx, org, id int64, input inviteInput) error {
	if input.Teams == nil && input.TeamRoles == nil {
		return nil
	}
	slugs := input.Teams
	for _, team := range input.TeamRoles {
		slugs = append(slugs, team.TeamSlug)
	}
	if _, err := tx.Exec(ctx, `delete from invitation_teams where invitation_id=$1`, id); err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `insert into invitation_teams select $1,id from teams where organization_id=$2 and slug=any($3)`, id, org, slugs)
	if err == nil && tag.RowsAffected() != int64(len(slugs)) {
		return httpapi.Invalid("teams", "Choose available teams only once.")
	}
	return err
}

func editInvitation(ctx context.Context, tx pgx.Tx, actor *Member, role string, id int64, input inviteInput, remove bool) (membership, string, error) {
	org := actor.Organization.ID
	m, err := invitation(ctx, tx, org, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return m, "", httpapi.ErrNotFound
	}
	if err != nil {
		return m, "", err
	}
	if !slices.Contains(assignable(role), m.Role) {
		return m, "", httpapi.Fail(403, "You cannot manage this invitation.")
	}
	if remove {
		_, err = tx.Exec(ctx, `delete from invitations where id=$1`, id)
		return m, "", err
	}
	if scopes, ok := ctx.Value(tokenKey{}).([]string); ok && !slices.Contains(scopes, AdminMembers) {
		return m, "", httpapi.Fail(403, "Replacing an invitation requires member:admin.")
	}
	if !input.Regenerate && !input.Reinvite && input.OrgRole == "" && input.Teams == nil && input.TeamRoles == nil {
		return m, "", httpapi.Invalid("orgRole", "Choose an organization role.")
	}
	if input.OrgRole != "" {
		if !slices.Contains(assignable(role), input.OrgRole) {
			return m, "", httpapi.Fail(403, "You cannot assign this role.")
		}
		m.Role = input.OrgRole
	}
	if err := inviteTeams(ctx, tx, org, id, input); err != nil {
		return m, "", err
	}
	// Editing grants also replaces the link: an old copy cannot grant new rights.
	if err := limitInvites(ctx, tx, actor, m.Email); err != nil {
		return m, "", err
	}
	token := NewToken()
	_, err = tx.Exec(ctx, `update invitations set role=$2, inviter_id=$3,token_hash=$4,expires_at=now()+interval '30 days' where id=$1`, id, m.Role, actor.ID, hashToken(token))
	if err != nil {
		return m, "", err
	}
	m, err = invitation(ctx, tx, org, id)
	return m, token, err
}

func (s *Service) inviteResponse(w http.ResponseWriter, r *http.Request, m membership, token string, status int, send *bool) error {
	actor := From(r.Context())
	result := m.response(actor)
	if token != "" {
		link := s.publicURL + "/accept#" + token
		result["inviteLink"], result["delivery"] = link, "copy"
		if s.Mailer != nil && (send == nil || *send) {
			subject := "Join " + actor.Organization.Name + " on Failsafe"
			_, err := s.Mailer.Send(r.Context(), email.Message{ID: NewToken(), List: "invitations", To: m.Email, Subject: subject,
				Text: subject + "\n\n" + link + "\n\nThis link expires in 30 days.",
				HTML: `<p><a href="` + html.EscapeString(link) + `">` + html.EscapeString(subject) + `</a></p><p>This link expires in 30 days.</p>`})
			result["delivery"] = "sent"
			if err != nil {
				result["delivery"] = "failed"
			}
		}
	}
	return httpapi.Write(w, status, result)
}
