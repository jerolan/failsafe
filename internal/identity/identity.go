// Package identity owns users, organizations, sessions, and access.
package identity

import (
	"context"
	"crypto/cipher"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"net/http"
	"net/netip"
	"slices"
	"net/mail"
	"strings"
	"time"
	"unicode/utf8"

	wa "github.com/go-webauthn/webauthn/webauthn"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/config"
	"github.com/jerolan/failsafe/internal/email"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/schedule"
)

const (
	sessionCookie   = "failsafe_session"
	sessionLifetime = 30 * 24 * time.Hour
	// Sentry has the same limit. It is short because other people can block a user.
	maxLogins   = 10
	loginWindow = time.Minute
	minPassword = 8
	maxPassword = 256
)

// Service manages users and their sessions.
type Service struct {
	OpenID OpenID
	Social []config.SocialProvider
	AllowPrivateProviders bool
	TrustedProxy netip.Prefix
	System   SystemInfo
	Mailer *email.Server
	publicURL string
	rp       *wa.WebAuthn
	cipher   cipher.AEAD
	db       *pgxpool.Pool
	creation bool
	secure   bool // cookies need HTTPS
}

// New returns the identity service. The public URL decides the cookie security.
func New(db *pgxpool.Pool, publicURL, mfaKey string, creation bool) *Service {
	return &Service{publicURL: publicURL, rp: relyingParty(publicURL), cipher: mfaCipher(mfaKey), db: db, creation: creation, secure: strings.HasPrefix(publicURL, "https://")}
}

// Member is the person who makes a request, in their organization.
type Member struct {
	identity int64
	Provider string `json:"provider,omitempty"`
	Account string `json:"account,omitempty"`
	Onboarding bool `json:"onboarding,omitempty"`
	Scoped bool `json:"scoped,omitempty"`
	Social []socialMethod `json:"social,omitempty"`
	OpenID string `json:"openID,omitempty"`
	Connected bool `json:"connected,omitempty"`
	Passwordless bool `json:"passwordless,omitempty"`
	Confirmed bool `json:"confirmed"`
	Mail bool `json:"mail"`
	Operator bool `json:"operator"`
	OpenMembership bool `json:"openMembership"`
	LegacyDebugIDs bool `json:"legacyDebugIDs,omitempty"`
	ID           int64        `json:"-"`
	Scopes       []string     `json:"scopes"`
	Assignable   []string     `json:"assignable"`
	Options      preferences  `json:"options"`
	UserID       int64        `json:"-"`
	Email        string       `json:"email"`
	Name         string       `json:"name"`
	Role         string       `json:"role"`
	Organization Organization `json:"organization"`
}

