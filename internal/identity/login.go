package identity

import (
	"errors"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

const challengeLifetime = 5 * time.Minute

func (s *Service) beginLogin(w http.ResponseWriter, r *http.Request, id int64, hash string) error {
	ctx := r.Context()
	var pending bool
	var token string
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// Recheck the password after waiting, then read factors in a fresh
		// statement so concurrent enrollment cannot be missed.
		tag, err := tx.Exec(ctx, "select id from users where id=$1 and password_hash=$2 for update", id, hash)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpapi.Fail(400, "The email or password is not correct")
		}
		if err := tx.QueryRow(ctx, "select exists(select from authenticators where user_id=$1)", id).Scan(&pending); err != nil {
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
		return httpapi.Write(w, 202, map[string]bool{"mfa": true})
	}
	s.setCookie(w, token, int(sessionLifetime.Seconds()))
	w.WriteHeader(204)
	return nil
}

func (s *Service) finishLogin(w http.ResponseWriter, r *http.Request) error {
	var input struct{ Code string }
	if err := httpapi.ReadUpTo(1024, w, r, &input); err != nil {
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
			where p.token_hash=$1 for update of u`, challenge).Scan(&id, &hash)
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
		if len(code) == 8 {
			accepted, err = redeem(ctx, tx, id, code)
		} else {
			var encrypted []byte
			var used []int64
			var step int64
			err = tx.QueryRow(ctx, `select credential,used_steps,floor(extract(epoch from clock_timestamp())/30)::bigint
				from authenticators where user_id=$1 and kind='totp'`, id).Scan(&encrypted, &used, &step)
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
	if rejected != nil {
		return rejected
	}
	s.setCookie(w, token, int(sessionLifetime.Seconds()))
	w.WriteHeader(204)
	return nil
}
