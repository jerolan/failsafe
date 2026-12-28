package identity

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

type providerInfo struct {
	ID       int64  `json:"id"`
	Name     string `json:"name"`
	Issuer   string `json:"issuer"`
	ClientID string `json:"clientID,omitempty"`
}

func (s *Service) listProviders(w http.ResponseWriter, r *http.Request) error {
	slug := r.PathValue("slug")
	var org int64
	manage := From(r.Context()) != nil
	if manage {
		slug = From(r.Context()).Organization.Slug
		org = From(r.Context()).Organization.ID
	}
	rows, err := s.db.Query(r.Context(), `select p.id,p.name,p.issuer,case when $2 then p.client_id else '' end
		from organization_providers p join organizations o on o.id=p.organization_id
		where o.slug=$1 and o.delete_after is null and ($3::bigint=0 or o.id=$3) order by p.id`, slug, manage, org)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[providerInfo])
	if err != nil {
		return err
	}
	return httpapi.Write(w, 200, all)
}

func providerBinding(id int64) []byte {
	return []byte("failsafe:provider:" + strconv.FormatInt(id, 10))
}

func (s *Service) manageProvider(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	actor := From(ctx)
	org := actor.Organization.ID
	cookie, _ := r.Cookie(sessionCookie)
	var input struct{ Name, Issuer, ClientID, Secret, Preset string }
	if r.Method != "DELETE" {
		if err := httpapi.Read(w, r, &input); err != nil {
			return err
		}
		if input.Secret == "" {
			return httpapi.Invalid("secret", "Enter the client secret.")
		}
	}
	if r.Method == "POST" {
		input.Name = strings.TrimSpace(input.Name)
		input.ClientID = strings.TrimSpace(input.ClientID)
		if input.Preset == "google" {
			input.Issuer = "https://accounts.google.com"
		}
		u, err := url.Parse(input.Issuer)
		if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(input.Issuer, "?#\\") || len(input.Issuer) > 1024 ||
			(u.Scheme != "https" && !(s.AllowPrivateProviders && !s.secure && u.Scheme == "http")) {
			return httpapi.Invalid("issuer", "Enter an HTTPS issuer URL without credentials, query or fragment.")
		}
		if input.Name == "" || utf8.RuneCountInString(input.Name) > 100 || input.ClientID == "" || len(input.ClientID) > 512 || input.Secret == "" || !httpapi.IsText(input.ClientID) || !displayText(input.Name) {
			return httpapi.Fail(400, "Enter a provider name, client ID and secret.")
		}
	}
	var id int64
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// Serialize the count and insertion across replicas and role changes.
		if _, err := tx.Exec(ctx, `select id from organizations where id=$1 for update`, org); err != nil {
			return err
		}
		if err := LockAccess(ctx, tx, WriteOrganization); err != nil {
			return err
		}
		if err := recentLogin(ctx, tx, actor.UserID, hashToken(cookie.Value)); err != nil {
			return err
		}
		if r.Method != "POST" {
			id, err := strconv.ParseInt(r.PathValue("provider"), 10, 64)
			if err != nil {
				return httpapi.ErrNotFound
			}
			query := `delete from organization_providers where organization_id=$1 and id=$2`
			args := []any{org, id}
			if r.Method == "PUT" {
				if s.cipher == nil {
					return httpapi.Fail(409, "Configure FAILSAFE_MFA_KEY first.")
				}
				query = `update organization_providers set secret=$3 where organization_id=$1 and id=$2`
				args = append(args, s.cipher.Seal(nil, nil, []byte(input.Secret), providerBinding(id)))
			}
			tag, err := tx.Exec(ctx, query, args...)
			if err == nil && tag.RowsAffected() == 0 {
				return httpapi.ErrNotFound
			}
			return err
		}
		if s.cipher == nil {
			return httpapi.Fail(409, "Ask the operator to configure FAILSAFE_MFA_KEY first.")
		}
		err := tx.QueryRow(ctx, `insert into organization_providers(organization_id,name,issuer,client_id,secret)
			select $1,$2,$3,$4,'' where (select count(*) from organization_providers where organization_id=$1)<10 returning id`,
			org, input.Name, input.Issuer, input.ClientID).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Fail(409, "An organization can have up to ten providers.")
		}
		if err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `update organization_providers set secret=$2 where id=$1`, id, s.cipher.Seal(nil, nil, []byte(input.Secret), providerBinding(id)))
		return err
	})
	if err != nil {
		return err
	}
	if r.Method != "POST" {
		w.WriteHeader(204)
		return nil
	}
	return httpapi.Write(w, 201, providerInfo{id, input.Name, input.Issuer, input.ClientID})
}

