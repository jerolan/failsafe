package config

import (
	"strings"
	"testing"
)

func load(env map[string]string) (Config, error) {
	return Load(func(name string) string { return env[name] })
}

func TestLoadUsesDefaults(t *testing.T) {
	cfg, err := load(map[string]string{"DATABASE_URL": "postgres://u:p@db/failsafe"})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Port != 8000 || cfg.URL != "http://localhost:8000" || !cfg.URLIsDefault || cfg.RetentionDays != 90 || cfg.PerformanceDays != 30 || cfg.LogsDays != 30 {
		t.Fatalf("unexpected defaults: %+v", cfg)
	}
}

func TestLoadNamesEachInvalidSetting(t *testing.T) {
	const database = "postgres://u:p@db/failsafe"
	cases := []struct {
		name    string
		env     map[string]string
		setting string
	}{
		{"no database", map[string]string{}, "DATABASE_URL"},
		{"other database", map[string]string{"DATABASE_URL": "mysql://u:p@db/x"}, "DATABASE_URL"},
		{"port is text", map[string]string{"DATABASE_URL": database, "PORT": "web"}, "PORT"},
		{"port is too large", map[string]string{"DATABASE_URL": database, "PORT": "70000"}, "PORT"},
		{"URL has no scheme", map[string]string{"DATABASE_URL": database, "FAILSAFE_URL": "errors.example.com"}, "FAILSAFE_URL"},
		{"URL has a path", map[string]string{"DATABASE_URL": database, "FAILSAFE_URL": "https://example.com/errors"}, "FAILSAFE_URL"},
		{"log retention is zero", map[string]string{"DATABASE_URL": database, "LOGS_RETENTION_DAYS": "0"}, "LOGS_RETENTION_DAYS"},
		{"performance retention is zero", map[string]string{"DATABASE_URL": database, "PERFORMANCE_RETENTION_DAYS": "0"}, "PERFORMANCE_RETENTION_DAYS"},
		{"retention is text", map[string]string{"DATABASE_URL": database, "RETENTION_DAYS": "90d"}, "RETENTION_DAYS"},
		{"MFA key is short", map[string]string{"DATABASE_URL": database, "FAILSAFE_MFA_KEY": "c2VjcmV0"}, "FAILSAFE_MFA_KEY"},
		{"MFA key is not base64", map[string]string{"DATABASE_URL": database, "FAILSAFE_MFA_KEY": "secret!"}, "FAILSAFE_MFA_KEY"},
		{"retention is zero", map[string]string{"DATABASE_URL": database, "RETENTION_DAYS": "0"}, "RETENTION_DAYS"},
		{"retention is too long", map[string]string{"DATABASE_URL": database, "RETENTION_DAYS": "366"}, "RETENTION_DAYS"},
		{"private webhooks is text", map[string]string{"DATABASE_URL": database, "ALLOW_PRIVATE_WEBHOOKS": "maybe"}, "ALLOW_PRIVATE_WEBHOOKS"},
		{"no SMTP server", map[string]string{"DATABASE_URL": database, "SMTP_FROM": "a@example.com"}, "SMTP_HOST"},
		{"SMTP server with a port", map[string]string{"DATABASE_URL": database, "SMTP_HOST": "mail:25", "SMTP_FROM": "a@example.com"}, "SMTP_HOST"},
		{"SMTP server is a URL", map[string]string{"DATABASE_URL": database, "SMTP_HOST": "smtp://mail", "SMTP_FROM": "a@example.com"}, "SMTP_HOST"},
		{"SMTP port is text", map[string]string{"DATABASE_URL": database, "SMTP_HOST": "mail", "SMTP_FROM": "a@example.com", "SMTP_PORT": "x"}, "SMTP_PORT"},
		{"unknown encryption", map[string]string{"DATABASE_URL": database, "SMTP_HOST": "mail", "SMTP_FROM": "a@example.com", "SMTP_ENCRYPTION": "ssl"}, "SMTP_ENCRYPTION"},
		{"no sender", map[string]string{"DATABASE_URL": database, "SMTP_HOST": "mail"}, "SMTP_FROM"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, err := load(c.env)
			if err == nil || !strings.Contains(err.Error(), c.setting+" is ") {
				t.Fatalf("want an error that names %s, got %v", c.setting, err)
			}
		})
	}
}

func TestLoadEmail(t *testing.T) {
	env := map[string]string{"DATABASE_URL": "postgres://u:p@db/failsafe"}
	if cfg, err := load(env); err != nil || cfg.Email != nil {
		t.Fatalf("want no email, got %+v, %v", cfg.Email, err)
	}
	env["SMTP_HOST"], env["SMTP_FROM"] = "mail", "Failsafe <a@example.com>"
	for encryption, port := range map[string]int{"": 587, "starttls": 587, "tls": 465, "none": 25} {
		env["SMTP_ENCRYPTION"] = encryption
		cfg, err := load(env)
		if err != nil || cfg.Email.Port != port || cfg.Email.From.Address != "a@example.com" {
			t.Fatalf("%q: unexpected server %+v, %v", encryption, cfg.Email, err)
		}
	}
	env["SMTP_PASSWORD"] = "hunter2"
	if _, err := load(env); err == nil || !strings.Contains(err.Error(), "SMTP_USERNAME") || strings.Contains(err.Error(), "hunter2") {
		t.Fatalf("want an error about the login without the password, got %v", err)
	}
}

func TestLoadReportsAllProblemsWithoutThePassword(t *testing.T) {
	_, err := load(map[string]string{"DATABASE_URL": "postgres://u:hunter2%@db/x", "PORT": "0"})
	if err == nil {
		t.Fatal("want an error")
	}
	message := err.Error()
	if !strings.Contains(message, "DATABASE_URL") || !strings.Contains(message, "PORT") {
		t.Fatalf("want both settings, got %s", message)
	}
	if strings.Contains(message, "hunter2") {
		t.Fatalf("the message contains the password: %s", message)
	}
}
