package identity

import (
	"context"
	"errors"
	"slices"
	"strconv"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

// For queries that select a membership themselves (including old saved links).
const canSeeProject = `(o.open_membership or m.role in ('manager','owner') or exists (
	select from team_members tm join team_projects tp using(team_id)
	where tm.member_id=m.id and tp.project_id=p.id))`

func (m *Member) Global() bool {
	return m.OpenMembership || slices.Contains(managingRoles, m.Role)
}

// Projects is the relation for user-facing SQL. Keep the unrestricted plan
// unchanged. The restricted plan reads grants in the same snapshot as the
// operation, including when locking a batch of issues for a change.
func Projects(ctx context.Context) string {
	m := From(ctx)
	if m.Global() {
		return "active_projects"
	}
	return `(select * from active_projects where id in (
		select project_id from team_projects join team_members using(team_id)
		where member_id=` + strconv.FormatInt(m.ID, 10) + `))`
}

// LockAccess keeps a batch's authorization stable through commit. Membership,
// role and team changes all take the same organization row exclusively first.
func LockAccess(ctx context.Context, tx pgx.Tx, scope string) error {
	actor := From(ctx)
	err := tx.QueryRow(ctx, "select open_membership from organizations where id=$1 and delete_after is null for share", actor.Organization.ID).Scan(&actor.OpenMembership)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	actor.Role, err = currentRole(ctx, tx, actor, scope)
	return err
}
