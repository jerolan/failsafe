package identity

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

// Only a configured direct peer may supply the final hop it appended.
func (s *Service) clientIP(r *http.Request) string {
	host, _, _ := net.SplitHostPort(r.RemoteAddr)
	peer, err := netip.ParseAddr(host)
	if err == nil && s.TrustedProxy.Contains(peer.Unmap()) {
		chain := r.Header.Values("X-Forwarded-For")
		if len(chain) > 0 {
			last := chain[len(chain)-1]
			ip, err := netip.ParseAddr(strings.TrimSpace(last[strings.LastIndexByte(last, ',')+1:]))
			if err == nil && ip.Zone() == "" {
				return ip.Unmap().String()
			}
		}
	}
	return host
}

func (s *Service) registerUser(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	code, err := s.SetupCode(ctx)
	if err != nil {
		return err
	}
	if !s.System.Signup || code != "" {
		return httpapi.Fail(403, "Registration is closed.")
	}
	var input struct{ Email, Password string }
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	ok, err := s.allow(ctx, "registration:"+s.clientIP(r), 10, time.Hour)
	if err != nil {
		return err
	}
	if !ok {
		return httpapi.Fail(429, "Too many registrations. Try again in an hour.")
	}
	address, err := validEmail(input.Email)
	if err != nil {
		return err
	}
	if problem := passwordProblem(input.Password, address, ""); problem != "" {
		return httpapi.Invalid("password", problem)
	}
	hash, err := hashPassword(ctx, input.Password)
	if err != nil {
		return err
	}
	var session string
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var id int64
		err := tx.QueryRow(ctx, `insert into users(email,password_hash) values($1,$2)
			on conflict do nothing returning id`, address, hash).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Invalid("email", "This address is already registered. Log in instead.")
		}
		if err != nil {
			return err
		}
		if s.Mailer != nil {
			if err := queueConfirmation(ctx, tx, id, address); err != nil {
				return err
			}
		}
		session, err = createSession(ctx, tx, id)
		return err
	})
	if err != nil {
		return err
	}
	s.setCookie(w, session, int(sessionLifetime.Seconds()))
	w.WriteHeader(204)
	return nil
}

func queueConfirmation(ctx context.Context, tx pgx.Tx, id int64, address string) error {
	_, err := tx.Exec(ctx, `insert into identity_mail(user_id,email,expires_at)
		values($1,$2,clock_timestamp()+interval '48 hours') on conflict(user_id,email)
		do update set token_hash=null,expires_at=excluded.expires_at,next_attempt_at=now(),attempts=0`, id, address)
	return err
}

func (s *Service) resendConfirmation(w http.ResponseWriter, r *http.Request) error {
	if s.Mailer == nil {
		return httpapi.Fail(400, "Email confirmation is unavailable.")
	}
	ctx := r.Context()
	id := From(ctx).UserID
	cookie, err := r.Cookie(sessionCookie)
	if err != nil {
		return httpapi.Fail(401, "Log in to continue.")
	}
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var address string
		err := tx.QueryRow(ctx, `select u.email from users u join sessions s on s.user_id=u.id
			where u.id=$1 and not u.suspended and not u.email_confirmed and s.token_hash=$2
			and s.expires_at>clock_timestamp() for update of u,s`, id, hashToken(cookie.Value)).Scan(&address)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Fail(400, "Refresh the page to check your email status.")
		}
		if err != nil {
			return err
		}
		ok, err := allow(ctx, tx, fmt.Sprintf("confirm:%d", id), 10, time.Minute)
		if err != nil {
			return err
		}
		if !ok {
			return httpapi.Fail(429, "Too many confirmation requests. Try again in a minute.")
		}
		return queueConfirmation(ctx, tx, id, address)
	})
	if err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}

func (s *Service) confirmEmail(w http.ResponseWriter, r *http.Request) error {
	var input struct{ Token string }
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	ctx := r.Context()
	hash := hashToken(input.Token)
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// Lock the user first, then recheck the current proof after any resend.
		var id int64
		var primary, address string
		var identity *int64
		err := tx.QueryRow(ctx, `select u.id,u.email from users u join identity_mail m on m.user_id=u.id
			where m.token_hash=$1 and not u.suspended and m.previous_primary is null and m.email<>'' and
			(m.identity_id is not null or (m.email=u.email and not u.email_confirmed) or (m.email<>u.email and u.email_confirmed))
			for update of u`, hash).Scan(&id, &primary)
		if err != nil {
			return err
		}
		err = tx.QueryRow(ctx, `delete from identity_mail where token_hash=$1 and user_id=$2
			and expires_at>clock_timestamp() returning email,identity_id`, hash, id).Scan(&address, &identity)
		if err != nil {
			return err
		}
		if identity != nil {
			if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(hashtextextended(lower($1),541))`, address); err != nil {
				return err
			}
			// A stale proof cannot change an ordinary account or claim an
			// address that was registered while the message was in flight.
			return tx.QueryRow(ctx, `update users set email=$1,email_confirmed=true where id=$2 and can_onboard($2,$3)
				and not exists(select from users where lower(email)=lower($1))
				and not exists(select from secondary_emails where confirmed and lower(email)=lower($1)) returning id`, address, id, *identity).Scan(&id)
		}
		if address != primary {
			return confirmSecondary(ctx, tx, id, address)
		}
		_, err = tx.Exec(ctx, `update users set email_confirmed=true where id=$1`, id)
		return err
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.Fail(400, "This link is no longer valid. Request another in your profile.")
	}
	if err != nil {
		return err
	}
	w.WriteHeader(204)
	return nil
}
