package identity

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/outbound"
)

type OpenID struct {
	Issuer, ClientID, Secret string
	Signup bool
	id, org int64
	slug string
	social string
}

const flowCookie = "failsafe_oidc"

// Bound discovery, token and JWKS bodies after decompression. Do not follow
// redirects with client credentials or include upstream errors in logs.
type providerTransport struct{ base http.RoundTripper }

func (t providerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	res, err := t.base.RoundTrip(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	const limit = 1 << 20
	body, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || len(body) > limit {
		return nil, errors.New("invalid provider response")
	}
	res.Body = io.NopCloser(bytes.NewReader(body))
	return res, nil
}

var providerClient = &http.Client{Transport: providerTransport{http.DefaultTransport}, Timeout: 5 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func organizationClient(allowPrivate bool) *http.Client {
	client := outbound.Client(allowPrivate)
	client.Timeout = 5 * time.Second
	client.Transport = providerTransport{client.Transport}
	return client
}

var publicProvider = organizationClient(false)
var privateProvider = organizationClient(true)

func (s *Service) providerContext(ctx context.Context) context.Context {
	client := providerClient
	if s.OpenID.id != 0 {
		client = publicProvider
		if s.AllowPrivateProviders {
			client = privateProvider
		}
	}
	return oidc.ClientContext(ctx, client)
}

func (s *Service) callback() string {
	path := s.publicURL + "/internal/oidc/callback"
	if s.OpenID.id != 0 {
		path += "/" + strconv.FormatInt(s.OpenID.id, 10)
	}
	if s.OpenID.social != "" {
		path += "/" + strings.ToLower(s.OpenID.social)
	}
	return path
}

func (s *Service) discover(ctx context.Context) (*oidc.Provider, oauth2.Config, error) {
	if client, ok := s.oauthClient(); ok {
		return nil, client, nil
	}
	if s.OpenID.social == "Microsoft" {
		// Multi-tenant metadata contains a template; verify the expanded issuer and key in microsoftVerifier.
		ctx = oidc.InsecureIssuerURLContext(ctx, s.OpenID.Issuer)
	}
	p, err := oidc.NewProvider(ctx, s.OpenID.Issuer)
	if err != nil {
		return nil, oauth2.Config{}, err
	}
	endpoint := p.Endpoint()
	var metadata struct { Keys string `json:"jwks_uri"` }
	if err := p.Claims(&metadata); err != nil {
		return nil, oauth2.Config{}, err
	}
	for _, address := range []string{endpoint.AuthURL, endpoint.TokenURL, metadata.Keys} {
		u, err := url.Parse(address)
		if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" ||
			(u.Scheme != "https" && !(u.Scheme == "http" && strings.HasPrefix(s.OpenID.Issuer, "http://"))) {
			return nil, oauth2.Config{}, errors.New("invalid provider endpoint")
		}
	}
	scopes := []string{oidc.ScopeOpenID, "email"}
	if s.OpenID.id != 0 || s.OpenID.social != "" {
		scopes = append(scopes, "profile")
	}
	return p, oauth2.Config{ClientID: s.OpenID.ClientID, ClientSecret: s.OpenID.Secret,
		Endpoint: endpoint, RedirectURL: s.callback(),
		Scopes: scopes}, nil
}

func (s *Service) providerHash() []byte {
	if s.OpenID.id != 0 {
		return hashToken("organization\x00" + s.callback() + "\x00" + s.OpenID.Issuer + "\x00" + s.OpenID.ClientID)
	}
	return hashToken(s.OpenID.key() + "\x00" + s.OpenID.ClientID + "\x00" + s.publicURL)
}

func (s *Service) startOIDC(w http.ResponseWriter, r *http.Request) error {
	var input struct{ Connect bool; Provider int64; Social string }
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	if input.Social != "" {
		s = s.socialProvider(input.Social)
		if s == nil || input.Provider != 0 {
			return httpapi.ErrNotFound
		}
	}
	if input.Provider != 0 {
		var err error
		s, err = s.organizationProvider(r.Context(), input.Provider)
		if err != nil {
			return err
		}
	}
	ctx := s.providerContext(r.Context())
	if code, err := s.SetupCode(ctx); err != nil || code != "" || s.OpenID.Issuer == "" {
		return httpapi.ErrNotFound
	}
	if ok, err := s.allow(ctx, "oidc:"+s.clientIP(r), 60, time.Minute); err != nil || !ok {
		return httpapi.Fail(429, "Try again in a minute.")
	}
	var session []byte
	member, err := s.member(r)
	if err != nil {
		return err
	}
	if input.Connect != (member != nil) || r.Header.Get("Authorization") != "" {
		return httpapi.Fail(403, "Refresh the page and try again.")
	}
	if input.Connect {
		if s.OpenID.id != 0 && member.Organization.ID != s.OpenID.org {
			return httpapi.ErrNotFound
		}
		if !member.Confirmed {
			return httpapi.Fail(403, "Confirm your email before connecting a provider.")
		}
		cookie, _ := r.Cookie(sessionCookie)
		session = hashToken(cookie.Value)
		if err := recentLogin(ctx, s.db, member.UserID, session); err != nil {
			return err
		}
	}
	_, client, err := s.discover(ctx)
	if err != nil {
		name := s.OpenID.social
		if name == "" {
			name = "OpenID Connect"
		}
		return httpapi.Fail(503, name+" is unavailable. Try another login method.")
	}
	state, browser, nonce, verifier := NewToken(), NewToken(), NewToken(), oauth2.GenerateVerifier()
	_, err = s.db.Exec(ctx, `insert into oidc_flows(state_hash,browser_hash,session_hash,provider_hash,nonce,verifier)
		values($1,$2,$3,$4,$5,$6)`, hashToken(state), hashToken(browser), session, s.providerHash(), nonce, verifier)
	if err != nil {
		return err
	}
	http.SetCookie(w, &http.Cookie{Name: flowCookie, Value: browser, Path: "/internal/oidc/", MaxAge: 300,
		HttpOnly: true, Secure: s.secure, SameSite: http.SameSiteLaxMode})
	return httpapi.Write(w, 200, map[string]string{"url": client.AuthCodeURL(state, oidc.Nonce(nonce), oauth2.S256ChallengeOption(verifier))})
}

type identityProof struct {
	identity int64
	Name string `json:"name"`
	Email string `json:"email"`
	Verified bool `json:"email_verified"`
	Party string `json:"azp"`
	Subject string `json:"-"`
}

func (s *Service) verifyCode(ctx context.Context, code, verifier, nonce string) (*identityProof, error) {
	provider, client, err := s.discover(ctx)
	if err != nil {
		return nil, err
	}
	token, err := client.Exchange(ctx, code, oauth2.VerifierOption(verifier))
	if err != nil {
		return nil, err
	}
	if provider == nil {
		return s.oauthProof(ctx, token)
	}
	raw, _ := token.Extra("id_token").(string)
	check := provider.VerifierContext(ctx, &oidc.Config{ClientID: client.ClientID, SupportedSigningAlgs: []string{oidc.RS256, oidc.ES256, oidc.PS256}})
	issuer := s.OpenID.Issuer
	if s.OpenID.social == "Microsoft" {
		check, issuer, err = microsoftVerifier(ctx, provider, raw, client.ClientID, issuer)
		if err != nil {
			return nil, err
		}
	}
	id, err := check.Verify(ctx, raw)
	if err != nil || id.Issuer != issuer || id.Nonce != nonce || id.Subject == "" || len(id.Subject) > 255 || id.IssuedAt.Before(time.Now().Add(-5*time.Minute)) || id.IssuedAt.After(time.Now().Add(time.Minute)) {
		return nil, errors.New("invalid ID token")
	}
	proof := identityProof{Subject: id.Subject}
	if err := id.Claims(&proof); err != nil || (proof.Party != "" || len(id.Audience) > 1) && proof.Party != client.ClientID {
		return nil, errors.New("invalid claims")
	}
	if s.OpenID.social == "Microsoft" {
		proof.Subject = issuer + ":" + id.Subject
		proof.Verified = false
	}
	if s.OpenID.id != 0 || s.OpenID.social != "" {
		proof.Name, proof.Email = displayClaims(proof.Name, proof.Email)
	}
	return &proof, nil
}

func (s *Service) finishOIDC(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Referrer-Policy", "no-referrer")
	failed := func() error {
		http.Redirect(w, r, "/login?oidc=failed", http.StatusSeeOther)
		return nil
	}
	if social := s.socialProvider(r.PathValue("provider")); social != nil {
		s = social
	} else if raw := r.PathValue("provider"); raw != "" {
		id, err := strconv.ParseInt(raw, 10, 64)
		if err != nil {
			return failed()
		}
		s, err = s.organizationProvider(r.Context(), id)
		if err != nil {
			return failed()
		}
	}
	q := r.URL.Query()
	cookie, err := r.Cookie(flowCookie)
	if err != nil || s.OpenID.Issuer == "" || len(q["state"]) != 1 {
		return failed()
	}
	ctx, cancel := context.WithTimeout(s.providerContext(r.Context()), 12*time.Second)
	defer cancel()
	var session []byte
	var nonce, verifier string
	err = s.db.QueryRow(ctx, `delete from oidc_flows where state_hash=$1 and browser_hash=$2 and provider_hash=$3
		and expires_at>clock_timestamp() returning session_hash,nonce,verifier`, hashToken(q.Get("state")), hashToken(cookie.Value), s.providerHash()).Scan(&session, &nonce, &verifier)
	if err != nil || len(q["code"]) != 1 || q.Get("code") == "" || q.Has("error") || q.Has("iss") && q.Get("iss") != s.OpenID.Issuer {
		return failed()
	}
	proof, err := s.verifyCode(ctx, q.Get("code"), verifier, nonce)
	if err != nil {
		return failed()
	}
	if session != nil {
		destination := "/profile"
		if s.OpenID.id != 0 {
			destination = "/organizations/" + url.PathEscape(s.OpenID.slug) + "/organization"
		}
		path := destination + "?oidc=failed"
		if current, err := r.Cookie(sessionCookie); err == nil && bytes.Equal(session, hashToken(current.Value)) && s.connectOIDC(ctx, session, proof) == nil {
			path = destination + "?oidc=connected"
		}
		http.Redirect(w, r, path, http.StatusSeeOther)
		return nil
	}
	if member, err := s.member(r); err != nil || member != nil {
		return failed()
	}
	if err := s.beginLogin(w, r.WithContext(ctx), 0, "", "", proof); err != nil {
		return failed()
	}
	return nil
}
