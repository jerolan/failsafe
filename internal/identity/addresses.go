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

type mailbox struct {
	Email    string `json:"email"`
	Primary  bool   `json:"isPrimary"`
	Verified bool   `json:"isVerified"`
}

func (s *Service) addresses(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	id := From(ctx).UserID
	user := strconv.FormatInt(id, 10)
	if key := r.PathValue("account"); key != "me" && key != user {
		return httpapi.Fail(404, "Account not found")
	}
	w.Header().Set("Cache-Control", "no-store")
	if r.Method == http.MethodGet {
		rows, err := s.db.Query(ctx, `select email,true as main,email_confirmed from users where id=$1
			union all select email,false,confirmed from secondary_emails where user_id=$1 order by main desc,email`, id)
		if err != nil {
			return err
		}
		list, err := pgx.CollectRows(rows, pgx.RowToStructByPos[mailbox])
		if err != nil {
			return err
		}
		return httpapi.Write(w, 200, list)
	}
	var input struct{ Email string }
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	address, err := validEmail(input.Email)
	if err != nil {
		return err
	}
	resend := strings.HasSuffix(strings.TrimSuffix(r.URL.Path, "/"), "/confirm")
	if s.Mailer == nil && r.Method != http.MethodDelete {
		return httpapi.Fail(400, "Configure SMTP before adding or changing email addresses.")
	}
	for _, key := range []string{"addresses:user:" + user, "addresses:ip:" + s.clientIP(r)} {
		ok, err := s.allow(ctx, key, 10, time.Minute)
		if err != nil {
			return err
		}
		if !ok {
			return httpapi.Fail(429, "Too many email changes. Try again in a minute.")
		}
	}
	cookie, _ := r.Cookie(sessionCookie)
	session := loginDigest(cookie.Value)
	var result mailbox
	status := 204
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var primary string
		var verified, same bool
		err := tx.QueryRow(ctx, `select email,email_confirmed,lower(email)=lower($2) from users
			where id=$1 and not suspended for update`, id, address).Scan(&primary, &verified, &same)
		if err != nil {
			return err
		}
		var active bool
		err = tx.QueryRow(ctx, `select true from sessions where user_id=$1 and token_hash=$2
			and expires_at>clock_timestamp() and created_at>clock_timestamp()-interval '3 hours' for update`, id, session).Scan(&active)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Fail(403, "Sign in again to change email addresses. A login lasts three hours for security changes.")
		}
		if err != nil {
			return err
		}
		if actor := From(ctx); actor.Scoped {
			// The user and recent session are locked. No address is reserved
			// until ownership is proven, and confirmation checks this again.
			var ok bool
			err := tx.QueryRow(ctx, `select can_onboard($1,$2)`, id, actor.identity).Scan(&ok)
			if err != nil {
				return err
			}
			if !ok || r.Method != "POST" || resend {
				return httpapi.ErrNotFound
			}
			if _, err := tx.Exec(ctx, `delete from identity_mail where user_id=$1 and identity_id is not null`, id); err != nil {
				return err
			}
			_, err = tx.Exec(ctx, `insert into identity_mail(user_id,email,identity_id,expires_at)
				values($1,$2,$3,clock_timestamp()+interval '48 hours')`, id, address, actor.identity)
			return err
		}
		if same && resend && !verified {
			return queueConfirmation(ctx, tx, id, primary)
		}
		if same {
			return httpapi.Fail(400, "This is already your primary address.")
		}
		if !verified {
			return httpapi.Fail(400, "Confirm your primary address first.")
		}
		err = tx.QueryRow(ctx, `select email,confirmed from secondary_emails where user_id=$1 and lower(email)=lower($2)`, id, address).Scan(&result.Email, &result.Verified)
		if err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if r.Method == http.MethodPost && !resend {
			if err == nil {
				return httpapi.Invalid("email", "Already on your account.")
			}
			tag, err := tx.Exec(ctx, `insert into secondary_emails(user_id,email) select $1::bigint,$2
				where (select count(*) from secondary_emails where user_id=$1)<199`, id, address)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return httpapi.Fail(400, "Remove an address first. The limit is 200.")
			}
			status, result.Email = 201, address
			return queueConfirmation(ctx, tx, id, address)
		}
		if err != nil {
			return httpapi.Fail(404, "Address not found.")
		}
		if resend {
			if result.Verified {
				return httpapi.Fail(400, "Already confirmed.")
			}
			return queueConfirmation(ctx, tx, id, result.Email)
		}
		if r.Method == http.MethodPut && !result.Verified {
			return httpapi.Fail(400, "Confirm this address first.")
		}
		if _, err := tx.Exec(ctx, `with revoked as (delete from identity_mail where user_id=$1 and email=$2)
			delete from secondary_emails where user_id=$1 and email=$2`, id, result.Email); err != nil {
			return err
		}
		if r.Method == http.MethodDelete {
			return nil
		}
		// Keep the old login reserved as it moves between tables. Migration
		// 0042 invalidates password links on the same update.
		if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(hashtextextended(lower($1),541))`, primary); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `with ended as (delete from sessions where user_id=$1 and token_hash<>$2),
			pending as (delete from pending_logins where user_id=$1),
			kept as (insert into secondary_emails values($1,$3,true))
			update users set email=$4 where id=$1`, id, session, primary, result.Email); err != nil {
			return err
		}
		status, result.Primary = 200, true
		_, err = tx.Exec(ctx, `insert into identity_mail(user_id,email,previous_primary,expires_at)
			values($1,$2,$3,now()+interval '48 hours')`, id, "notice:"+NewToken(), primary)
		return err
	})
	if err != nil {
		return err
	}
	if status == 204 {
		w.WriteHeader(status)
		return nil
	}
	return httpapi.Write(w, status, result)
}

func confirmSecondary(ctx context.Context, tx pgx.Tx, id int64, address string) error {
	if _, err := tx.Exec(ctx, `select pg_advisory_xact_lock(hashtextextended(lower($1),541))`, address); err != nil {
		return err
	}
	return tx.QueryRow(ctx, `update secondary_emails set confirmed=true where user_id=$1 and email=$2 and not confirmed
		and not exists(select from users where lower(email)=lower($2))
		and not exists(select from secondary_emails where confirmed and lower(email)=lower($2)) returning user_id`, id, address).Scan(&id)
}
