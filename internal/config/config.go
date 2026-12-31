// Package config reads the operator's settings from the environment.
package config

import (
	"encoding/base64"
	"errors"
	"fmt"
	"net/mail"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/jerolan/failsafe/internal/email"
)

type SocialProvider struct {
	Name, URL, ClientID, Secret string
}

var tenantID = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)

// Config holds valid settings.
type Config struct {
	DatabaseURL  string
	MFAKey       string
	Port         int
	URL          string // public address, without a trailing slash
	URLIsDefault bool
	// RetentionDays is how long events stay.
	RetentionDays int
	PerformanceDays int
	LogsDays        int
	// AllowPrivateWebhooks lets members send alerts to the network of the server.
	AllowPrivateWebhooks       bool
	AllowPrivateProviders bool
	AllowPrivateMonitors bool
	EnableOrganizationCreation bool
	EnableRegistration bool
	Issuer, ClientID, ClientSecret string
	SocialRegistration bool
	Social []SocialProvider
	TrustedProxy netip.Prefix
	// Email is nil if the operator does not configure an SMTP server.
	Email *email.Server
}

// maxRetentionDays limits the partitions. PostgreSQL locks each one for each
// write, and its default lock table has space for a limited number.
const maxRetentionDays = 365

// Load reads every setting and reports all problems at the same time, so that
// the operator can fix them in one pass.
func Load(getenv func(string) string) (Config, error) {
	var cfg Config
	var problems []error
	invalid := func(name, problem string) {
		problems = append(problems, fmt.Errorf("%s %s", name, problem))
	}

	cfg.MFAKey = getenv("FAILSAFE_MFA_KEY")
	if key, err := base64.StdEncoding.DecodeString(cfg.MFAKey); cfg.MFAKey != "" && (err != nil || len(key) != 32) {
		// Do not include the value: it is a secret.
		invalid("FAILSAFE_MFA_KEY", "is not 32 bytes in base64. Make one with: openssl rand -base64 32")
	}
	cfg.DatabaseURL = getenv("DATABASE_URL")
	if cfg.DatabaseURL == "" {
		invalid("DATABASE_URL", "is not set. Set it to your PostgreSQL address, for example postgres://user:password@host:5432/failsafe")
	} else if u, err := url.Parse(cfg.DatabaseURL); err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || u.Host == "" {
		// Do not include the value or the parse error: they contain the password.
		invalid("DATABASE_URL", "is not a PostgreSQL address. Use the form postgres://user:password@host:5432/failsafe, and percent-encode special characters in the password")
	}

	cfg.Port = 8000
	if value := getenv("PORT"); value != "" {
		port, err := strconv.Atoi(value)
		if err != nil || port < 1 || port > 65535 {
			invalid("PORT", fmt.Sprintf("is %q. Use a number from 1 to 65535", value))
		}
		cfg.Port = port
	}

	cfg.URL = strings.TrimRight(getenv("FAILSAFE_URL"), "/")
	if cfg.URL == "" {
		cfg.URL = fmt.Sprintf("http://localhost:%d", cfg.Port)
		cfg.URLIsDefault = true
	} else if u, err := url.Parse(cfg.URL); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.Path != "" || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		invalid("FAILSAFE_URL", fmt.Sprintf("is %q. Use only a scheme and a host, for example https://errors.example.com", cfg.URL))
	}

	if value := getenv("SOCIAL_AUTH_BLOCK_PRIVATE_IPS"); value != "" {
		block, err := strconv.ParseBool(value)
		if err != nil {
			invalid("SOCIAL_AUTH_BLOCK_PRIVATE_IPS", "Use true or false")
		}
		cfg.AllowPrivateProviders = !block
	}

	if value := getenv("ALLOW_PRIVATE_MONITORS"); value != "" {
		allow, err := strconv.ParseBool(value)
		if err != nil {
			invalid("ALLOW_PRIVATE_MONITORS", "Use true or false")
		}
		cfg.AllowPrivateMonitors = allow
	}

	if value := getenv("ALLOW_PRIVATE_WEBHOOKS"); value != "" {
		allow, err := strconv.ParseBool(value)
		if err != nil {
			invalid("ALLOW_PRIVATE_WEBHOOKS", fmt.Sprintf("is %q. Use true or false", value))
		}
		cfg.AllowPrivateWebhooks = allow
	}

	if value := getenv("ENABLE_ORGANIZATION_CREATION"); value != "" {
		allow, err := strconv.ParseBool(value)
		if err != nil {
			invalid("ENABLE_ORGANIZATION_CREATION", fmt.Sprintf("is %q. Use true or false", value))
		}
		cfg.EnableOrganizationCreation = allow
	}

	if value := getenv("ENABLE_USER_REGISTRATION"); value != "" {
		allow, err := strconv.ParseBool(value)
		if err != nil {
			invalid("ENABLE_USER_REGISTRATION", "Use true or false")
		}
		cfg.EnableRegistration = allow
	}
	cfg.SocialRegistration = cfg.EnableRegistration
	if value := getenv("ENABLE_SOCIAL_APPS_USER_REGISTRATION"); value != "" {
		allow, err := strconv.ParseBool(value)
		if err != nil {
			invalid("ENABLE_SOCIAL_APPS_USER_REGISTRATION", "Use true or false")
		}
		cfg.SocialRegistration = allow
	}
	cfg.Issuer, cfg.ClientID, cfg.ClientSecret = getenv("OIDC_ISSUER"), getenv("OIDC_CLIENT_ID"), getenv("OIDC_CLIENT_SECRET")
	if cfg.Issuer != "" || cfg.ClientID != "" || cfg.ClientSecret != "" {
		u, err := url.Parse(cfg.Issuer)
		if err != nil || u.Hostname() == "" || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || strings.ContainsAny(cfg.Issuer, "?#") || len(cfg.Issuer) > 1024 {
			invalid("OIDC_ISSUER", "Use the exact issuer URL without credentials, query or fragment")
		}
		if cfg.ClientID == "" || cfg.ClientSecret == "" || cfg.URLIsDefault {
			invalid("OpenID Connect", "Set FAILSAFE_URL, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET")
		}
	}
	for _, name := range []string{"GitHub", "GitLab", "Google", "Microsoft", "Gitea", "Nextcloud", "Okta", "DigitalOcean"} {
		prefix := strings.ToUpper(name) + "_"
		p := SocialProvider{Name: name, ClientID: getenv(prefix + "CLIENT_ID"), Secret: getenv(prefix + "CLIENT_SECRET")}
		switch name {
		case "GitLab", "Gitea", "Nextcloud", "Okta":
			p.URL = getenv(prefix + "URL")
		case "Microsoft":
			p.URL = strings.ToLower(getenv("MICROSOFT_TENANT"))
		}
		if p.ClientID == "" && p.Secret == "" && p.URL == "" {
			continue
		}
		if strings.TrimSpace(p.ClientID) == "" || strings.TrimSpace(p.Secret) == "" || cfg.URLIsDefault {
			invalid(name, "Set FAILSAFE_URL, "+prefix+"CLIENT_ID and "+prefix+"CLIENT_SECRET")
		}
		switch name {
		case "GitHub":
			p.URL = "https://github.com"
		case "DigitalOcean":
			p.URL = "https://cloud.digitalocean.com"
		case "Google":
			p.URL = "https://accounts.google.com"
		case "Microsoft":
			if p.URL != "common" && p.URL != "organizations" && p.URL != "consumers" && !tenantID.MatchString(p.URL) {
				invalid("MICROSOFT_TENANT", "Use a tenant GUID, common, organizations or consumers")
			}
			p.URL = "https://login.microsoftonline.com/" + p.URL + "/v2.0"
		default:
			p.URL = strings.TrimRight(p.URL, "/")
			u, err := url.Parse(p.URL)
			if err != nil || u.Hostname() == "" || u.User != nil || strings.ContainsAny(p.URL, "?#") || len(p.URL) > 1024 ||
				(u.Scheme != "https" && !(u.Scheme == "http" && strings.HasPrefix(cfg.URL, "http://"))) {
				invalid(prefix+"URL", "Set the server URL without credentials, query or fragment; use HTTPS with HTTPS Failsafe")
			}
		}
		cfg.Social = append(cfg.Social, p)
	}
	if value := getenv("TRUSTED_PROXY_CIDR"); value != "" {
		prefix, err := netip.ParsePrefix(value)
		if err != nil || prefix.Bits() == 0 {
			invalid("TRUSTED_PROXY_CIDR", "Use the network of the direct reverse proxy")
		}
		cfg.TrustedProxy = prefix
	}
	cfg.RetentionDays = 90
	if value := getenv("RETENTION_DAYS"); value != "" {
		days, err := strconv.Atoi(value)
		if err != nil || days < 1 || days > maxRetentionDays {
			invalid("RETENTION_DAYS", fmt.Sprintf("is %q. Use a number of days from 1 to %d", value, maxRetentionDays))
		}
		cfg.RetentionDays = days
	}

	cfg.PerformanceDays = 30
	if value := getenv("PERFORMANCE_RETENTION_DAYS"); value != "" {
		days, err := strconv.Atoi(value)
		if err != nil || days < 1 || days > maxRetentionDays {
			invalid("PERFORMANCE_RETENTION_DAYS", fmt.Sprintf("is %q. Use a number of days from 1 to %d", value, maxRetentionDays))
		}
		cfg.PerformanceDays = days
	}
	cfg.PerformanceDays = min(cfg.PerformanceDays, cfg.RetentionDays)

	cfg.LogsDays = 30
	if value := getenv("LOGS_RETENTION_DAYS"); value != "" {
		days, err := strconv.Atoi(value)
		if err != nil || days < 1 || days > maxRetentionDays {
			invalid("LOGS_RETENTION_DAYS", fmt.Sprintf("is %q. Use a number of days from 1 to %d", value, maxRetentionDays))
		}
		cfg.LogsDays = days
	}
	cfg.LogsDays = min(cfg.LogsDays, cfg.RetentionDays)

	cfg.Email = loadEmail(getenv, invalid)

	if len(problems) > 0 {
		return Config{}, fmt.Errorf("invalid settings:\n%w", errors.Join(problems...))
	}
	return cfg, nil
}