// Use a request-local configuration. A missing row never selects the instance.
func (s *Service) organizationProvider(ctx context.Context, id int64) (*Service, error) {
	var p OpenID
	var encrypted []byte
	err := s.db.QueryRow(ctx, `select p.organization_id,o.slug,p.issuer,p.client_id,p.secret from organization_providers p
		join organizations o on o.id=p.organization_id where p.id=$1 and o.delete_after is null`, id).
		Scan(&p.org, &p.slug, &p.Issuer, &p.ClientID, &encrypted)
	if err != nil || s.cipher == nil {
		return nil, httpapi.ErrNotFound
	}
	secret, err := s.cipher.Open(nil, nil, encrypted, providerBinding(id))
	if err != nil {
		return nil, httpapi.ErrNotFound
	}
	p.Secret, p.id = string(secret), id
	local := *s
	local.OpenID = p
	return &local, nil
}

func (s *Service) lockProvider(ctx context.Context, tx pgx.Tx) error {
	var ok bool
	return tx.QueryRow(ctx, `select true from organization_providers p join organizations o on o.id=p.organization_id
		where p.id=$1 and o.id=$2 and o.delete_after is null for share of o,p`, s.OpenID.id, s.OpenID.org).Scan(&ok)
}

func (s *Service) organizationUser(ctx context.Context, tx pgx.Tx, proof *identityProof) (int64, string, error) {
	if err := s.lockProvider(ctx, tx); err != nil {
		return 0, "", err
	}
	var id int64
	var member *int64
	var hash string
	err := tx.QueryRow(ctx, `select id,user_id,member_id from organization_identities where provider_id=$1 and subject=$2`,
		s.OpenID.id, proof.Subject).Scan(&proof.identity, &id, &member)
	if err == nil {
		err = tx.QueryRow(ctx, `select password_hash from users where id=$1 and not suspended and exists
			(select from members where id=$2 and user_id=$1 and organization_id=$3) for update`, id, member, s.OpenID.org).Scan(&hash)
		if err == nil {
			_, err = tx.Exec(ctx, `update organization_identities set claimed_name=$2,claimed_email=$3,last_login=clock_timestamp() where id=$1`, proof.identity, proof.Name, proof.Email)
		}
		return id, hash, err
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return 0, "", err
	}
	// An organization cannot attest ownership of a mailbox, even with email_verified.
	err = tx.QueryRow(ctx, `with fresh as (select nextval('users_id_seq') as id),
		u as (insert into users(id,email,password_hash,email_confirmed,subscribe_by_default) overriding system value
		select id,'member:'||id,'',false,false from fresh returning id),
		m as (insert into members(organization_id,user_id,role) select $2,id,'member' from u returning id,user_id)
		insert into organization_identities(organization_id,provider_id,subject,user_id,member_id,provisioned,claimed_name,claimed_email)
		select $2,$3,$4,user_id,id,true,$1,$5 from m returning id,user_id`, proof.Name, s.OpenID.org, s.OpenID.id, proof.Subject, proof.Email).Scan(&proof.identity, &id)
	return id, "", err
}

func displayText(value string) bool {
	return httpapi.IsText(value) && !strings.Contains(strings.ToLower(value), "@accounts.invalid") && !strings.ContainsFunc(value, func(r rune) bool {
		return unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
	})
}

func displayClaims(name, email string) (string, string) {
	name = strings.TrimSpace(name)
	if !displayText(name) || utf8.RuneCountInString(name) > 100 {
		name = ""
	}
	if _, err := validEmail(email); err != nil || !displayText(email) {
		email = ""
	}
	return name, email
}
