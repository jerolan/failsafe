package identity

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

// Old notifications used global issue and rule IDs. Never reveal their owner
// unless the signed-in user still belongs to it.
func (s *Service) destination(r *http.Request, user int64) (string, error) {
	kind, rest, _ := strings.Cut(strings.TrimPrefix(r.URL.Query().Get("from"), "/"), "/")
	key, _, _ := strings.Cut(rest, "/")
	if key == "" || !httpapi.IsText(key) {
		return "", nil
	}
	var predicate string
	switch kind {
	case "issues":
		predicate = "p.id = (select project_id from issues where id = $2)"
	case "alerts":
		predicate = "p.id = (select project_id from alert_rules where id = $2)"
	case "projects":
		predicate = "(p.slug = $2 or p.id = (select project_id from project_aliases where organization_id = o.id and slug = $2))"
	default:
		return "", nil
	}
	var value any = key
	if kind != "projects" {
		id, err := strconv.ParseInt(key, 10, 64)
		if err != nil {
			return "", nil
		}
		value = id
	}
	var slug string
	err := s.db.QueryRow(r.Context(), `select o.slug from members m join organizations o on o.id = m.organization_id
		join active_projects p on p.organization_id = o.id where m.user_id = $1 and `+canSeeProject+` and `+predicate+` order by m.created_at, o.id limit 1`, user, value).Scan(&slug)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return slug, err
}

func (s *Service) saveOrganization(w http.ResponseWriter, r *http.Request) error {
	m := From(r.Context())
	create := r.Method == http.MethodPost
	if create && !s.creation && !m.Operator {
		return httpapi.Fail(403, "Organization creation is not open")
	}
	var input struct {
		Name, Slug *string
		OpenMembership *bool
		CancelDeletion bool
	}
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	if input.CancelDeletion {
		if create || m.Role != "owner" {
			return httpapi.Fail(403, "Only an owner can cancel deletion")
		}
		return s.changeDeletion(w, r, m.Organization.Name, true)
	}
	ctx := r.Context()
	var result map[string]any
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// Current and previous slugs share one namespace across replicas.
		if _, err := tx.Exec(ctx, "lock table organizations in share row exclusive mode"); err != nil {
			return err
		}
		var o Organization
		if create && !s.creation {
			if err := recentOperator(r, tx); err != nil {
				return err
			}
		} else if create {
			tag, err := tx.Exec(ctx, "select from users where id=$1 and not suspended for share", m.UserID)
			if err != nil {
				return err
			}
			if tag.RowsAffected() == 0 {
				return httpapi.Fail(403, "Organization creation is not open")
			}
		}
		if !create {
			err := tx.QueryRow(ctx, `select id, name, slug from organizations where id = $1 and delete_after is null for update`, m.Organization.ID).Scan(&o.ID, &o.Name, &o.Slug)
			if errors.Is(err, pgx.ErrNoRows) {
				return httpapi.ErrNotFound
			}
			if err != nil {
				return err
			}
			if _, err := currentRole(ctx, tx, m, WriteOrganization); err != nil {
				return err
			}
		}
		if input.Name != nil {
			o.Name = strings.TrimSpace(*input.Name)
		}
		if o.Name == "" || !httpapi.IsText(o.Name) || utf8.RuneCountInString(o.Name) > 100 {
			return httpapi.Invalid("name", "Enter an organization name of up to 100 characters")
		}
		slug, err := chooseOrganizationSlug(ctx, tx, o, input.Slug)
		if err != nil {
			return err
		}
		if create {
			if err := tx.QueryRow(ctx, "insert into organizations (name, slug) values ($1, $2) returning id", o.Name, slug).Scan(&o.ID); err != nil {
				return err
			}
			if m.Operator && !s.creation {
				if err := audit(ctx, tx, m.UserID, "create-organization", m.UserID, o.ID); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(ctx, "insert into members (organization_id, user_id, role) values ($1, $2, 'owner')", o.ID, m.UserID); err != nil {
				return err
			}
		} else {
			if slug != o.Slug {
				if _, err := tx.Exec(ctx, "insert into organization_aliases values ($1, $2)", o.Slug, o.ID); err != nil {
					return err
				}
			}
			if _, err := tx.Exec(ctx, "update organizations set name = $1, slug = $2, open_membership=coalesce($4,open_membership) where id = $3", o.Name, slug, o.ID, input.OpenMembership); err != nil {
				return err
			}
		}
		result, err = organizationDetail(ctx, tx, m.UserID, o.ID)
		return err
	})
	if err != nil {
		return err
	}
	if create {
		return httpapi.Write(w, 201, result)
	}
	return httpapi.Write(w, 200, result)
}

func organizationBase(name string) string {
	base := httpapi.Slug(name)
	if base == "" {
		return "organization"
	}
	// Organization IDs and slugs share the same public API path.
	if strings.Trim(base, "0123456789") == "" {
		const suffix = "-organization"
		return base[:min(len(base), 48-len(suffix))] + suffix
	}
	return base
}

// The caller holds the organizations lock until the chosen slug is saved.
func chooseOrganizationSlug(ctx context.Context, tx pgx.Tx, o Organization, requested *string) (string, error) {
	if requested == nil && o.ID != 0 {
		return o.Slug, nil
	}
	base := organizationBase(o.Name)
	if requested != nil {
		base = *requested
		if base == "" || base != httpapi.Slug(base) || strings.Trim(base, "0123456789") == "" {
			return "", httpapi.Invalid("slug", "Use lowercase letters, numbers and single hyphens, with at least one letter")
		}
		if base == o.Slug {
			return base, nil
		}
		// A stale tab still sends the old slug. Never let it address a different
		// organization, even when the user belongs to both.
		if _, err := tx.Exec(ctx, "delete from organization_aliases where slug = $1 and organization_id = $2", base, o.ID); err != nil {
			return "", err
		}
	}
	for attempt := 1; ; attempt++ {
		slug := base
		if attempt > 1 {
			suffix := "-" + strconv.Itoa(attempt)
			slug = strings.TrimRight(base[:min(len(base), 48-len(suffix))], "-") + suffix
		}
		var taken bool
		if err := tx.QueryRow(ctx, `select exists (select from organizations where slug = $1 union all select from organization_aliases where slug = $1)`, slug).Scan(&taken); err != nil {
			return "", err
		}
		if !taken {
			return slug, nil
		}
		if requested != nil {
			return "", httpapi.Invalid("slug", "This organization slug is in use")
		}
	}
}

func organizationDetail(ctx context.Context, db queryer, user, id int64) (map[string]any, error) {
	var name, slug, role string
	var created time.Time
	var open bool
	var projects, teams []map[string]any
	err := db.QueryRow(ctx, `select o.name, o.slug, o.created_at, m.role, o.open_membership, coalesce((
		select jsonb_agg(`+projectJSON+` order by p.name, p.id)
		from active_projects p where p.organization_id = o.id and `+canSeeProject+`), '[]'::jsonb),
		coalesce((select jsonb_agg(`+teamJSON+` order by t.slug) from teams t where t.organization_id=o.id),'[]')
		from organizations o join members m on m.organization_id = o.id
		where m.user_id = $1 and o.id = $2`, user, id).Scan(&name, &slug, &created, &role, &open, &projects, &teams)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpapi.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	result := publicOrganization(id, name, slug, created)
	result["openMembership"] = open
	access := roleScopes[role]
	if actor := From(ctx); actor != nil && actor.Scoped {
		access = organizationScopes(role)
	}
	result["access"], result["projects"], result["teams"] = access, projects, teams
	return result, nil
}
