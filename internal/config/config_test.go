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
	if cfg.Port != 8000 || cfg.URL != "http://localhost:8000" || !cfg.URLIsDefault {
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
		{"private webhooks is text", map[string]string{"DATABASE_URL": database, "ALLOW_PRIVATE_WEBHOOKS": "maybe"}, "ALLOW_PRIVATE_WEBHOOKS"},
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
