package identity

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/go-webauthn/webauthn/protocol"
	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

const challengeLifetime = 5 * time.Minute

func (s *Service) beginLogin(w http.ResponseWriter, r *http.Request, id int64, hash, email string, proof *identityProof) error {
	ctx := r.Context()
	var pending, keys bool
	var token string
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var err error
		if proof != nil {
			id, hash, err = s.identityUser(ctx, tx, proof)
			if err != nil {
				return err
			}
		} else {
			// Recheck the password after waiting, then read factors in a fresh
			// statement so concurrent enrollment cannot be missed.
			tag, err := tx.Exec(ctx, "select id from users where id=$1 and password_hash=$2 and lower(email)=$3 and not suspended for update", id, hash, email)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return httpapi.Fail(400, "The email or password is not correct")
			}
		}
		if err := tx.QueryRow(ctx, "select exists(select from authenticators where user_id=$1), exists(select from authenticators where user_id=$1 and kind='webauthn')", id).Scan(&pending, &keys); err != nil {
			return err
		}
		if !pending {
			token, err = createSession(ctx, tx, id)
			return err
		}
		if cookie, err := r.Cookie(sessionCookie); err == nil {
			if _, err := tx.Exec(ctx, "delete from sessions where token_hash=$1", hashToken(cookie.Value)); err != nil {
				return err
			}
		}
		token = NewToken()
		_, err = tx.Exec(ctx, `insert into pending_logins(token_hash,user_id,password_digest,expires_at)
			values ($1,$2,$3,clock_timestamp()+$4::interval)`, hashToken(token), id, hashToken(hash), challengeLifetime)
		return err
	})
	if err != nil {
		return err
	}
	if pending {
		s.setCookie(w, token, int(challengeLifetime.Seconds()))
		if proof != nil {
			path := "/login?oidc=mfa"
			if keys {
				path += "&keys=1"
			}
			http.Redirect(w, r, path, http.StatusSeeOther)
			return nil
		}
		return httpapi.Write(w, 202, map[string]bool{"mfa": true, "keys": keys})
	}
	s.setCookie(w, token, int(sessionLifetime.Seconds()))
	if proof != nil {
		http.Redirect(w, r, "/", http.StatusSeeOther)
		return nil
	}
	w.WriteHeader(204)
	return nil
}

func (s *Service) finishLogin(w http.ResponseWriter, r *http.Request) error {
	var input factorInput
	var options *protocol.CredentialAssertion
	if err := httpapi.ReadUpTo(64<<10, w, r, &input); err != nil {
		return err
	}
	expired := httpapi.Fail(401, "Login expired. Start again with your password")
	cookie, err := r.Cookie(sessionCookie)
	if err != nil {
		return expired
	}
	ctx := r.Context()
	challenge := hashToken(cookie.Value)
	var token string
	var rejected error
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var id int64
		var hash string
		err := tx.QueryRow(ctx, `select u.id,u.password_hash from users u join pending_logins p on p.user_id=u.id
			where p.token_hash=$1 and not u.suspended for update of u`, challenge).Scan(&id, &hash)
		if errors.Is(err, pgx.ErrNoRows) {
			return expired
		}
		if err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `select from pending_logins where token_hash=$1 and password_digest=$2
			and expires_at>clock_timestamp() for update`, challenge, hashToken(hash))
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return expired
		}
		if r.URL.Path == "/internal/login/key" {
			options, err = s.startKeyLogin(ctx, tx, id, challenge)
			return err
		}
		user := strconv.FormatInt(id, 10)
		short, long := "mfa:short:"+user, "mfa:hour:"+user
		if ok, err := allow(ctx, tx, short, 5, 20*time.Second); err != nil {
			return err
		} else if !ok {
			return httpapi.Fail(429, "Too many codes. Wait 20 seconds and try again")
		}
		if ok, err := allow(ctx, tx, long, 20, time.Hour); err != nil {
			return err
		} else if !ok {
			return httpapi.Fail(429, "Too many codes. Try again in an hour")
		}
		code := cleanCode(input.Code)
		var accepted bool
		if input.Credential != nil {
			accepted, err = s.verifySecondKey(ctx, tx, id, challenge, input.Credential)
		} else if len(code) == 8 {
			accepted, err = redeem(ctx, tx, id, code)
		} else {
			var encrypted []byte
			var used []int64
			var step int64
			err = tx.QueryRow(ctx, `select credential,used_steps,floor(extract(epoch from clock_timestamp())/30)::bigint
				from authenticators where user_id=$1 and kind='totp'`, id).Scan(&encrypted, &used, &step)
			if errors.Is(err, pgx.ErrNoRows) {
				rejected = httpapi.Invalid("code", "Use a security key or recovery code")
				return nil
			}
			if err != nil {
				return err
			}
			used, err = s.checkApp(id, encrypted, code, step, used)
			accepted = used != nil
			if accepted {
				_, err = tx.Exec(ctx, "update authenticators set used_steps=$2 where user_id=$1 and kind='totp'", id, used)
			}
		}
		if err != nil {
			return err
		}
		if !accepted {
			// Commit only the two rate counters on a failed attempt.
			rejected = httpapi.Invalid("code", "Invalid or already used code. Try a new code")
			if input.Credential != nil {
				rejected = keyRejected
			}
			return nil
		}
		_, err = tx.Exec(ctx, `with spent as (delete from pending_logins where token_hash=$1)
			delete from rate_limits where key in ($2,$3)`, challenge, short, long)
		if err == nil {
			token, err = createSession(ctx, tx, id)
		}
		return err
	})
	if err != nil {
		return err
	}
	if options != nil {
		w.Header().Set("Cache-Control", "no-store")
		return httpapi.Write(w, 200, options)
	}
	if rejected != nil {
		return rejected
	}
	s.setCookie(w, token, int(sessionLifetime.Seconds()))
	w.WriteHeader(204)
	return nil
}
