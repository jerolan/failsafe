package identity

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

// PasswordLink replaces any outstanding link. Fragments stay out of HTTP requests.
func (s *Service) PasswordLink(ctx context.Context, email string) (string, error) {
	token := NewToken()
	var id int64
	err := s.db.QueryRow(ctx, `with link as (insert into password_links(user_id, token_hash, expires_at)
		select id, $2, now() + interval '1 hour' from users where lower(email) = lower($1) and not suspended for update
		on conflict (user_id) do update set token_hash = excluded.token_hash, expires_at = excluded.expires_at returning user_id)
		insert into operator_audit(action,target_id) select 'password-link',user_id from link returning id`,
		strings.TrimSpace(email), hashToken(token)).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", errors.New("no user with that email address")
	}
	if err != nil {
		return "", err
	}
	return "/reset-password#" + token, nil
}

func (s *Service) changePassword(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	member := From(ctx)
	var id int64
	if member != nil {
		id = member.UserID
		ok, err := s.allow(ctx, "password:"+strconv.FormatInt(id, 10), 5, time.Hour)
		if err != nil {
			return err
		}
		if !ok {
			return httpapi.Fail(429, "Too many password changes. Try again in an hour")
		}
	}
	var input struct {
		Password       string
		PasswordNew    string
		PasswordVerify string
		Token          string
		Current        string `json:"current_password"`
		New            string `json:"new_password"`
	}
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	if r.Method == http.MethodPost {
		// GlitchTip's browser submits the two allauth fields without a confirmation.
		input.Password, input.PasswordNew, input.PasswordVerify = input.Current, input.New, input.New
	}
	if input.PasswordNew != input.PasswordVerify {
		return httpapi.Invalid("passwordVerify", "The passwords do not match")
	}
	invalid := httpapi.Fail(400, "This link is invalid or expired. Ask for another link")
	var old, email, name string
	var mailed bool
	if member == nil {
		err := s.db.QueryRow(ctx, `with proof as (
			select user_id,false as mailed from password_links where token_hash=$1 and expires_at>now()
			union all
			select m.user_id,true from identity_mail m join password_links l on l.user_id=m.user_id and l.token_hash=m.copy_hash
			where m.email='' and m.token_hash=$1 and l.expires_at>now())
			select u.id,u.email,u.name,p.mailed from proof p join users u on u.id=p.user_id where not u.suspended`, hashToken(input.Token)).Scan(&id, &email, &name, &mailed)
		if errors.Is(err, pgx.ErrNoRows) {
			return invalid
		}
		if err != nil {
			return err
		}
	} else {
		if err := s.db.QueryRow(ctx, "select password_hash,email,name from users where id=$1", id).Scan(&old, &email, &name); err != nil {
			return err
		}
		correct, err := checkPassword(ctx, input.Password, old)
		if err != nil {
			return err
		}
		if old != "" && !correct {
			return httpapi.Invalid("password", "The current password is not correct")
		}
	}
	if problem := passwordProblem(input.PasswordNew, email, name); problem != "" {
		field := "passwordNew"
		if r.Method == http.MethodPost {
			field = "new_password"
		}
		return httpapi.Invalid(field, problem)
	}
	hash, err := hashPassword(ctx, input.PasswordNew)
	if err != nil {
		return err
	}
	var token string
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// Serialize with logins and link issuance. Recheck the credential after waiting.
		var current string
		var confirmed bool
		if err := tx.QueryRow(ctx, "select password_hash,email_confirmed from users where id=$1 and not suspended for update", id).Scan(&current, &confirmed); errors.Is(err, pgx.ErrNoRows) {
			return invalid
		} else if err != nil {
			return err
		}
		if member == nil {
			digest := hashToken(input.Token)
			if mailed {
				err := tx.QueryRow(ctx, `delete from identity_mail where user_id=$1 and email='' and token_hash=$2
					and expires_at>clock_timestamp() returning copy_hash`, id, digest).Scan(&digest)
				if errors.Is(err, pgx.ErrNoRows) {
					return invalid
				}
				if err != nil {
					return err
				}
			}
			tag, err := tx.Exec(ctx, "delete from password_links where user_id=$1 and token_hash=$2 and expires_at>clock_timestamp()", id, digest)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return invalid
			}
			// Before mailbox proof every credential could belong to a squatter.
			if mailed && !confirmed {
				if err := removeFactors(ctx, tx, id); err != nil {
					return err
				}
				if _, err := tx.Exec(ctx, `with revoked as (delete from api_tokens where user_id=$1),
					social as (delete from login_identities where user_id=$1),
					proofs as (delete from identity_mail where user_id=$1)
					update users set email_confirmed=true,webauthn_handle=null where id=$1`, id); err != nil {
					return err
				}
			}
			user := strconv.FormatInt(id, 10)
			if _, err := tx.Exec(ctx, "delete from rate_limits where key in ($1,$2)", "mfa:short:"+user, "mfa:hour:"+user); err != nil {
				return err
			}
		} else {
			cookie, _ := r.Cookie(sessionCookie)
			if old == "" {
				if err := recentLogin(ctx, tx, id, hashToken(cookie.Value)); err != nil {
					return err
				}
			}
			tag, err := tx.Exec(ctx, "delete from sessions where user_id=$1 and token_hash=$2 and expires_at>clock_timestamp()", id, hashToken(cookie.Value))
			if err != nil {
				return err
			}
			if current != old || tag.RowsAffected() == 0 {
				return httpapi.Fail(409, "This session has ended. Log in again")
			}
		}
		_, err := tx.Exec(ctx, `with pending as (delete from pending_logins where user_id=$1),
			ended as (delete from sessions where user_id=$1) update users set password_hash=$2 where id=$1`, id, hash)
		if err == nil && member != nil {
			token, err = createSession(ctx, tx, id)
		}
		return err
	})
	if err != nil {
		return err
	}
	if member != nil {
		s.setCookie(w, token, int(sessionLifetime.Seconds()))
		if r.Method == http.MethodPost {
			return httpapi.Write(w, 200, map[string]any{"status": 200, "meta": map[string]bool{"is_authenticated": true}})
		}
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}
