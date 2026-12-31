// Package server connects the HTTP routes.
package server

import (
	"context"
	"log/slog"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/alerts"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/ingest"
	"github.com/jerolan/failsafe/internal/issues"
	"github.com/jerolan/failsafe/internal/projects"
	"github.com/jerolan/failsafe/internal/releases"
	"github.com/jerolan/failsafe/internal/sourcemaps"
	"github.com/jerolan/failsafe/internal/uptime"
	"github.com/jerolan/failsafe/web"
)

// Options holds what the server needs.
type Options struct {
	Uptime *uptime.Service
	Health     *pgxpool.Pool
	Version    string
	Identity   *identity.Service
	Projects   *projects.Service
	Ingest     *ingest.Service
	Issues     *issues.Service
	Releases   *releases.Service
	SourceMaps *sourcemaps.Service
	Alerts     *alerts.Service
}

// New returns the handler for all requests.
//
//	/internal/  the private API of the UI, with a session cookie
//	/api/       the public Sentry API
//	/           the UI
func New(o Options) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /healthz", httpapi.Handler(func(w http.ResponseWriter, r *http.Request) error {
		ctx, cancel := context.WithTimeout(r.Context(), 3*time.Second)
		defer cancel()
		if err := o.Health.Ping(ctx); err != nil {
			slog.Error("health check failed", "error", err)
			return httpapi.Write(w, http.StatusServiceUnavailable, map[string]string{"status": "database unavailable", "version": o.Version})
		}
		return httpapi.Write(w, http.StatusOK, map[string]string{"status": "ok", "version": o.Version})
	}))

	private := http.NewServeMux()
	private.Handle("/internal/", notFound)
	internal := http.NewServeMux()
	o.RegisterAPI(internal, private, mux)
	internal.Handle("/internal/", o.Identity.Require(private))
	// Browsers send the session cookie, so another site must not use it.
	mux.Handle("/internal/", http.NewCrossOriginProtection().Handler(internal))

	mux.Handle("/api/", notFound)
	o.Ingest.Register(mux)
	mux.Handle("/", web.Handler(o.Identity.Theme))
	return mux
}

var notFound = httpapi.Handler(func(http.ResponseWriter, *http.Request) error { return httpapi.ErrNotFound })

// RegisterAPI wires account, session-protected, and token-protected routes.
func (o Options) RegisterAPI(account, private, public httpapi.Registrar) {
	o.Identity.Register(account)
	o.Identity.RegisterTokens(private)
	o.Identity.RegisterMembers(private, public)
	o.Identity.RegisterTeams(private, public)
	o.Projects.Register(private)
	o.Issues.Register(private)
	o.Releases.Register(private)
	o.Alerts.Register(private)
	o.Uptime.Register(private, public, o.Identity)
	o.Identity.RegisterPublic(public)
	o.Issues.RegisterPublic(public, o.Identity)
	o.Projects.RegisterPublic(public, o.Identity)
	o.Issues.RegisterMoves(public, o.Identity)
	o.Releases.RegisterPublic(public, o.Identity)
	o.SourceMaps.RegisterPublic(public, o.Identity)
}