func loadEmail(getenv func(string) string, invalid func(name, problem string)) *email.Server {
	host := getenv("SMTP_HOST")
	if host == "" {
		for _, name := range []string{"SMTP_PORT", "SMTP_ENCRYPTION", "SMTP_USERNAME", "SMTP_PASSWORD", "SMTP_FROM"} {
			if getenv(name) != "" {
				invalid("SMTP_HOST", "is not set, but "+name+" is. Set it to the name of your SMTP server, or remove the other SMTP settings")
				break
			}
		}
		return nil
	}
	server := &email.Server{Host: host, Username: getenv("SMTP_USERNAME"), Password: getenv("SMTP_PASSWORD")}
	if u, err := url.Parse("//" + host); err != nil || u.Hostname() != host {
		invalid("SMTP_HOST", fmt.Sprintf("is %q. Use only the name of the server, for example smtp.example.com. The port goes in SMTP_PORT", host))
	}

	switch server.Encryption = email.Encryption(getenv("SMTP_ENCRYPTION")); server.Encryption {
	case "", email.StartTLS:
		server.Encryption, server.Port = email.StartTLS, 587
	case email.TLS:
		server.Port = 465
	case email.None:
		server.Port = 25
	default:
		invalid("SMTP_ENCRYPTION", fmt.Sprintf("is %q. Use starttls, tls, or none", server.Encryption))
	}
	if value := getenv("SMTP_PORT"); value != "" {
		port, err := strconv.Atoi(value)
		if err != nil || port < 1 || port > 65535 {
			invalid("SMTP_PORT", fmt.Sprintf("is %q. Use a number from 1 to 65535", value))
		}
		server.Port = port
	}
	if (server.Username == "") != (server.Password == "") {
		invalid("SMTP_USERNAME", "and SMTP_PASSWORD belong together. Set both, or none if the server does not need a login")
	}

	from, err := mail.ParseAddress(getenv("SMTP_FROM"))
	if err == nil {
		if _, ok := email.ValidAddress(from.Address); !ok {
			err = errors.New("not usable")
		}
	}
	if err != nil {
		invalid("SMTP_FROM", fmt.Sprintf("is %q. Set it to the sender of the emails, for example Failsafe <alerts@example.com>", getenv("SMTP_FROM")))
		return nil
	}
	server.From = *from
	return server
}
