package identity

import (
	"context"
	"net/http"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

type preferences struct {
	Timezone       string `json:"timezone"`
	Clock24Hours   *bool  `json:"clock24Hours"`
	PreferredTheme string `json:"preferredTheme"`
	StackOrder     int    `json:"stacktraceOrder"`
}

// Personal settings are available before joining an organization. Only reads
// accept a personal API token, even if a browser also sends its cookie.
func (s *Service) account(next httpapi.Handler) http.Handler {
	return http.NewCrossOriginProtection().Handler(httpapi.Handler(func(w http.ResponseWriter, r *http.Request) error {
		m, err := s.member(r)
		if err != nil {
			return err
		}
		if m == nil || r.Header.Get("Authorization") != "" {
			return httpapi.Fail(401, "Log in to continue")
		}
		return next(w, r.WithContext(context.WithValue(r.Context(), contextKey{}, m)))
	}))
}

func (s *Service) registerProfile(mux httpapi.Registrar) {
	mux.Handle("GET "+authenticators, s.account(s.mfaStatus))
	mux.Handle("POST "+authenticators+"/totp", s.account(s.manageMFA))
	mux.Handle("DELETE "+authenticators+"/totp", s.account(s.manageMFA))
	mux.Handle("POST "+authenticators+"/recovery-codes", s.account(s.manageMFA))
	mux.Handle("POST /_allauth/browser/v1/auth/2fa/authenticate", http.NewCrossOriginProtection().Handler(httpapi.Handler(s.finishLogin)))
	mux.Handle("POST /_allauth/browser/v1/account/password/change", s.account(s.changePassword))
	for _, path := range []string{"GET /api/0/users/", "GET /api/0/users/{account}/"} {
		s.Public(mux, path, "", s.profile)
	}
	for _, suffix := range []string{"", "/{$}"} {
		for _, method := range []string{"GET", "PUT"} {
			mux.Handle(method+" /api/0/users/{account}/notifications"+suffix, s.account(s.notifications))
			mux.Handle(method+" /api/0/users/{account}/notifications/alerts"+suffix, s.account(s.projectNotifications))
		}
		for _, method := range []string{"GET", "POST", "PUT", "DELETE"} {
			mux.Handle(method+" /api/0/users/{account}/emails"+suffix, s.account(s.addresses))
		}
		mux.Handle("POST /api/0/users/{account}/emails/confirm"+suffix, s.account(s.addresses))
		mux.Handle("DELETE /api/0/users/{account}"+suffix, s.account(s.closeAccount))
		mux.Handle("PUT /api/0/users/{account}"+suffix, s.account(s.profile))
		mux.Handle("PUT /api/0/users/me/password"+suffix, s.account(s.changePassword))
	}
}

func validTimezone(zone string) bool {
	// Go also accepts local machine settings and alternate zoneinfo trees.
	switch zone {
	case "":
		return true
	case "Local", "localtime", "posixrules", "Factory":
		return false
	}
	if len(zone) > 255 || strings.HasPrefix(zone, "right/") || strings.HasPrefix(zone, "posix/") || strings.Contains(zone, "//") || strings.Contains(zone, "./") {
		return false
	}
	_, err := time.LoadLocation(zone)
	return err == nil
}

func (s *Service) profile(w http.ResponseWriter, r *http.Request) error {
	m := From(r.Context())
	var joined time.Time
	var p preferences
	if key := r.PathValue("account"); key != "" && key != "me" && key != strconv.FormatInt(m.UserID, 10) {
		return httpapi.ErrNotFound
	}
	if r.Method == http.MethodPut {
		var input struct {
			Name    *string
			Options struct {
				Timezone, PreferredTheme *string
				Clock24Hours             *bool
				StacktraceOrder          *int
			}
		}
		if err := httpapi.Read(w, r, &input); err != nil {
			return err
		}
		if input.Name != nil {
			*input.Name = strings.TrimSpace(*input.Name)
			if !httpapi.IsText(*input.Name) || utf8.RuneCountInString(*input.Name) > 255 {
				return httpapi.Invalid("name", "Enter up to 255 characters")
			}
		}
		o := input.Options
		if z := o.Timezone; z != nil && !validTimezone(*z) {
			return httpapi.Invalid("timezone", "Enter a time zone such as Asia/Kathmandu")
		}
		if t := o.PreferredTheme; t != nil && *t != "light" && *t != "dark" && *t != "system" {
			return httpapi.Invalid("preferredTheme", "Choose light, dark or system")
		}
		if n := o.StacktraceOrder; n != nil && *n != -1 && *n != 1 && *n != 2 {
			return httpapi.Invalid("stacktraceOrder", "Choose a stack trace order")
		}
		tag, err := s.db.Exec(r.Context(), `update users set name=coalesce($2,name),timezone=coalesce($3,timezone),
			theme=coalesce($4,theme),clock_24=coalesce($5,clock_24),stack_order=coalesce($6,stack_order) where id=$1 and not suspended
			and ($7::bigint=0 or (email='member:'||id and password_hash='' and not email_confirmed and can_onboard(id,$7)))`,
			m.UserID, input.Name, o.Timezone, o.PreferredTheme, o.Clock24Hours, o.StacktraceOrder, m.identity)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpapi.Fail(401, "Log in to continue")
		}
	}
	err := s.db.QueryRow(r.Context(), `select name,created_at,timezone,theme,clock_24,stack_order from users where id=$1`, m.UserID).
		Scan(&m.Name, &joined, &p.Timezone, &p.PreferredTheme, &p.Clock24Hours, &p.StackOrder)
	if err != nil {
		return err
	}
	user := publicUser(r)
	user["options"], user["dateJoined"], user["hasPasswordAuth"] = p, joined, true
	if strings.TrimSuffix(r.URL.Path, "/") == "/api/0/users" {
		return httpapi.Write(w, 200, []any{user})
	}
	return httpapi.Write(w, 200, user)
}

func (s *Service) sessions(w http.ResponseWriter, r *http.Request) error {
	cookie, _ := r.Cookie(sessionCookie)
	id := From(r.Context()).UserID
	if r.Method == http.MethodDelete {
		tag, err := s.db.Exec(r.Context(), `delete from sessions where user_id=$1 and encode(sha256(token_hash),'hex')=$2 and token_hash<>$3`, id, r.PathValue("id"), hashToken(cookie.Value))
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpapi.ErrNotFound
		}
		w.WriteHeader(204)
		return nil
	}
	rows, err := s.db.Query(r.Context(), `select encode(sha256(token_hash),'hex') as id, created_at as started, token_hash=$2 as current
		from sessions where user_id=$1 and expires_at>now() order by created_at desc`, id, hashToken(cookie.Value))
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, pgx.RowToMap)
	if err != nil {
		return err
	}
	return httpapi.Write(w, 200, all)
}

// Theme selects the initial document colors before any browser script runs.
func (s *Service) Theme(r *http.Request) string {
	var theme string
	if cookie, err := r.Cookie(sessionCookie); err == nil {
		_ = s.db.QueryRow(r.Context(), `select theme from users join sessions on users.id=sessions.user_id
			where not users.suspended and token_hash=$1 and expires_at>now()`, hashToken(cookie.Value)).Scan(&theme)
	}
	return theme
}
