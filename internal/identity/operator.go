package identity

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

// Only state crosses this boundary. Never serialize the server configuration.
type SystemInfo struct {
	OpenID bool `json:"openID,omitempty"`
	SocialSignup bool `json:"socialRegistration,omitempty"`
	Version  string `json:"version"`
	Timezone string `json:"timezone"`
	Signup   bool   `json:"registration"`
	Creation bool   `json:"organizationCreation"`
	Mail     bool   `json:"mail"`
	Archive  string `json:"archive"`
	MFA      bool   `json:"mfa"`
}

func (s *Service) registerOperator(mux httpapi.Registrar) {
	register := func(pattern string, h httpapi.Handler) {
		mux.Handle(pattern, s.account(func(w http.ResponseWriter, r *http.Request) error {
			w.Header().Set("Cache-Control", "no-store")
			if !From(r.Context()).Operator {
				return httpapi.Fail(403, "Operator access required")
			}
			return h(w, r)
		}))
	}
	register("GET /internal/operator/system", func(w http.ResponseWriter, r *http.Request) error {
		return httpapi.Write(w, 200, s.System)
	})
	register("GET /internal/operator/users", s.directory)
	register("GET /internal/operator/organizations", s.directory)
	register("PUT /internal/operator/users/{user}", s.changeUser)
	register("GET /internal/operator/organizations/{organization}/members", s.operatorMembers)
	register("PUT /internal/operator/organizations/{organization}/members/{member}", s.operatorMembers)
	register("DELETE /internal/operator/organizations/{organization}/members/{member}", s.operatorMembers)
}

func (s *Service) directory(w http.ResponseWriter, r *http.Request) error {
	params := r.URL.Query()
	q := strings.TrimSpace(params.Get("q"))
	after, err := strconv.ParseInt(params.Get("after"), 10, 64)
	if (params.Get("after") != "" && err != nil) || after < 0 || len(q) > 512 || !httpapi.IsText(q) {
		return httpapi.Fail(400, "Check the search or page address")
	}
	query := `select id::text, coalesce((select provider_label(i.organization_id,u.id) from organization_identities i
		where i.user_id=u.id order by i.last_login desc,i.id desc limit 1),u.name) as name,
		email, is_operator as operator, suspended from users u
		where id>$1 and ($2='' or strpos(lower(email),lower($2))>0 or strpos(lower(name),lower($2))>0)`
	if r.URL.Path == "/internal/operator/organizations" {
		query = `select id::text, name, slug from organizations
			where delete_after is null and id>$1 and ($2='' or strpos(lower(slug),lower($2))>0 or strpos(lower(name),lower($2))>0)`
	}
	rows, err := s.db.Query(r.Context(), query+" order by id::bigint limit 51", after, q)
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToMap)
	if err != nil {
		return err
	}
	var next any
	if len(items) > 50 {
		items = items[:50]
		next = items[49]["id"]
	}
	return httpapi.Write(w, 200, map[string]any{"items": items, "next": next})
}

// Lock the actor after the operation's serialization point, then read the
// session again: a concurrent suspension or password change may have won.
func recentOperator(r *http.Request, tx pgx.Tx) error {
	ctx := r.Context()
	id := From(ctx).UserID
	cookie, _ := r.Cookie(sessionCookie)
	tag, err := tx.Exec(ctx, "select id from users where id=$1 and is_operator and not suspended for update", id)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return httpapi.Fail(403, "Operator access required")
	}
	tag, err = tx.Exec(ctx, `select from sessions where user_id=$1 and token_hash=$2 and expires_at>clock_timestamp()
		and created_at>clock_timestamp()-interval '3 hours' for update`, id, hashToken(cookie.Value))
	if err == nil && tag.RowsAffected() == 0 {
		return httpapi.Fail(403, "Log out and sign in again. Operator changes require a login within three hours.")
	}
	return err
}

