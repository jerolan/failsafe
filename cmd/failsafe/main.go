// Command failsafe runs the Failsafe server.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/jerolan/failsafe/internal/alerts"
	"github.com/jerolan/failsafe/internal/archive"
	"github.com/jerolan/failsafe/internal/config"
	"github.com/jerolan/failsafe/internal/database"
	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/ingest"
	"github.com/jerolan/failsafe/internal/issues"
	"github.com/jerolan/failsafe/internal/projects"
	"github.com/jerolan/failsafe/internal/releases"
	"github.com/jerolan/failsafe/internal/schedule"
	"github.com/jerolan/failsafe/internal/server"
	"github.com/jerolan/failsafe/internal/sourcemaps"
	"github.com/jerolan/failsafe/internal/uptime"
)

var version = "dev"

func main() {
	command := "serve"
	if len(os.Args) > 1 {
		command = os.Args[1]
	}
	var err error
	switch command {
	case "serve":
		err = serve()
	case "healthcheck":
		err = healthcheck()
	case "password-link", "remove-mfa", "make-operator":
		err = accountCommand()
	case "version":
		fmt.Println(version)
	default:
		err = fmt.Errorf("unknown command %q. Use serve, make-operator, password-link, remove-mfa, healthcheck, or version", command)
	}
	if err != nil {
		fmt.Fprintln(os.Stderr, "failsafe:", err)
		os.Exit(1)
	}
}

func accountCommand() error {
	if len(os.Args) != 3 {
		return fmt.Errorf("usage: /failsafe %s <email>", os.Args[1])
	}
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	pool, err := database.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	accounts := identity.New(pool, cfg.URL, cfg.MFAKey, false)
	accounts.OpenID.Issuer = cfg.Issuer
	if os.Args[1] == "make-operator" {
		return accounts.MakeOperator(ctx, os.Args[2])
	}
	if os.Args[1] == "remove-mfa" {
		return accounts.RemoveMFA(ctx, os.Args[2])
	}
	path, err := accounts.PasswordLink(ctx, os.Args[2])
	if err != nil {
		return err
	}
	fmt.Println(cfg.URL + path)
	return nil
}

