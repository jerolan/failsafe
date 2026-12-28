package identity

import (
	"context"
	"errors"
	"html"
	"log/slog"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/email"
)

func (s *Service) queueInvitation(ctx context.Context, tx pgx.Tx, id int64, send *bool) error {
	if _, err := tx.Exec(ctx, `delete from identity_mail where invitation_id=$1`, id); err != nil {
		return err
	}
	if s.Mailer == nil || (send != nil && !*send) {
		return nil
	}
	_, err := tx.Exec(ctx, `insert into identity_mail(invitation_id,email,copy_hash,expires_at)
		select id,email,token_hash,expires_at from invitations where id=$1`, id)
	return err
}

func (s *Service) DeliverMail(ctx context.Context) {
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for ctx.Err() == nil {
		err := s.deliverOne(ctx)
		if err == nil {
			continue
		}
		if !errors.Is(err, pgx.ErrNoRows) && ctx.Err() == nil {
			slog.Error("Could not process account mail")
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		}
	}
}

func (s *Service) deliverOne(ctx context.Context) error {
	// Commit the digest and lease before SMTP. A crash costs at most a retry;
	// each attempt generates its own secret and supersedes the previous one.
	token := NewToken()
	hash := hashToken(token)
	var address, org string
	var invite, recovery, notice, secondary bool
	err := s.db.QueryRow(ctx, `with job as (
		select m.id, m.email='' as recovery, m.previous_primary is not null as notice, (a.email is not null or m.identity_id is not null) as secondary, coalesce(m.previous_primary,nullif(m.email,''),u.email) as recipient, m.invitation_id is not null as invite, coalesce(o.name,'') as org
		from identity_mail m left join users u on u.id=m.user_id
		left join secondary_emails a on a.user_id=u.id and a.email=m.email and not a.confirmed
		left join password_links l on l.user_id=m.user_id and l.token_hash=m.copy_hash and l.expires_at>now()
		left join invitations i on i.id=m.invitation_id and i.token_hash=m.copy_hash
		left join organizations o on o.id=i.organization_id
		where m.next_attempt_at<=now() and m.expires_at>now() and
		((not u.suspended and (m.previous_primary is not null or a.email is not null or (m.identity_id is not null and can_onboard(u.id,m.identity_id)))) or (m.email='' and l.user_id is not null and not u.suspended) or (not u.suspended and not u.email_confirmed and u.email=m.email) or (i.id is not null and o.delete_after is null))
		order by m.next_attempt_at limit 1 for update of m skip locked)
		update identity_mail m set token_hash=$1, attempts=attempts+1,
		next_attempt_at=now()+interval '1 minute' * (1 << least(attempts,6))
		from job where m.id=job.id returning job.recipient,job.invite,job.org,job.recovery,job.notice,job.secondary`, hash).Scan(&address, &invite, &org, &recovery, &notice, &secondary)
	if err != nil {
		return err
	}
	path, subject, list := "/confirm-email#", "Confirm your email on Failsafe", "confirmation"
	note := "This link expires in 48 hours. If you did not request it, ignore this message."
	if secondary {
		note = "Only confirm if you added this address to your own account. This link expires in 48 hours."
	}
	if recovery {
		path, subject, list = "/reset-password#", "Reset your Failsafe password", "recovery"
		note = "This link expires one hour after the request. If you did not request it, ignore this message."
	} else if invite {
		path, subject, list = "/accept#", "Join "+org+" on Failsafe", "invitations"
		note = "This link expires in 30 days. Accepting confirms your email address."
	}
	link := s.publicURL + path + token
	message := email.Message{ID: NewToken(), List: list, To: address, Subject: subject,
		Text: subject + "\n\n" + link + "\n\n" + note,
		HTML: `<p><a href="` + html.EscapeString(link) + `">` + html.EscapeString(subject) + `</a></p><p>` + note + `</p>`}
	if notice {
		message.List = "security"
		message.Subject = "Your primary Failsafe email has changed"
		message.Text = "Your sign-in address changed. If you did not make this change, contact your server operator immediately."
		message.HTML = "<p>" + message.Text + "</p>"
	}
	again, problem := s.Mailer.Send(ctx, message)
	if problem != nil {
		slog.Warn("Account mail delivery failed", "retry", again)
		if again {
			return nil
		}
	}
	_, err = s.db.Exec(ctx, `update identity_mail set next_attempt_at=null where token_hash=$1`, hash)
	return err
}
