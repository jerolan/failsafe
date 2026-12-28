package identity

import (
	"context"
	"encoding/base32"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

const authenticators = "/_allauth/browser/v1/account/authenticators"

func (s *Service) mfaStatus(w http.ResponseWriter, r *http.Request) error {
	var encrypted []byte
	var remaining int
	id := From(r.Context()).UserID
	err := s.db.QueryRow(r.Context(), `select (select credential from authenticators where user_id=$1 and kind='totp'),
		(select count(*) from recovery_codes where user_id=$1)`, id).Scan(&encrypted, &remaining)
	if err != nil {
		return err
	}
	available := s.cipher != nil
	if available && encrypted != nil {
		_, err := s.cipher.Open(nil, nil, encrypted, binding(id))
		available = err == nil
	}
	return httpapi.Write(w, 200, map[string]any{"enabled": encrypted != nil, "available": available, "remaining": remaining})
}

func (s *Service) manageMFA(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	id := From(ctx).UserID
	cookie, _ := r.Cookie(sessionCookie)
	session := hashToken(cookie.Value)
	var input struct{ Code string }
	if r.Method == http.MethodPost {
		if err := httpapi.ReadUpTo(1024, w, r, &input); err != nil {
			return err
		}
	}
	var token, secret string
	var codes []string
	var rejected error
	w.Header().Set("Cache-Control", "no-store")
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, "select id from users where id=$1 for update", id); err != nil {
			return err
		}
		var setup []byte
		var enabled bool
		var step int64
		err := tx.QueryRow(ctx, `select mfa_setup, exists(select from authenticators where user_id=$1 and kind='totp'),
			floor(extract(epoch from clock_timestamp())/30)::bigint from sessions where user_id=$1 and token_hash=$2
			and expires_at>clock_timestamp() and created_at>clock_timestamp()-interval '3 hours' for update`, id, session).Scan(&setup, &enabled, &step)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Fail(403, "Log out and sign in again to change MFA. A login lasts three hours for security changes")
		}
		if err != nil {
			return err
		}
		switch {
		case r.Method == http.MethodDelete:
			if !enabled {
				return httpapi.ErrNotFound
			}
			if err := removeFactors(ctx, tx, id); err != nil {
				return err
			}
		case r.URL.Path == authenticators+"/recovery-codes":
			if !enabled {
				return httpapi.Fail(409, "Set up an authenticator first")
			}
		case enabled:
			return httpapi.Fail(409, "Authenticator already enabled")
		case r.URL.Path == "/internal/mfa/setup":
			if s.cipher == nil {
				return keyProblem
			}
			key := randomBytes(20)
			secret = base32.StdEncoding.EncodeToString(key)
			_, err := tx.Exec(ctx, "update sessions set mfa_setup=$2 where token_hash=$1", session, s.cipher.Seal(nil, nil, key, binding(id)))
			return err
		default:
			if setup == nil {
				return httpapi.Fail(409, "Start authenticator setup again")
			}
			ok, err := allow(ctx, tx, "enroll:"+strconv.FormatInt(id, 10), 10, 24*time.Hour)
			if err != nil {
				return err
			}
			if !ok {
				return httpapi.Fail(429, "Too many enrollment attempts. Try again tomorrow")
			}
			used, err := s.checkApp(id, setup, cleanCode(input.Code), step, nil)
			if err != nil {
				return err
			}
			if used == nil {
				rejected = httpapi.Invalid("code", "Enter a current code from the app")
				return nil
			}
			_, err = tx.Exec(ctx, "insert into authenticators(user_id,kind,credential,used_steps) values ($1,'totp',$2,$3)", id, setup, used)
			if err != nil {
				return err
			}
		}
		if r.Method != http.MethodDelete {
			codes, err = replaceCodes(ctx, tx, id)
			if err != nil {
				return err
			}
		}
		// Rotation must not extend the three-hour privilege window.
		token = NewToken()
		_, err = tx.Exec(ctx, `with ended as (delete from sessions where user_id=$1 returning token_hash,created_at,expires_at),
			pending as (delete from pending_logins where user_id=$1)
			insert into sessions(token_hash,user_id,created_at,expires_at)
			select $3,$1,created_at,expires_at from ended where token_hash=$2`, id, session, hashToken(token))
		return err
	})
	if err != nil {
		return err
	}
	if rejected != nil {
		return rejected
	}
	if secret != "" {
		return httpapi.Write(w, 200, map[string]string{"secret": secret})
	}
	s.setCookie(w, token, int(sessionLifetime.Seconds()))
	if codes != nil {
		return httpapi.Write(w, 200, map[string]any{"codes": codes})
	}
	w.WriteHeader(204)
	return nil
}

func removeFactors(ctx context.Context, tx pgx.Tx, id int64) error {
	_, err := tx.Exec(ctx, `with codes as (delete from recovery_codes where user_id=$1)
		delete from authenticators where user_id=$1`, id)
	return err
}

// RemoveMFA is for operators who have independently verified the owner.
func (s *Service) RemoveMFA(ctx context.Context, email string) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var id int64
		err := tx.QueryRow(ctx, "select id from users where lower(email)=lower($1) for update", strings.TrimSpace(email)).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return errors.New("no user with that email address")
		}
		if err != nil {
			return err
		}
		if err := removeFactors(ctx, tx, id); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `with pending as (delete from pending_logins where user_id=$1),
			links as (delete from password_links where user_id=$1) delete from sessions where user_id=$1`, id)
		return err
	})
}
