package identity

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

var invalidInvitation = httpapi.Fail(404, "This invitation is no longer valid. Ask a manager for a new link.")

// Keep copied invitations usable without SMTP for the login address.
// An additional address needs independent mailbox proof first.
func matchesInvitation(ctx context.Context, db queryer, id int64, invited string) (bool, error) {
	var matches bool
	err := db.QueryRow(ctx, `select exists(select from users where id=$1 and lower(email)=lower($2)
		union all select from secondary_emails where user_id=$1 and confirmed and lower(email)=lower($2))`, id, invited).Scan(&matches)
	return matches, err
}

type invitationRequest struct {
	Token, Email, Password string
	AcceptInvite bool
}

type offer struct {
	mailed bool
	id int64
	org Organization
	address, role, inviterRole string
}

func lookupOffer(ctx context.Context, db queryer, token, member string) (offer, error) {
	var o offer
	err := db.QueryRow(ctx, `select i.token_hash<>$1, i.id, o.id, o.name, o.slug, i.email, i.role, m.role
		from invitations i join organizations o on o.id=i.organization_id
		join members m on m.id=i.inviter_id and m.organization_id=o.id
		join users inviter on inviter.id=m.user_id and not inviter.suspended
		where o.delete_after is null and (i.token_hash=$1 or exists(select from identity_mail proof where proof.invitation_id=i.id
		and proof.copy_hash=i.token_hash and proof.email=i.email and proof.token_hash=$1 and proof.expires_at>clock_timestamp())) and ($2='' or i.id::text=$2) and i.expires_at>clock_timestamp()`, hashToken(token), member).
		Scan(&o.mailed, &o.id, &o.org.ID, &o.org.Name, &o.org.Slug, &o.address, &o.role, &o.inviterRole)
	if errors.Is(err, pgx.ErrNoRows) || (err == nil && !slices.Contains(assignable(o.inviterRole), o.role)) {
		return o, invalidInvitation
	}
	return o, err
}

func (s *Service) acceptInvitation(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Referrer-Policy", "no-referrer")
	ctx := r.Context()
	var in invitationRequest
	member, token := r.PathValue("member"), r.PathValue("token")
	if token != "" {
		// GlitchTip puts the secret in the API path. Redact it before error logging.
		r.URL.Path = "/api/0/accept/"
	}
	if r.Method == http.MethodPost {
		if err := httpapi.Read(w, r, &in); err != nil {
			return err
		}
	}
	if token == "" {
		token = in.Token
	}
	o, err := lookupOffer(ctx, s.db, token, member)
	if err != nil {
		return err
	}
	actor, err := s.member(r)
	if err != nil {
		return err
	}
	mismatch := false
	if actor != nil {
		matches, err := matchesInvitation(ctx, s.db, actor.UserID, o.address)
		if err != nil {
			return err
		}
		mismatch = !matches
	}
	if in.AcceptInvite {
		if mismatch || (actor == nil && !strings.EqualFold(strings.TrimSpace(in.Email), o.address)) {
			return httpapi.Fail(403, "Log in with the invited address or ask for a new invitation to this address.")
		}
		var password, session string
		if actor == nil {
			if problem := passwordProblem(in.Password, o.address, ""); problem != "" {
				return httpapi.Invalid("password", problem)
			}
			password, err = hashPassword(ctx, in.Password)
			if err != nil {
				return err
			}
		}
		err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
			// Recheck after waiting for role, grant, cancellation or slug changes.
			if _, err := tx.Exec(ctx, `select id from organizations where id=$1 for update`, o.org.ID); err != nil {
				return err
			}
			current, err := lookupOffer(ctx, tx, token, member)
			if err != nil {
				return err
			}
			o = current
			var user int64
			if actor == nil {
				// The unique address also covers suspended accounts. Never replace
				// an existing account or disclose its status to a link holder.
				err = tx.QueryRow(ctx, `insert into users(email,password_hash) values ($1,$2) on conflict do nothing returning id`, o.address, password).Scan(&user)
				if errors.Is(err, pgx.ErrNoRows) {
					return httpapi.Fail(409, "Log in with the invited address to continue.")
				}
				if err != nil {
					return err
				}
				session, err = createSession(ctx, tx, user)
				if err != nil {
					return err
				}
			} else {
				// A password change or logout may have ended the session while we waited.
				cookie, err := r.Cookie(sessionCookie)
				if err != nil {
					return httpapi.Fail(401, "Log in to continue.")
				}
				err = tx.QueryRow(ctx, `select u.id from users u join sessions s on s.user_id=u.id
					where u.id=$1 and not u.suspended and s.token_hash=$2 and s.expires_at>clock_timestamp() for update of u,s`,
					actor.UserID, hashToken(cookie.Value)).Scan(&user)
				if errors.Is(err, pgx.ErrNoRows) {
					return httpapi.Fail(401, "Log in with the invited address to continue.")
				}
				if err != nil {
					return err
				}
				matches, err := matchesInvitation(ctx, tx, user, o.address)
				if err != nil {
					return err
				}
				if !matches {
					return httpapi.Fail(403, "Log in with the invited address to continue.")
				}
			}
			if o.mailed {
				if _, err := tx.Exec(ctx, `update users set email_confirmed=true where id=$1 and lower(email)=lower($2)`, user, o.address); err != nil {
					return err
				}
				if _, err := tx.Exec(ctx, `delete from identity_mail where user_id=$1 and email=$2`, user, o.address); err != nil {
					return err
				}
			}
			tag, err := tx.Exec(ctx, `insert into members(id,organization_id,user_id,role) overriding system value
				values($1,$2,$3,$4) on conflict do nothing`, o.id, o.org.ID, user, o.role)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return invalidInvitation
			}
			// Replace join_initial_team's rollout default, even for an empty selection.
			if _, err := tx.Exec(ctx, `delete from team_members where member_id=$1`, o.id); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `insert into team_members select team_id,invitation_id from invitation_teams where invitation_id=$1`, o.id); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `delete from invitations where id=$1`, o.id)
			return err
		})
		if err != nil {
			return err
		}
		if session != "" {
			s.setCookie(w, session, int(sessionLifetime.Seconds()))
		}
	}
	return httpapi.Write(w, 200, map[string]any{"acceptInvite": in.AcceptInvite, "wrongAddress": mismatch,
		"orgUser": map[string]any{"id": strconv.FormatInt(o.id,10), "organization": o.org, "role": o.role, "pending": !in.AcceptInvite}})
}
