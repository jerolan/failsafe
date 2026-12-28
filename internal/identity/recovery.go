package identity

import (
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

func (s *Service) recoverPassword(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	var input struct{ Email string }
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	ok, err := s.allow(ctx, "recover:ip:"+s.clientIP(r), 5, time.Minute)
	if err != nil {
		return err
	}
	if !ok {
		return httpapi.Fail(429, "Too many requests. Try again in a minute.")
	}
	// Hide the extra write for a match. Never hold a connection while waiting.
	deadline := time.Now().Add(100 * time.Millisecond)
	address := strings.ToLower(strings.TrimSpace(input.Email))
	if !strings.Contains(address, "@") || len(address) > 254 || !httpapi.IsText(address) {
		address = ""
	}
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		ok, err := allow(ctx, tx, fmt.Sprintf("recover:address:%x", hashToken(address)), 1, 10*time.Minute)
		if err != nil || !ok || s.Mailer == nil {
			return err
		}
		// An unsent random digest identifies this request. Only the worker
		// generates the bearer secret, separately on every delivery attempt.
		_, err = tx.Exec(ctx, `with link as (insert into password_links(user_id,token_hash,expires_at)
			select id,$2,clock_timestamp()+interval '1 hour' from users where lower(email)=$1 and not suspended for update
			on conflict(user_id) do update set token_hash=excluded.token_hash,expires_at=excluded.expires_at
			returning user_id,token_hash,expires_at)
			insert into identity_mail(user_id,email,copy_hash,expires_at)
			select user_id,'',token_hash,expires_at from link on conflict(user_id,email) do update
			set copy_hash=excluded.copy_hash,token_hash=null,expires_at=excluded.expires_at,next_attempt_at=now(),attempts=0`, address, hashToken(NewToken()))
		return err
	})
	if err != nil {
		return err
	}
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-time.After(time.Until(deadline)):
		w.WriteHeader(204)
		return nil
	}
}