// Organization is the top-level owner of projects.
type Organization struct {
	ID   int64  `json:"-"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

type contextKey struct{}

// From returns the member of an authenticated request.
func From(ctx context.Context) *Member {
	member, _ := ctx.Value(contextKey{}).(*Member)
	return member
}

// SetupCode returns the code for the first-run setup, or an empty string after
// the setup is complete.
func (s *Service) SetupCode(ctx context.Context) (string, error) {
	var code string
	err := s.db.QueryRow(ctx, "select code from setup").Scan(&code)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return code, err
}

// Register adds the routes that work without a session.
func (s *Service) Register(mux httpapi.Registrar) {
	s.registerOperator(mux)
	mux.Handle("GET /internal/providers", s.Require(Scoped(WriteOrganization, s.listProviders)))
	mux.Handle("POST /internal/providers", s.Require(Scoped(WriteOrganization, s.manageProvider)))
	mux.Handle("PUT /internal/providers/{provider}", s.Require(Scoped(WriteOrganization, s.manageProvider)))
	mux.Handle("DELETE /internal/providers/{provider}", s.Require(Scoped(WriteOrganization, s.manageProvider)))
	mux.Handle("GET /internal/oidc/providers/{slug}", httpapi.Handler(s.listProviders))
	mux.Handle("GET /internal/oidc/callback/{provider}", httpapi.Handler(s.finishOIDC))
	mux.Handle("POST /internal/oidc/start", http.NewCrossOriginProtection().Handler(httpapi.Handler(s.startOIDC)))
	mux.Handle("GET /internal/oidc/callback", httpapi.Handler(s.finishOIDC))
	mux.Handle("DELETE /internal/oidc", s.account(s.disconnectOIDC))
	mux.Handle("DELETE /internal/organization", s.Require(Scoped(AdminOrganization, s.deleteOrganization)))
	mux.Handle("POST /internal/recover", http.NewCrossOriginProtection().Handler(httpapi.Handler(s.recoverPassword)))
	mux.Handle("POST /internal/register", http.NewCrossOriginProtection().Handler(httpapi.Handler(s.registerUser)))
	mux.Handle("POST /internal/confirm-email", httpapi.Handler(s.confirmEmail))
	mux.Handle("POST /internal/resend-confirmation", s.account(s.resendConfirmation))
	mux.Handle("POST /internal/invitation", httpapi.Handler(s.acceptInvitation))
	mux.Handle("POST /internal/keys/start", s.account(s.manageMFA))
	mux.Handle("POST /internal/keys", s.account(s.manageMFA))
	mux.Handle("PUT /internal/keys/{key}", s.account(s.manageMFA))
	mux.Handle("DELETE /internal/keys/{key}", s.account(s.manageMFA))
	mux.Handle("POST /internal/login/key", httpapi.Handler(s.finishLogin))
	mux.Handle("POST /internal/passkey/start", httpapi.Handler(s.beginPasskey))
	mux.Handle("POST /internal/passkey", httpapi.Handler(s.finishPasskey))
	mux.Handle("POST /internal/mfa/setup", s.account(s.manageMFA))
	mux.Handle("PUT /internal/reset-password", httpapi.Handler(s.changePassword))
	mux.Handle("GET /internal/sessions", s.account(s.sessions))
	mux.Handle("DELETE /internal/sessions/{id}", s.account(s.sessions))
	mux.Handle("POST /internal/organizations", s.Require(httpapi.Handler(s.saveOrganization)))
	mux.Handle("PUT /internal/organization", s.Require(Scoped(WriteOrganization, s.saveOrganization)))
	mux.Handle("GET /internal/session", httpapi.Handler(s.getSession))
	mux.Handle("POST /internal/setup", httpapi.Handler(s.postSetup))
	mux.Handle("POST /internal/login", httpapi.Handler(s.postLogin))
	mux.Handle("POST /internal/logout", httpapi.Handler(s.postLogout))
}

// Require rejects requests without a valid session.
func (s *Service) Require(next http.Handler) http.Handler {
	return httpapi.Handler(func(w http.ResponseWriter, r *http.Request) error {
		if mux, ok := next.(*http.ServeMux); ok {
			// Require wraps the private mux before it sets Request.Pattern.
			_, r.Pattern = mux.Handler(r)
		}
		member, err := s.member(r)
		if err != nil {
			return err
		}
		if member == nil {
			return httpapi.Fail(http.StatusUnauthorized, "Log in to continue")
		}
		if member.Organization.ID == 0 && r.URL.Path != "/internal/organizations" {
			return httpapi.ErrNotFound
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), contextKey{}, member)))
		return nil
	})
}

func (s *Service) member(r *http.Request) (*Member, error) {
	cookie, err := r.Cookie(sessionCookie)
	if err != nil {
		return nil, nil
	}
	slug := r.Header.Get("X-Organization")
	if !httpapi.IsText(slug) {
		return nil, httpapi.ErrNotFound
	}
	if strings.HasPrefix(cookie.Value, "org.") {
		return s.organizationSession(r, cookie.Value, slug)
	}
	var m Member
	m.Mail = s.Mailer != nil
	err = s.db.QueryRow(r.Context(), `
		select u.email_confirmed, u.is_operator, u.timezone, u.clock_24, u.theme, u.stack_order, coalesce(o.open_membership,false), coalesce(o.membership,0), u.id, u.email, u.name, coalesce(o.role,''), coalesce(o.id,0), coalesce(o.name,''), coalesce(o.slug,'')
		from sessions s join users u on u.id = s.user_id
		left join lateral (
			select o.id, o.name, o.slug, o.open_membership, m.role, m.id as membership from members m join organizations o on o.id = m.organization_id
			where (o.delete_after is null or ($3 and o.slug=$2)) and m.user_id = u.id and ($2 = '' or o.slug = $2 or o.id = (select organization_id from organization_aliases where slug = $2))
			order by m.created_at, o.id limit 1
		) o on true
		where not u.suspended and s.token_hash = $1 and s.expires_at > now()`, hashToken(cookie.Value), slug, r.Method == "DELETE" && r.URL.Path == "/internal/organization").
		Scan(&m.Confirmed, &m.Operator, &m.Options.Timezone, &m.Options.Clock24Hours, &m.Options.PreferredTheme, &m.Options.StackOrder, &m.OpenMembership, &m.ID, &m.UserID, &m.Email, &m.Name, &m.Role, &m.Organization.ID, &m.Organization.Name, &m.Organization.Slug)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err == nil && slug != "" && m.Organization.ID == 0 {
		return nil, httpapi.ErrNotFound
	}
	m.Scopes = roleScopes[m.Role]
	m.Assignable = assignable(m.Role)
	return &m, err
}

func (s *Service) getSession(w http.ResponseWriter, r *http.Request) error {
	member, err := s.member(r)
	if err != nil {
		return err
	}
	code, err := s.SetupCode(r.Context())
	if err != nil {
		return err
	}
	if member != nil && member.Scoped {
		return httpapi.Write(w, 200, map[string]any{"member": member, "organizations": []Organization{member.Organization}, "owned": []Organization{}, "mail": s.Mailer != nil, "destination": member.Organization.Slug})
	}
	if member != nil && slices.Contains(managingRoles, member.Role) {
		err := s.db.QueryRow(r.Context(), `select exists(select from source_names where organization_id=$1 and debug_id is not null)`, member.Organization.ID).Scan(&member.LegacyDebugIDs)
		if err != nil {
			return err
		}
	}
	result := map[string]any{"member": member, "setup_required": code != "", "keyOrigin": s.keyOrigin(), "registration": s.System.Signup && code == "", "mail": s.Mailer != nil}
	if code == "" && len(s.Social) > 0 {
		var linked []string
		if member != nil {
			if err := s.db.QueryRow(r.Context(), `select array(select issuer from login_identities where user_id=$1)`, member.UserID).Scan(&linked); err != nil {
				return err
			}
		}
		var methods []socialMethod
		for _, provider := range s.Social {
			methods = append(methods, socialMethod{provider.Name, slices.Contains(linked, socialKey(provider.Name, provider.URL))})
		}
		result["social"] = methods
		if member != nil {
			member.Social = methods
		}
	}
	if code == "" && s.OpenID.Issuer != "" {
		result["openID"] = true
	}
	if member != nil {
		member.OpenID = s.OpenID.Issuer
		err := s.db.QueryRow(r.Context(), `select password_hash='',exists(select from login_identities where user_id=$1 and issuer=$2) from users where id=$1`, member.UserID, s.OpenID.Issuer).Scan(&member.Passwordless, &member.Connected)
		if err != nil {
			return err
		}
		all, err := s.organizations(r, member.UserID)
		if err != nil {
			return err
		}
		owned, err := ownership(r.Context(), s.db, member.UserID)
		if err != nil {
			return err
		}
		result["owned"] = owned
		result["organizations"], result["canCreate"] = all, s.creation || member.Operator
		if r.Header.Get("X-Organization") == "" {
			slug, err := s.destination(r, member.UserID)
			if err != nil {
				return err
			}
			result["destination"] = slug
		}
	}
	return httpapi.Write(w, http.StatusOK, result)
}

func (s *Service) postSetup(w http.ResponseWriter, r *http.Request) error {
	var input struct{ Code, Organization, Name, Email, Password string }
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	organization := strings.TrimSpace(input.Organization)
	slug := organizationBase(organization)
	if organization == "" || utf8.RuneCountInString(organization) > 100 {
		return httpapi.Invalid("organization", "Enter an organization name of up to 100 characters")
	}
	email, err := validEmail(input.Email)
	if err != nil {
		return err
	}
	if problem := passwordProblem(input.Password, email, strings.TrimSpace(input.Name)); problem != "" {
		return httpapi.Invalid("password", problem)
	}

	// Reject a wrong code before the expensive password hash.
	code, err := s.SetupCode(r.Context())
	if err != nil {
		return err
	}
	if code == "" {
		return httpapi.Fail(http.StatusConflict, "Setup is already complete. Log in instead")
	}
	wrongCode := &httpapi.Error{Status: http.StatusForbidden, Field: "code", Detail: "The setup code is not correct. Copy it from the server log"}
	if strings.TrimSpace(input.Code) != code {
		return wrongCode
	}
	hash, err := hashPassword(r.Context(), input.Password)
	if err != nil {
		return err
	}

	var token string
	err = pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
		// The delete lets only one of several requests continue.
		tag, err := tx.Exec(r.Context(), "delete from setup where code = $1", code)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpapi.Fail(http.StatusConflict, "Setup is already complete. Log in instead")
		}
		var userID int64
		err = tx.QueryRow(r.Context(), `
			with o as (insert into organizations (name, slug) values ($1, $2) returning id),
			     u as (insert into users (email, name, password_hash) values ($3, $4, $5) returning id),
			     m as (insert into members (organization_id, user_id, role) select o.id, u.id, 'owner' from o, u)
			select id from u`, organization, slug, email, strings.TrimSpace(input.Name), hash).Scan(&userID)
		if err != nil {
			return err
		}
		token, err = createSession(r.Context(), tx, userID)
		return err
	})
	if err != nil {
		return err
	}
	s.setCookie(w, token, int(sessionLifetime.Seconds()))
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Service) postLogin(w http.ResponseWriter, r *http.Request) error {
	var input struct{ Email, Password string }
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	email := strings.ToLower(strings.TrimSpace(input.Email))
	if len(email) > 254 || utf8.RuneCountInString(input.Password) > maxPassword {
		return httpapi.Fail(http.StatusBadRequest, "The email or password is not correct")
	}

	// Count the attempt before the check, so that parallel requests to several
	// replicas cannot pass the limit.
	allowed, err := s.allow(r.Context(), "login:"+email, maxLogins, loginWindow)
	if err != nil {
		return err
	}
	if !allowed {
		return httpapi.Fail(http.StatusTooManyRequests, "Too many logins. Wait 1 minute and try again")
	}

	var userID int64
	var hash string
	err = s.db.QueryRow(r.Context(), "select id, password_hash from users where lower(email) = $1", email).Scan(&userID, &hash)
	unknown := errors.Is(err, pgx.ErrNoRows)
	if err != nil && !unknown {
		return err
	}
	// An unknown email takes the same time as a wrong password.
	correct, err := checkPassword(r.Context(), input.Password, hash)
	if err != nil {
		return err
	}
	if unknown || !correct {
		return httpapi.Fail(http.StatusBadRequest, "The email or password is not correct")
	}

	return s.beginLogin(w, r, userID, hash, email, nil)
}

func (s *Service) postLogout(w http.ResponseWriter, r *http.Request) error {
	if cookie, err := r.Cookie(sessionCookie); err == nil {
		if _, err := s.db.Exec(r.Context(), "with p as (delete from pending_logins where token_hash=$1) delete from sessions where token_hash = $1", loginDigest(cookie.Value)); err != nil {
			return err
		}
	}
	s.setCookie(w, "", -1)
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// allow counts one attempt and reports whether it is within the limit. All
// replicas share the count.
func (s *Service) allow(ctx context.Context, key string, limit int, window time.Duration) (bool, error) {
	return allow(ctx, s.db, key, limit, window)
}

func allow(ctx context.Context, db queryer, key string, limit int, window time.Duration) (bool, error) {
	var count int
	err := db.QueryRow(ctx, `
		insert into rate_limits as l (key, count, resets_at) values ($1, 1, now() + $2)
		on conflict (key) do update set
			count = case when l.resets_at <= now() then 1 else l.count + 1 end,
			resets_at = case when l.resets_at <= now() then excluded.resets_at else l.resets_at end
		returning count`, key, window).Scan(&count)
	return count <= limit, err
}

// DeleteExpired removes old sessions and rate limits.
func (s *Service) DeleteExpired(ctx context.Context, db schedule.DB) error {
	_, err := db.Exec(ctx, "with flows as (delete from oidc_flows where expires_at<=now()), mail as (delete from identity_mail where expires_at<=now()), pk as (delete from passkey_logins where expires_at<=now()), p as (delete from pending_logins where expires_at<=now()), links as (delete from password_links where expires_at <= now()), s as (delete from sessions where expires_at <= now()) delete from rate_limits where resets_at <= now()")
	return err
}

type queryer interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func createSession(ctx context.Context, db queryer, userID int64) (string, error) {
	token := NewToken()
	var ok bool
	err := db.QueryRow(ctx, "insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + $3) returning true",
		hashToken(token), userID, sessionLifetime).Scan(&ok)
	return token, err
}

func (s *Service) setCookie(w http.ResponseWriter, value string, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name: sessionCookie, Value: value, Path: "/", MaxAge: maxAge,
		HttpOnly: true, Secure: s.secure, SameSite: http.SameSiteLaxMode,
	})
}

// NewToken returns 256 random bits as text.
func NewToken() string {
	random := make([]byte, 32)
	_, _ = rand.Read(random) // It never returns an error.
	return base64.RawURLEncoding.EncodeToString(random)
}

func hashToken(token string) []byte {
	hash := sha256.Sum256([]byte(token))
	return hash[:]
}

func validEmail(input string) (string, error) {
	email := strings.TrimSpace(input)
	address, err := mail.ParseAddress(email)
	if err != nil || address.Address != email || len(email) > 254 {
		return "", httpapi.Invalid("email", "Enter a valid email address")
	}
	return email, nil
}

// Preview binds a browser session to the organization in a shared link.
// An unrelated session has the same view as an anonymous visitor.
func (s *Service) Preview(next httpapi.Handler) httpapi.Handler {
	return func(w http.ResponseWriter, r *http.Request) error {
		r.Header.Set("X-Organization", r.PathValue("org"))
		member, err := s.member(r)
		if err != nil && !errors.Is(err, httpapi.ErrNotFound) {
			return err
		}
		if member != nil && member.Organization.Slug == r.PathValue("org") && member.allows(ReadOrganization, r) {
			r = r.WithContext(context.WithValue(r.Context(), contextKey{}, member))
		}
		return next(w, r)
	}
}
