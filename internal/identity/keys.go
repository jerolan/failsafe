package identity

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/go-webauthn/webauthn/protocol"
	wa "github.com/go-webauthn/webauthn/webauthn"
	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

const keysPath = "/internal/keys"

var (
	keysUnavailable = httpapi.Fail(409, "Security keys require HTTPS or http://localhost. Check FAILSAFE_URL")
	keyRejected     = httpapi.Fail(400, "Could not verify the key. Start again or use another sign-in method")
)

func relyingParty(address string) *wa.WebAuthn {
	u, err := url.Parse(strings.ToLower(address))
	if err != nil || net.ParseIP(u.Hostname()) != nil || (u.Scheme != "https" && !(u.Scheme == "http" && u.Hostname() == "localhost")) {
		return nil
	}
	if u.Scheme == "https" && u.Port() == "443" || u.Scheme == "http" && u.Port() == "80" {
		u.Host = u.Hostname()
	}
	rp, err := wa.New(&wa.Config{RPDisplayName: "Failsafe", RPID: u.Hostname(), RPOrigins: []string{u.String()}})
	if err != nil {
		return nil
	}
	return rp
}

func (s *Service) keyOrigin() string {
	if s.rp == nil {
		return ""
	}
	return s.rp.Config.RPOrigins[0]
}

type keyUser struct {
	handle []byte
	email  string
	keys   wa.Credentials
}

func (u keyUser) WebAuthnID() []byte                   { return u.handle }
func (u keyUser) WebAuthnName() string                 { return u.email }
func (u keyUser) WebAuthnDisplayName() string          { return u.email }
func (u keyUser) WebAuthnCredentials() []wa.Credential { return u.keys }

// All credential reads for verification follow the user row lock. This also
// serializes signature counter checks with removal and concurrent logins.
func loadKeyUser(ctx context.Context, tx pgx.Tx, id int64) (keyUser, error) {
	var user keyUser
	err := tx.QueryRow(ctx, "select webauthn_handle,email from users where id=$1", id).Scan(&user.handle, &user.email)
	if err != nil {
		return user, err
	}
	rows, err := tx.Query(ctx, "select credential from authenticators where user_id=$1 and kind='webauthn'", id)
	if err != nil {
		return user, err
	}
	defer rows.Close()
	for rows.Next() {
		var data []byte
		if err := rows.Scan(&data); err != nil {
			return user, err
		}
		var key wa.Credential
		if err := json.Unmarshal(data, &key); err != nil {
			return user, err
		}
		user.keys = append(user.keys, key)
	}
	return user, rows.Err()
}

type factorInput struct {
	Code       string
	Name       string
	Passkey    bool
	Credential json.RawMessage
}

func (s *Service) startRegistration(ctx context.Context, tx pgx.Tx, id int64, session []byte, passkey bool) (*protocol.CredentialCreation, error) {
	if s.rp == nil {
		return nil, keysUnavailable
	}
	user, err := loadKeyUser(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	if user.handle == nil {
		user.handle = randomBytes(32)
		if _, err := tx.Exec(ctx, "update users set webauthn_handle=$2 where id=$1", id, user.handle); err != nil {
			return nil, err
		}
	}
	uv, rk := protocol.VerificationDiscouraged, protocol.ResidentKeyRequirementDiscouraged
	if passkey {
		uv, rk = protocol.VerificationRequired, protocol.ResidentKeyRequirementRequired
	}
	creation, state, err := s.rp.BeginRegistration(user,
		wa.WithExclusions(user.keys.CredentialDescriptors()),
		wa.WithAuthenticatorSelection(protocol.AuthenticatorSelection{UserVerification: uv}),
		wa.WithResidentKeyRequirement(rk), wa.WithExtensions(wa.WithExtensionCredProps()))
	if err != nil {
		return nil, err
	}
	_, err = tx.Exec(ctx, `update sessions set key_setup=$2,key_setup_until=clock_timestamp()+interval '2 minutes'
		where token_hash=$1`, session, state)
	return creation, err
}

func keyName(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" || !httpapi.IsText(name) || utf8.RuneCountInString(name) > 60 {
		return "", httpapi.Invalid("name", "Enter a key name of up to 60 characters")
	}
	return name, nil
}

func (s *Service) registerKey(ctx context.Context, tx pgx.Tx, id int64, session []byte, input factorInput) error {
	if s.rp == nil {
		return keysUnavailable
	}
	name, err := keyName(input.Name)
	if err != nil {
		return err
	}
	var state wa.SessionData
	err = tx.QueryRow(ctx, `select key_setup from sessions where token_hash=$1 and key_setup_until>clock_timestamp()`, session).Scan(&state)
	if errors.Is(err, pgx.ErrNoRows) {
		return keyRejected
	}
	if err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, "update sessions set key_setup=null,key_setup_until=null where token_hash=$1", session); err != nil {
		return err
	}
	parsed, err := protocol.ParseCredentialCreationResponseBytes(input.Credential)
	if err != nil || state.RelyingPartyID != s.rp.Config.RPID {
		return keyRejected
	}
	user, err := loadKeyUser(ctx, tx, id)
	if err != nil {
		return err
	}
	key, err := s.rp.CreateCredential(user, state, parsed)
	if err != nil || len(key.ID) == 0 || len(key.ID) > 1023 {
		return keyRejected
	}
	passkey := state.UserVerification == protocol.VerificationRequired
	if passkey && (key.Extensions.RK == nil || !*key.Extensions.RK) {
		return httpapi.Fail(400, "This device did not confirm a discoverable passkey. Add it as a security key instead")
	}
	data, err := json.Marshal(key)
	if err != nil {
		return err
	}
	tag, err := tx.Exec(ctx, `insert into authenticators(user_id,kind,credential_id,credential,device_name,passkey)
		values ($1,'webauthn',$2,$3,$4,$5) on conflict do nothing`, id, key.ID, data, name, passkey)
	if err == nil && tag.RowsAffected() == 0 {
		return keyRejected
	}
	return err
}

func editKey(r *http.Request, tx pgx.Tx, id int64, input factorInput) error {
	key, err := base64.RawURLEncoding.DecodeString(r.PathValue("key"))
	if err != nil {
		return httpapi.ErrNotFound
	}
	query := "delete from authenticators where user_id=$1 and kind='webauthn' and credential_id=$2"
	args := []any{id, key}
	if r.Method == http.MethodPut {
		name, err := keyName(input.Name)
		if err != nil {
			return err
		}
		query = "update authenticators set device_name=$3 where user_id=$1 and kind='webauthn' and credential_id=$2"
		args = append(args, name)
	}
	tag, err := tx.Exec(r.Context(), query, args...)
	if err == nil && tag.RowsAffected() == 0 {
		return httpapi.ErrNotFound
	}
	return err
}
