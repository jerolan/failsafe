package identity

import (
	"context"
	"errors"
	"html"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/email"
	"github.com/jerolan/failsafe/internal/httpapi"
)

type ownedOrganization struct {
	ID      int64      `json:"id"`
	Name    string     `json:"name"`
	Slug    string     `json:"slug"`
	Sole    bool       `json:"sole"`
	Pending *time.Time `json:"pending"`
}

func ownership(ctx context.Context, db queryer, user int64) ([]ownedOrganization, error) {
	var owned []ownedOrganization
	err := db.QueryRow(ctx, `select coalesce(json_agg(owned order by id),'[]') from (
		select o.id,o.slug,o.name,o.delete_after as pending,not exists (
			select from members other where other.organization_id=o.id and other.role='owner' and other.user_id<>$1
		) as sole from organizations o join members m on m.organization_id=o.id
		where m.user_id=$1 and m.role='owner' and (o.delete_after is null or o.delete_after>clock_timestamp())
	) owned`, user).Scan(&owned)
	return owned, err
}

type deletionNotice struct {
	name   string
	owners []string
}

// The caller holds the organization lock. Capture recipients before a closing
// account leaves, but never hold database locks during SMTP.
func (n *deletionNotice) queue(ctx context.Context, tx pgx.Tx, id int64) error {
	return tx.QueryRow(ctx, `update organizations set delete_after=clock_timestamp()+interval '24 hours'
		where id=$1 returning name,array(select email from users u join members m on m.user_id=u.id
		where m.organization_id=$1 and m.role='owner')`, id).Scan(&n.name, &n.owners)
}

func (s *Service) notify(ctx context.Context, notices []deletionNotice) {
	if s.Mailer == nil {
		return
	}
	for _, n := range notices {
		text := n.name + " is scheduled for deletion in 24 hours. An owner can cancel in Organization settings."
		for _, address := range n.owners {
			if _, err := s.Mailer.Send(ctx, email.Message{ID: NewToken(), List: "security", To: address,
				Subject: "Organization scheduled for deletion", Text: text, HTML: "<p>" + html.EscapeString(text) + "</p>"}); err != nil {
				slog.Warn("Could not send organization deletion notice")
			}
		}
	}
}

func (s *Service) deleteOrganization(w http.ResponseWriter, r *http.Request) error {
	var input struct {
		Name           string
		CancelDeletion bool
	}
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	if r.PathValue("org") == "" && r.Header.Get("X-Organization") == "" {
		return httpapi.ErrNotFound
	}
	return s.changeDeletion(w, r, input.Name, input.CancelDeletion)
}