func serve() error {
	respectMemoryLimit()
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	cfg, err := config.Load(os.Getenv)
	if err != nil {
		return err
	}
	age, err := archive.Configure()
	if err != nil {
		return err
	}
	pool, err := database.Open(ctx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()
	health, err := database.Health(ctx, pool)
	if err != nil {
		return err
	}
	defer health.Close()
	store, err := events.Open(ctx, pool)
	if err != nil {
		return err
	}
	defer store.Close()

	identities := identity.New(pool, cfg.URL, cfg.MFAKey, cfg.EnableOrganizationCreation)
	identities.AllowPrivateProviders = cfg.AllowPrivateProviders
	identities.Social = cfg.Social
	identities.OpenID = identity.OpenID{Issuer: cfg.Issuer, ClientID: cfg.ClientID, Secret: cfg.ClientSecret, Signup: cfg.SocialRegistration}
	kind := "off"
	if age > 0 {
		kind = "filesystem"
		if os.Getenv("ARCHIVE_S3_BUCKET") != "" {
			kind = "s3"
		}
	}
	identities.System = identity.SystemInfo{OpenID: cfg.Issuer != "", SocialSignup: cfg.Issuer != "" && cfg.SocialRegistration, Signup: cfg.EnableRegistration, Version: version, Timezone: "UTC", Creation: cfg.EnableOrganizationCreation,
		Mail: cfg.Email != nil, Archive: kind, MFA: cfg.MFAKey != ""}
	identities.Mailer = cfg.Email
	identities.TrustedProxy = cfg.TrustedProxy
	setupCode, err := identities.SetupCode(ctx)
	if err != nil {
		return err
	}

	maps, err := sourcemaps.New(pool)
	if err != nil {
		return err
	}

	versions := releases.New(pool, cfg.URL)
	alerting := alerts.New(pool, cfg.URL, cfg.AllowPrivateWebhooks, cfg.Email)
	monitors := &uptime.Service{BaseURL: cfg.URL, DB: pool, Events: store, Private: cfg.AllowPrivateMonitors}

	receiver := ingest.New(pool, store, maps, cfg.LogsDays)
	receiver.Monitors = monitors
	defer receiver.Close()

	httpServer := &http.Server{
		Addr: fmt.Sprintf(":%d", cfg.Port),
		Handler: server.New(server.Options{
			Uptime: monitors,
			Health: health, Version: version, Identity: identities, Projects: projects.New(pool, cfg.URL),
			Issues: issues.New(pool, cfg.URL, cfg.Email != nil), Releases: versions,
			Ingest: receiver, SourceMaps: maps, Alerts: alerting,
		}),
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       60 * time.Second,
		WriteTimeout:      90 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
	listener, err := net.Listen("tcp", httpServer.Addr)
	if err != nil {
		return fmt.Errorf("cannot listen on PORT %d: %w", cfg.Port, err)
	}
	if cfg.URLIsDefault {
		slog.Warn("FAILSAFE_URL is not set. DSNs and links work only on this computer. Set it to the public address of this server.", "using", cfg.URL)
	}
	if cfg.Email == nil {
		slog.Info("SMTP_HOST is not set. Alerts can use webhooks, but not email.")
	}
	slog.Info("ready", "version", version, "port", cfg.Port, "url", cfg.URL)

	if setupCode != "" {
		slog.Info("create the first user at this address", "url", cfg.URL+"/setup#"+setupCode)
	}

	go schedule.Every(ctx, pool, "delete expired sessions", time.Hour, identities.DeleteExpired)
	go schedule.Every(ctx, pool, "delete projects", time.Second, projects.DeletePending)
	go schedule.Every(ctx, pool, "delete organizations", time.Second, projects.DeleteOrganizations)
	go schedule.Every(ctx, pool, "create event partitions", time.Hour, store.Partitions)
	go schedule.Every(ctx, pool, "evaluate streamed queries", time.Second, ingest.EvaluateSegments)
	go schedule.Every(ctx, pool, "index trace links", time.Minute, events.IndexTraceLinks)
	go schedule.Every(ctx, pool, "index closed log days", time.Hour, events.IndexLogs)
	go schedule.Every(ctx, pool, "delete expired data", time.Hour, func(ctx context.Context, db schedule.DB) error {
		if err := archive.Available(ctx, db); err != nil {
			return err
		}
		// One failure does not stop the others.
		return errors.Join(
			store.DeleteExpired(ctx, db, cfg.RetentionDays),
			events.DeleteLogs(ctx, db, cfg.LogsDays),
			events.DeleteTransactions(ctx, db, cfg.PerformanceDays, cfg.RetentionDays),
			alerting.DeleteExpired(ctx, db, cfg.RetentionDays),
			maps.DeleteExpired(ctx, db, cfg.RetentionDays),
			versions.DeleteUnused(ctx, db, cfg.RetentionDays),
		)
	})
	if age > 0 {
		go schedule.Every(ctx, pool, "archive logs", time.Hour, func(ctx context.Context, db schedule.DB) error {
			return archive.RunLogs(ctx, db, cfg.LogsDays)
		})
		go schedule.Every(ctx, pool, "archive events", time.Hour, func(ctx context.Context, db schedule.DB) error {
			return archive.Run(ctx, db, age, cfg.RetentionDays)
		})
	}
	go schedule.Every(ctx, pool, "move issue events", time.Second, issues.MovePending)
	go schedule.Every(ctx, pool, "apply pending monitor transitions", time.Second, monitors.CatchUp)
	go schedule.Every(ctx, pool, "evaluate alert rules", 15*time.Second, alerting.Evaluate)
	var deliveries sync.WaitGroup
	defer func() {
		stop()
		deliveries.Wait()
	}()
	deliveries.Go(func() { monitors.Run(ctx) })
	deliveries.Go(func() { alerting.Deliver(ctx) })
	if cfg.Email != nil {
		deliveries.Go(func() { identities.DeliverMail(ctx) })
	}

	failed := make(chan error, 1)
	go func() { failed <- httpServer.Serve(listener) }()
	select {
	case err := <-failed:
		return err
	case <-ctx.Done():
	}
	slog.Info("stopping")
	shutdown, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := httpServer.Shutdown(shutdown); err != nil && !errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return nil
}

// healthcheck lets the container platform test the server, because the image
// has no shell or curl.
func healthcheck() error {
	port := os.Getenv("PORT")
	if port == "" {
		port = "8000"
	}
	client := http.Client{Timeout: 4 * time.Second}
	response, err := client.Get("http://127.0.0.1:" + port + "/healthz")
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("health check returned %s", response.Status)
	}
	return nil
}
