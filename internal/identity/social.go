package identity

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"

	"github.com/coreos/go-oidc/v3/oidc"
	"github.com/go-jose/go-jose/v4"
	"github.com/google/uuid"
	"golang.org/x/oauth2"
)

type socialMethod struct {
	Name string `json:"name"`
	Connected bool `json:"connected"`
}

// Generic OpenID issuers are URLs. Keep their existing keys and give every
// built-in provider a separate namespace, even on the same host.
func socialKey(name, issuer string) string {
	return "social:" + name + ":" + issuer
}

func (p OpenID) key() string {
	if p.social == "" {
		return p.Issuer
	}
	return socialKey(p.social, p.Issuer)
}

func (s *Service) socialProvider(name string) *Service {
	for _, p := range s.Social {
		if strings.ToLower(p.Name) == name {
			local := *s
			local.OpenID = OpenID{Issuer: p.URL, ClientID: p.ClientID, Secret: p.Secret, Signup: s.OpenID.Signup, social: p.Name}
			return &local
		}
	}
	return nil
}

func (s *Service) oauthClient() (oauth2.Config, bool) {
	p := s.OpenID
	client := oauth2.Config{ClientID: p.ClientID, ClientSecret: p.Secret, RedirectURL: s.callback()}
	client.Endpoint.AuthStyle = oauth2.AuthStyleInParams
	switch p.social {
	case "GitHub", "Gitea":
		client.Endpoint.AuthURL = p.Issuer + "/login/oauth/authorize"
		client.Endpoint.TokenURL = p.Issuer + "/login/oauth/access_token"
		client.Scopes = []string{"read:user", "user:email"}
		if p.social == "Gitea" {
			client.Scopes = []string{"read:user"}
		}
	case "Nextcloud":
		client.Endpoint.AuthURL = p.Issuer + "/apps/oauth2/authorize"
		client.Endpoint.TokenURL = p.Issuer + "/apps/oauth2/api/v1/token"
	case "DigitalOcean":
		client.Endpoint.AuthURL = p.Issuer + "/v1/oauth/authorize"
		client.Endpoint.TokenURL = p.Issuer + "/v1/oauth/token"
		client.Scopes = []string{"read"}
	default:
		return client, false
	}
	return client, true
}

var invalidProfile = errors.New("invalid provider profile")

func providerJSON(ctx context.Context, endpoint string, token *oauth2.Token, value any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return invalidProfile
	}
	req.Header.Set("Accept", "application/json")
	if token != nil {
		req.Header.Set("Authorization", "Bearer "+token.AccessToken)
		if strings.Contains(endpoint, "/ocs/v2.php/") {
			req.Header.Set("OCS-APIRequest", "true")
		}
	}
	res, err := providerClient.Do(req)
	if err != nil {
		return invalidProfile
	}
	defer res.Body.Close()
	body, err := io.ReadAll(res.Body)
	if err != nil || res.StatusCode != http.StatusOK || json.Unmarshal(body, value) != nil {
		return invalidProfile
	}
	return nil
}