func (s *Service) changeDeletion(w http.ResponseWriter, r *http.Request, confirmation string, cancel bool) error {
	ctx := r.Context()
	actor := From(ctx)
	id := actor.Organization.ID
	var notice deletionNotice
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var name string
		var pending bool
		err := tx.QueryRow(ctx, `select name,delete_after is not null from organizations where id=$1 for update`, id).Scan(&name, &pending)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.ErrNotFound
		}
		if err != nil {
			return err
		}
		if _, err := currentRole(ctx, tx, actor, AdminOrganization); err != nil {
			return err
		}
		if confirmation != name {
			return httpapi.Invalid("name", "Enter the organization name exactly")
		}
		if cancel {
			tag, err := tx.Exec(ctx, `update organizations set delete_after=null where id=$1 and delete_after>clock_timestamp()`, id)
			if err == nil && tag.RowsAffected() == 0 {
				return httpapi.Fail(409, "Deletion cannot be canceled")
			}
			return err
		}
		if pending {
			return httpapi.Fail(409, "Deletion is already scheduled")
		}
		return notice.queue(ctx, tx, id)
	})
	if err != nil {
		return err
	}
	s.notify(ctx, []deletionNotice{notice})
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Service) closeAccount(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	user := From(ctx).UserID
	if target := r.PathValue("account"); target != "me" && target != strconv.FormatInt(user, 10) {
		return httpapi.ErrNotFound
	}
	var input struct {
		Email         string
		Organizations []string
	}
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	cookie, _ := r.Cookie(sessionCookie)
	var notices []deletionNotice
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// Same serialization point as operator suspension and demotion.
		if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock(545,1)"); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `select id from organizations where id in
			(select organization_id from members where user_id=$1) order by id for update`, user)
		if err != nil {
			return err
		}
		locked, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil {
			return err
		}
		var address string
		var operator bool
		err = tx.QueryRow(ctx, `select email,is_operator from users where id=$1 and not suspended for update`, user).Scan(&address, &operator)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.ErrNotFound
		}
		if err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `select from sessions where user_id=$1 and token_hash=$2 and expires_at>clock_timestamp()
			and created_at>clock_timestamp()-interval '3 hours' for update`, user, hashToken(cookie.Value))
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpapi.Fail(403, "Log out and sign in again within three hours of closing your account")
		}
		if input.Email != address {
			return httpapi.Invalid("email", "Enter your primary email address to confirm")
		}
		if operator {
			var another bool
			if err := tx.QueryRow(ctx, `select exists(select from users where is_operator and not suspended and id<>$1)`, user).Scan(&another); err != nil {
				return err
			}
			if !another {
				return httpapi.Fail(409, "Keep at least one active operator")
			}
		}
		// An invitation or a new organization could have committed while we
		// waited for the user. Never take another organization lock out of order.
		var changed bool
		if err := tx.QueryRow(ctx, `select exists(select from members where user_id=$1
			and not (organization_id=any($2::bigint[])))`, user, locked).Scan(&changed); err != nil {
			return err
		}
		if changed {
			return httpapi.Fail(409, "Your memberships changed. Reload the page and try again")
		}
		var unmanaged string
		if err := tx.QueryRow(ctx, `select coalesce((select o.name from organizations o join members m on m.organization_id=o.id
			where m.user_id=$1 and m.role='manager' and o.delete_after is null and not exists (
				select from members other where other.organization_id=o.id and other.user_id<>$1 and other.role=any($2)
			) order by o.id limit 1),'')`, user, managingRoles).Scan(&unmanaged); err != nil {
			return err
		}
		if unmanaged != "" {
			return httpapi.Fail(409, "Appoint another manager in "+unmanaged+" first")
		}
		owned, err := ownership(ctx, tx, user)
		if err != nil {
			return err
		}
		for _, org := range owned {
			if org.Pending != nil {
				continue
			}
			if slices.Contains(input.Organizations, org.Slug) {
				var n deletionNotice
				if err := n.queue(ctx, tx, org.ID); err != nil {
					return err
				}
				notices = append(notices, n)
			} else if org.Sole {
				return httpapi.Fail(409, "Choose to delete "+org.Name+" or appoint another owner first")
			}
		}
		if len(notices) != len(input.Organizations) {
			return httpapi.Fail(409, "Reload the page and check the organizations you own")
		}
		for _, query := range []string{
			`delete from rate_limits where key in (select prefix||$1::bigint from unnest(array['invite:user:',
				'addresses:user:','password:','mfa:short:','mfa:hour:','enroll:','confirm:']) prefix)
				or key=(select 'login:'||lower(email) from users where id=$1)`,
			`delete from invitations where inviter_id in (select id from members where user_id=$1)`,
			`update issue_comments c set former_author=coalesce(nullif(u.name,''),u.email) from users u where c.user_id=u.id and u.id=$1`,
			`update assignment_activity h set former_actor=coalesce(nullif(u.name,''),u.email) from users u where h.actor_id=u.id and u.id=$1`,
			`delete from users where id=$1`,
		} {
			if _, err := tx.Exec(ctx, query, user); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.setCookie(w, "", -1)
	s.notify(ctx, notices)
	w.WriteHeader(http.StatusNoContent)
	return nil
}
