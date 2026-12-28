package identity

import (
	"context"
	"errors"
	"net/http"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

func recentLogin(ctx context.Context, db queryer, id int64, session []byte) error {
	var ok bool
	err := db.QueryRow(ctx, `select true from sessions where user_id=$1 and token_hash=$2
		and expires_at>clock_timestamp() and created_at>clock_timestamp()-interval '3 hours' for update`, id, session).Scan(&ok)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.Fail(403, "Log out and sign in again. Security changes require a login within three hours.")
	}
	return err
}

// Serialize first login and explicit connection even before either user exists.
func lockIdentity(ctx context.Context, tx pgx.Tx, issuer, subject string) error {
	_, err := tx.Exec(ctx, `select pg_advisory_xact_lock(hashtextextended($1,547))`, issuer+":"+subject)
	return err
}

func (s *Service) identityUser(ctx context.Context, tx pgx.Tx, proof *identityProof) (int64, string, error) {
	issuer := s.OpenID.key()
	if err := lockIdentity(ctx, tx, issuer, proof.Subject); err != nil {
		return 0, "", err
	}
	if s.OpenID.id != 0 {
		return s.organizationUser(ctx, tx, proof)
	}
	var id int64
	var hash string
	err := tx.QueryRow(ctx, `select user_id from login_identities where issuer=$1 and subject=$2`, issuer, proof.Subject).Scan(&id)
	if err == nil {
		// Disconnect also locks the user. Recheck ownership after waiting.
		err = tx.QueryRow(ctx, `select password_hash from users where id=$1 and not suspended for update`, id).Scan(&hash)
		if err == nil {
			err = tx.QueryRow(ctx, `select user_id from login_identities where issuer=$1 and subject=$2 and user_id=$3`, issuer, proof.Subject, id).Scan(&id)
		}
		return id, hash, err
	}
	if !errors.Is(err, pgx.ErrNoRows) || !s.OpenID.Signup || (!proof.Verified && s.OpenID.social == "") {
		return 0, "", err
	}
	address, err := validEmail(proof.Email)
	if err != nil {
		return 0, "", err
	}
	// Generic OpenID historically leaves the editable name blank.
	name := ""
	if s.OpenID.social != "" {
		name = proof.Name
	}
	err = tx.QueryRow(ctx, `insert into users(email,password_hash,email_confirmed,name) values($1,'',$2,$3)
		on conflict do nothing returning id`, address, proof.Verified, name).Scan(&id)
	if err == nil {
		_, err = tx.Exec(ctx, `insert into login_identities(issuer,subject,user_id) values($1,$2,$3)`, issuer, proof.Subject, id)
	}
	if err == nil && !proof.Verified && s.Mailer != nil {
		err = queueConfirmation(ctx, tx, id, address)
	}
	return id, "", err
}

func (s *Service) connectOIDC(ctx context.Context, session []byte, proof *identityProof) error {
	subject := proof.Subject
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := lockIdentity(ctx, tx, s.OpenID.key(), subject); err != nil {
			return err
		}
		if s.OpenID.id != 0 {
			if err := s.lockProvider(ctx, tx); err != nil {
				return err
			}
		}
		var id int64
		err := tx.QueryRow(ctx, `select u.id from users u join sessions s on s.user_id=u.id
			where s.token_hash=$1 and not u.suspended and u.email_confirmed for update of u`, session).Scan(&id)
		if err != nil {
			return err
		}
		if err := recentLogin(ctx, tx, id, session); err != nil {
			return err
		}
		if s.OpenID.id != 0 {
			var linked int64
			return tx.QueryRow(ctx, `insert into organization_identities(organization_id,provider_id,subject,user_id,member_id,claimed_name,claimed_email)
				select organization_id,$1,$2,user_id,id,$5,$6 from members where organization_id=$3 and user_id=$4 returning id`,
				s.OpenID.id, subject, s.OpenID.org, id, proof.Name, proof.Email).Scan(&linked)
		}
		if _, err := tx.Exec(ctx, `insert into login_identities(issuer,subject,user_id) values($1,$2,$3)`, s.OpenID.key(), subject, id); err != nil {
			return err
		}
		return closeOtherLogins(ctx, tx, id, session)
	})
}

func closeOtherLogins(ctx context.Context, tx pgx.Tx, id int64, session []byte) error {
	_, err := tx.Exec(ctx, `with pending as (delete from pending_logins where user_id=$1)
		delete from sessions where user_id=$1 and token_hash<>$2`, id, session)
	return err
}

// Called after deletion, under the user lock shared with key management.
func (s *Service) requireLoginMethod(ctx context.Context, tx pgx.Tx, id int64) error {
	issuers := []string{s.OpenID.Issuer}
	for _, provider := range s.Social {
		issuers = append(issuers, socialKey(provider.Name, provider.URL))
	}
	var ok bool
	err := tx.QueryRow(ctx, `select password_hash<>'' or exists(select from authenticators where user_id=$1 and passkey)
		or exists(select from login_identities where user_id=$1 and issuer=any($2)) from users where id=$1`, id, issuers).Scan(&ok)
	if err == nil && !ok {
		return httpapi.Fail(409, "Add a password or passkey before removing your last login method.")
	}
	return err
}

func (s *Service) disconnectOIDC(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	id := From(ctx).UserID
	cookie, _ := r.Cookie(sessionCookie)
	session := hashToken(cookie.Value)
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `select id from users where id=$1 for update`, id); err != nil {
			return err
		}
		if err := recentLogin(ctx, tx, id, session); err != nil {
			return err
		}
		issuer := s.OpenID.Issuer
		if name := r.URL.Query().Get("social"); name != "" {
			provider := s.socialProvider(name)
			if provider == nil {
				return httpapi.ErrNotFound
			}
			issuer = provider.OpenID.key()
		}
		tag, err := tx.Exec(ctx, `delete from login_identities where user_id=$1 and issuer=$2`, id, issuer)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpapi.ErrNotFound
		}
		if err := s.requireLoginMethod(ctx, tx, id); err != nil {
			return err
		}
		return closeOtherLogins(ctx, tx, id, session)
	})
	if err == nil {
		w.WriteHeader(204)
	}
	return err
}