func (s *Service) oauthProof(ctx context.Context, token *oauth2.Token) (*identityProof, error) {
	var proof identityProof
	switch s.OpenID.social {
	case "GitHub", "Gitea":
		endpoint := s.OpenID.Issuer + "/api/v1/user"
		if s.OpenID.social == "GitHub" {
			endpoint = "https://api.github.com/user"
		}
		var user struct {
			ID int64
			Name, Email string
			FullName string `json:"full_name"`
		}
		if providerJSON(ctx, endpoint, token, &user) != nil || user.ID <= 0 {
			return nil, invalidProfile
		}
		proof.Subject = strconv.FormatInt(user.ID, 10)
		proof.Name, proof.Email = user.FullName, user.Email
		if s.OpenID.social == "GitHub" {
			proof.Name, proof.Email = user.Name, ""
			var addresses []struct {
				Email string
				Primary, Verified bool
			}
			if providerJSON(ctx, endpoint+"/emails", token, &addresses) != nil {
				return nil, invalidProfile
			}
			for _, address := range addresses {
				if address.Primary {
					proof.Email, proof.Verified = address.Email, address.Verified
					break
				}
			}
		}
	case "Nextcloud":
		var user struct {
			OCS struct {
				Meta struct{ Status string }
				Data struct {
					ID, Email string
					Name string `json:"display-name"`
				}
			}
		}
		uid, _ := token.Extra("user_id").(string)
		if providerJSON(ctx, s.OpenID.Issuer+"/ocs/v2.php/cloud/user?format=json", token, &user) != nil || user.OCS.Meta.Status != "ok" || user.OCS.Data.ID != uid {
			return nil, invalidProfile
		}
		proof.Subject, proof.Email, proof.Name = uid, user.OCS.Data.Email, user.OCS.Data.Name
	case "DigitalOcean":
		var data struct {
			Account struct {
				UUID, Email string
				Verified bool `json:"email_verified"`
			}
		}
		if providerJSON(ctx, "https://api.digitalocean.com/v2/account", token, &data) != nil {
			return nil, invalidProfile
		}
		proof.Subject, proof.Email, proof.Verified = data.Account.UUID, data.Account.Email, data.Account.Verified
	}
	if proof.Subject == "" || len(proof.Subject) > 255 {
		return nil, invalidProfile
	}
	proof.Name, proof.Email = displayClaims(proof.Name, proof.Email)
	return &proof, nil
}

// The unsigned tid selects only a candidate issuer, never a network address.
// Check both metadata and signing key scope before verifying the entire token.
func microsoftVerifier(ctx context.Context, p *oidc.Provider, raw, clientID, configured string) (*oidc.IDTokenVerifier, string, error) {
	const root = "https://login.microsoftonline.com/"
	const template = root + "{tenantid}/v2.0"
	const personal = "9188040d-6c67-4c5b-b112-36a304b66dad"
	var metadata struct {
		Issuer string
		Keys string `json:"jwks_uri"`
	}
	var claims struct{ TID string }
	jwt, err := jose.ParseSignedCompact(raw, []jose.SignatureAlgorithm{jose.RS256})
	if err != nil || json.Unmarshal(jwt.UnsafePayloadWithoutVerification(), &claims) != nil || p.Claims(&metadata) != nil {
		return nil, "", invalidProfile
	}
	id, err := uuid.Parse(claims.TID)
	issuer := root + claims.TID + "/v2.0"
	if err != nil || id.String() != claims.TID || (metadata.Issuer != template && metadata.Issuer != issuer) {
		return nil, "", invalidProfile
	}
	switch configured {
	case root + "common/v2.0":
	case root + "organizations/v2.0":
		if claims.TID == personal {
			return nil, "", invalidProfile
		}
	case root + "consumers/v2.0":
		if claims.TID != personal {
			return nil, "", invalidProfile
		}
	default:
		if issuer != configured {
			return nil, "", invalidProfile
		}
	}
	var set struct{ Keys []json.RawMessage }
	if providerJSON(ctx, metadata.Keys, nil, &set) != nil {
		return nil, "", invalidProfile
	}
	keys := &oidc.StaticKeySet{}
	for _, item := range set.Keys {
		var scope struct{ Issuer string }
		var key jose.JSONWebKey
		if json.Unmarshal(item, &scope) != nil || json.Unmarshal(item, &key) != nil || !key.IsPublic() || key.KeyID != jwt.Signatures[0].Header.KeyID || key.Use != "sig" {
			continue
		}
		if scope.Issuer == issuer || scope.Issuer == template || (scope.Issuer == "" && metadata.Issuer == issuer) {
			keys.PublicKeys = append(keys.PublicKeys, key.Key)
		}
	}
	return oidc.NewVerifier(issuer, keys, &oidc.Config{ClientID: clientID}), issuer, nil
}
