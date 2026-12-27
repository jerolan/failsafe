// Package config reads the operator's settings from the environment.
package config

import (
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
)

// Config holds valid settings.
type Config struct {
	DatabaseURL  string
	Port         int
	URL          string // public address, without a trailing slash
	URLIsDefault bool
	// AllowPrivateWebhooks lets members send alerts to the network of the server.
	AllowPrivateWebhooks bool
}

// Load reads every setting and reports all problems at the same time, so that
// the operator can fix them in one pass.
func Load(getenv func(string) string) (Config, error) {
	var cfg Config
	var problems []error
	invalid := func(name, problem string) {
		problems = append(problems, fmt.Errorf("%s %s", name, problem))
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

	if value := getenv("ALLOW_PRIVATE_WEBHOOKS"); value != "" {
		allow, err := strconv.ParseBool(value)
		if err != nil {
			invalid("ALLOW_PRIVATE_WEBHOOKS", fmt.Sprintf("is %q. Use true or false", value))
		}
		cfg.AllowPrivateWebhooks = allow
	}

	if len(problems) > 0 {
		return Config{}, fmt.Errorf("invalid settings:\n%w", errors.Join(problems...))
	}
	return cfg, nil
}
