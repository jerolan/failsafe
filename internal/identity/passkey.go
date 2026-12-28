package identity

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"time"

	"github.com/go-webauthn/webauthn/protocol"
	wa "github.com/go-webauthn/webauthn/webauthn"
	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

const passkeyCookie = "failsafe_passkey"

func (s *Service) beginPasskey(w http.ResponseWriter, r *http.Request) error {
	if err := httpapi.ReadUpTo(1024, w, r, &struct{}{}); err != nil {
		return err
	}
	if s.rp == nil {
		return keysUnavailable
	}
	// No account is known yet. Never charge a claimed handle or trust
	// forwarding headers for this anonymous allocation limit.
	ip, _, _ := net.SplitHostPort(r.RemoteAddr)
	ok, err := s.allow(r.Context(), "passkey:"+ip, 60, time.Minute)
	if err != nil {
		return err
	}
	if !ok {
		return httpapi.Fail(429, "Too many passkey requests. Wait one minute and try again")
	}
	options, state, err := s.rp.BeginDiscoverableLogin(wa.WithUserVerification(protocol.VerificationRequired))
	if err != nil {
		return err
	}
	token := NewToken()
	_, err = s.db.Exec(r.Context(), `insert into passkey_logins(token_hash,request,expires_at)
		values ($1,$2,clock_timestamp()+interval '2 minutes')`, hashToken(token), state)
	if err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{Name: passkeyCookie, Value: token, Path: "/internal/passkey", MaxAge: 120,
		HttpOnly: true, Secure: s.secure, SameSite: http.SameSiteStrictMode})
	w.Header().Set("Cache-Control", "no-store")
	return httpapi.Write(w, 200, options)
}

func (s *Service) finishPasskey(w http.ResponseWriter, r *http.Request) error {
	var input factorInput
	if err := httpapi.ReadUpTo(64<<10, w, r, &input); err != nil {
		return err
	}
	cookie, err := r.Cookie(passkeyCookie)
	if err != nil || s.rp == nil {
		return keyRejected
	}
	ctx := r.Context()
	var token string
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var state wa.SessionData
		err := tx.QueryRow(ctx, `delete from passkey_logins where token_hash=$1 and expires_at>clock_timestamp()
			returning request`, hashToken(cookie.Value)).Scan(&state)
		if errors.Is(err, pgx.ErrNoRows) {
			return nil
		}
		if err != nil {
			return err
		}
		// Invalid responses commit the deletion without issuing a session.
		id, err := s.verifyPasskey(ctx, tx, state, input.Credential)
		if err != nil || id == 0 {
			return err
		}
		token, err = createSession(ctx, tx, id)
		return err
	})
	if err != nil {
		return err
	}
	if token == "" {
		return keyRejected
	}
	s.setCookie(w, token, int(sessionLifetime.Seconds()))
	w.WriteHeader(204)
	return nil
}

func (s *Service) verifyPasskey(ctx context.Context, tx pgx.Tx, state wa.SessionData, response json.RawMessage) (int64, error) {
	parsed, err := protocol.ParseCredentialRequestResponseBytes(response)
	if err != nil || state.RelyingPartyID != s.rp.Config.RPID {
		return 0, nil
	}
	// Resolve the account once and lock it before re-reading the credential.
	// A suspension that won the lock invalidates even a signed response.
	var id int64
	err = tx.QueryRow(ctx, `select u.id from users u join authenticators a on a.user_id=u.id
		where not u.suspended and a.kind='webauthn' and a.passkey and a.credential_id=$1 and u.webauthn_handle=$2 for update of u`,
		[]byte(parsed.RawID), parsed.Response.UserHandle).Scan(&id)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	user, err := loadKeyUser(ctx, tx, id)
	if err != nil {
		return 0, err
	}
	_, key, err := s.rp.ValidatePasskeyLogin(func(rawID, handle []byte) (wa.User, error) {
		if !bytes.Equal(user.handle, handle) {
			return nil, keyRejected
		}
		return user, nil
	}, state, parsed)
	if err != nil {
		return 0, nil
	}
	ok, err := saveAssertion(ctx, tx, id, key, true)
	if !ok {
		return 0, err
	}
	return id, nil
}

// The password challenge is already locked and bound to the current hash.
func (s *Service) startKeyLogin(ctx context.Context, tx pgx.Tx, id int64, challenge []byte) (*protocol.CredentialAssertion, error) {
	if s.rp == nil {
		return nil, keysUnavailable
	}
	user, err := loadKeyUser(ctx, tx, id)
	if err != nil {
		return nil, err
	}
	if len(user.keys) == 0 {
		return nil, keyRejected
	}
	options, state, err := s.rp.BeginLogin(user, wa.WithUserVerification(protocol.VerificationDiscouraged))
	if err != nil {
		return nil, err
	}
	_, err = tx.Exec(ctx, `update pending_logins set key_request=$2,key_until=clock_timestamp()+interval '2 minutes'
		where token_hash=$1`, challenge, state)
	return options, err
}

func (s *Service) verifySecondKey(ctx context.Context, tx pgx.Tx, id int64, challenge []byte, response json.RawMessage) (bool, error) {
	if s.rp == nil {
		return false, keysUnavailable
	}
	var state wa.SessionData
	err := tx.QueryRow(ctx, `select key_request from pending_logins where token_hash=$1 and key_until>clock_timestamp()`, challenge).Scan(&state)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if _, err := tx.Exec(ctx, "update pending_logins set key_request=null,key_until=null where token_hash=$1", challenge); err != nil {
		return false, err
	}
	parsed, err := protocol.ParseCredentialRequestResponseBytes(response)
	if err != nil || state.RelyingPartyID != s.rp.Config.RPID {
		return false, nil
	}
	user, err := loadKeyUser(ctx, tx, id)
	if err != nil {
		return false, err
	}
	key, err := s.rp.ValidateLogin(user, state, parsed)
	if err != nil {
		return false, nil
	}
	return saveAssertion(ctx, tx, id, key, false)
}

func saveAssertion(ctx context.Context, tx pgx.Tx, id int64, key *wa.Credential, passwordless bool) (bool, error) {
	// Zero on both sides means the authenticator does not support counters.
	// Otherwise the library flags a non-increasing count as a possible clone.
	if key.Authenticator.CloneWarning {
		return false, nil
	}
	data, err := json.Marshal(key)
	if err != nil {
		return false, err
	}
	tag, err := tx.Exec(ctx, `update authenticators set credential=$3 where user_id=$1 and kind='webauthn'
		and credential_id=$2 and (not $4::boolean or passkey)`, id, key.ID, data, passwordless)
	return tag.RowsAffected() == 1, err
}