func audit(ctx context.Context, tx pgx.Tx, actor int64, action string, target int64, org int64) error {
	_, err := tx.Exec(ctx, `insert into operator_audit(actor_id,action,target_id,organization_id)
		values(nullif($1::bigint,0),$2,$3,nullif($4::bigint,0))`, actor, action, target, org)
	return err
}

func (s *Service) changeUser(w http.ResponseWriter, r *http.Request) error {
	var input struct{ Action string }
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	id, err := strconv.ParseInt(r.PathValue("user"), 10, 64)
	if err != nil || id < 1 {
		return httpapi.ErrNotFound
	}
	ctx := r.Context()
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// Serialize the active-operator count before locking either account.
		if _, err := tx.Exec(ctx, "select pg_advisory_xact_lock(545,1)"); err != nil {
			return err
		}
		var operator, suspended bool
		err := tx.QueryRow(ctx, "select is_operator,suspended from users where id=$1 for update", id).Scan(&operator, &suspended)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.ErrNotFound
		}
		if err != nil {
			return err
		}
		if err := recentOperator(r, tx); err != nil {
			return err
		}
		switch input.Action {
		case "promote", "demote":
			operator = input.Action == "promote"
		case "suspend", "restore":
			if suspended == (input.Action == "suspend") {
				return httpapi.Fail(409, "Account status changed. Reload the page.")
			}
			suspended = !suspended
		default:
			return httpapi.Invalid("action", "Choose a user action")
		}
		if !operator || suspended {
			var another bool
			if err := tx.QueryRow(ctx, "select exists(select from users where is_operator and not suspended and id<>$1)", id).Scan(&another); err != nil {
				return err
			}
			if !another {
				return httpapi.Fail(409, "Keep at least one active operator")
			}
		}
		if input.Action == "suspend" && id == From(ctx).UserID {
			return httpapi.Fail(400, "You cannot suspend your own account")
		}
		if suspended {
			if _, err := tx.Exec(ctx, "delete from identity_mail where user_id=$1", id); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, "update users set is_operator=$2,suspended=$3 where id=$1", id, operator, suspended); err != nil {
			return err
		}
		// Also clear any credentials issued by an old replica during rollout.
		if input.Action == "suspend" || input.Action == "restore" {
			if _, err := tx.Exec(ctx, `with pending as (delete from pending_logins where user_id=$1),
				links as (delete from password_links where user_id=$1) delete from sessions where user_id=$1`, id); err != nil {
				return err
			}
		}
		return audit(ctx, tx, From(ctx).UserID, input.Action, id, 0)
	})
	if err == nil {
		w.WriteHeader(204)
	}
	return err
}

func (s *Service) MakeOperator(ctx context.Context, email string) error {
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var id int64
		err := tx.QueryRow(ctx, `update users set is_operator=true where lower(email)=lower($1) and not suspended returning id`, strings.TrimSpace(email)).Scan(&id)
		if errors.Is(err, pgx.ErrNoRows) {
			return errors.New("no active user with that email address")
		}
		if err != nil {
			return err
		}
		return audit(ctx, tx, 0, "make-operator", id, 0)
	})
}

// Only these explicit routes get an owner's membership controls. Preserve the
// real membership ID for self-change rules, including when switching tenants.
func (s *Service) operatorMembers(w http.ResponseWriter, r *http.Request) error {
	actor := From(r.Context())
	org, err := strconv.ParseInt(r.PathValue("organization"), 10, 64)
	if err != nil || org < 1 {
		return httpapi.ErrNotFound
	}
	err = s.db.QueryRow(r.Context(), `select o.id,o.name,o.slug,coalesce(m.id,0) from organizations o left join members m
		on m.organization_id=o.id and m.user_id=$2 where o.id=$1 and o.delete_after is null`, org, actor.UserID).Scan(&actor.Organization.ID, &actor.Organization.Name, &actor.Organization.Slug, &actor.ID)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	if r.Method == http.MethodGet {
		return s.members(w, r)
	}
	return s.changeMember(w, r)
}
