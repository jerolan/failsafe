package identity

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"

	"github.com/jerolan/failsafe/internal/httpapi"
)

type OpenID struct {
	Issuer, ClientID, Secret string
	Signup bool
}

const flowCookie = "failsafe_oidc"

// Bound discovery, token and JWKS bodies after decompression. Do not follow
// redirects with client credentials or include upstream errors in logs.
type providerTransport struct{}

func (providerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	res, err := http.DefaultTransport.RoundTrip(req)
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

var providerClient = &http.Client{Transport: providerTransport{}, Timeout: 5 * time.Second,
	CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

func (s *Service) discover(ctx context.Context) (*oidc.Provider, oauth2.Config, error) {
	p, err := oidc.NewProvider(ctx, s.OpenID.Issuer)
	if err != nil {
		return nil, oauth2.Config{}, err
	}
	endpoint := p.Endpoint()
	for _, address := range []string{endpoint.AuthURL, endpoint.TokenURL} {
		u, err := url.Parse(address)
		if err != nil || u.Hostname() == "" || u.User != nil || u.Fragment != "" ||
			(u.Scheme != "https" && !(u.Scheme == "http" && strings.HasPrefix(s.OpenID.Issuer, "http://"))) {
			return nil, oauth2.Config{}, errors.New("invalid provider endpoint")
		}
	}
	return p, oauth2.Config{ClientID: s.OpenID.ClientID, ClientSecret: s.OpenID.Secret,
		Endpoint: endpoint, RedirectURL: s.publicURL + "/internal/oidc/callback",
		Scopes: []string{oidc.ScopeOpenID, "email"}}, nil
}

func (s *Service) providerHash() []byte {
	return hashToken(s.OpenID.Issuer + "\x00" + s.OpenID.ClientID + "\x00" + s.publicURL)
}

func (s *Service) startOIDC(w http.ResponseWriter, r *http.Request) error {
	var input struct{ Connect bool }
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	ctx := oidc.ClientContext(r.Context(), providerClient)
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
		return httpapi.Fail(503, "OpenID Connect is unavailable. Try another login method.")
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
	raw, _ := token.Extra("id_token").(string)
	check := provider.VerifierContext(ctx, &oidc.Config{ClientID: client.ClientID, SupportedSigningAlgs: []string{oidc.RS256, oidc.ES256, oidc.PS256}})
	id, err := check.Verify(ctx, raw)
	if err != nil || id.Issuer != s.OpenID.Issuer || id.Nonce != nonce || id.Subject == "" || len(id.Subject) > 255 || id.IssuedAt.Before(time.Now().Add(-5*time.Minute)) || id.IssuedAt.After(time.Now().Add(time.Minute)) {
		return nil, errors.New("invalid ID token")
	}
	proof := identityProof{Subject: id.Subject}
	if err := id.Claims(&proof); err != nil || (proof.Party != "" || len(id.Audience) > 1) && proof.Party != client.ClientID {
		return nil, errors.New("invalid claims")
	}
	return &proof, nil
}

func (s *Service) finishOIDC(w http.ResponseWriter, r *http.Request) error {
	w.Header().Set("Referrer-Policy", "no-referrer")
	failed := func() error {
		http.Redirect(w, r, "/login?oidc=failed", http.StatusSeeOther)
		return nil
	}
	q := r.URL.Query()
	cookie, err := r.Cookie(flowCookie)
	if err != nil || s.OpenID.Issuer == "" || len(q["state"]) != 1 {
		return failed()
	}
	ctx, cancel := context.WithTimeout(oidc.ClientContext(r.Context(), providerClient), 12*time.Second)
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
		path := "/profile?oidc=failed"
		if current, err := r.Cookie(sessionCookie); err == nil && bytes.Equal(session, hashToken(current.Value)) && s.connectOIDC(ctx, session, proof.Subject) == nil {
			path = "/profile?oidc=connected"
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
