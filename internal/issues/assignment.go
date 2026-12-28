package issues

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type assignee struct {
	Type     string `json:"type"`
	ID       string `json:"id"`
	Name     string `json:"name"`
	Email    string `json:"email,omitempty"`
	Username string `json:"username,omitempty"`
	Slug     string `json:"slug,omitempty"`
}

const userJSON = `json_build_object('type','user','id',u.id::text,'name',coalesce(nullif(u.name,''),u.email),'email',u.email,'username',u.email)`
const teamJSON = `json_build_object('type','team','id',t.id::text,'name',t.slug,'slug',t.slug)`

// Read the current label even if a grant was revoked or the account suspended.
const assignedTo = `(select case when a.member_id is null then ` + teamJSON + ` else ` + userJSON + ` end
	from issue_assignments a left join members m on m.id=a.member_id left join users u on u.id=m.user_id
	left join teams t on t.id=a.team_id where a.issue_id=i.id)`

// Closed membership requires a grant on every selected project, even for a
// manager. The picker and the write use the same predicate.
const eligible = `with selected as (select distinct project_id from issues where id=any($1))
	select m.id as member_id,null::bigint as team_id,` + userJSON + ` as actor
	from members m join users u on u.id=m.user_id
	where m.organization_id=$2 and not u.suspended and ($3 or not exists (
		select from selected s where not exists (select from team_members tm join team_projects tp using(team_id)
		where tm.member_id=m.id and tp.project_id=s.project_id)))
	union all
	select null,t.id,` + teamJSON + ` from teams t where t.organization_id=$2 and ($3 or not exists (
		select from selected s where not exists (select from team_projects tp where tp.team_id=t.id and tp.project_id=s.project_id)))`

func (s *Service) assignees(w http.ResponseWriter, r *http.Request) error {
	ids, err := issueIDs(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	actor := identity.From(ctx)
	var choices []assignee
	err = s.db.QueryRow(ctx, `select coalesce(json_agg(actor order by actor->>'type',actor->>'name'),'[]')
		from (`+eligible+`) choices having (select count(*) from issues i join `+identity.Projects(ctx)+` p on p.id=i.project_id
		where p.organization_id=$2 and i.id=any($1) and i.event_count>0)=cardinality($1::bigint[])`,
		ids, actor.Organization.ID, actor.OpenMembership).Scan(&choices)
	if err == pgx.ErrNoRows {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	return httpapi.Write(w, 200, choices)
}

type candidate struct {
	member, team *int64
	actor        assignee
}

func target(ctx context.Context, tx pgx.Tx, ids []int64, value string) (candidate, error) {
	if value == "" {
		return candidate{}, nil
	}
	actor := identity.From(ctx)
	var c candidate
	err := tx.QueryRow(ctx, `select member_id,team_id,actor from (`+eligible+`) choices
		where (actor->>'type')||':'||(actor->>'id')=$4 or 'team:'||(actor->>'slug')=$4
		or (member_id is not null and (actor->>'id'=$4 or lower(actor->>'email')=lower($4)))`,
		ids, actor.Organization.ID, actor.OpenMembership, value).Scan(&c.member, &c.team, &c.actor)
	if err == pgx.ErrNoRows {
		return candidate{}, httpapi.Invalid("assignedTo", "Choose an active member or team with access to every selected project")
	}
	return c, err
}

func (s *Service) assign(w http.ResponseWriter, r *http.Request, ids []int64, input json.RawMessage) error {
	var value string
	if json.Unmarshal(input, &value) != nil || !httpapi.IsText(value) {
		return httpapi.Invalid("assignedTo", "Choose a member or team, or clear the assignment")
	}
	project, err := s.projectFilter(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	actor := identity.From(ctx)
	var result *assignee
	err = pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := identity.LockAccess(ctx, tx, identity.WriteEvents); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, lockForChange); err != nil {
			return err
		}
		locked, err := tx.Exec(ctx, `select i.id from issues i join `+identity.Projects(ctx)+` p on p.id=i.project_id
			where p.organization_id=$1 and i.id=any($2) and i.event_count>0 and ($3::bigint=0 or p.id=$3)
			order by i.id for no key update of i for share of p`, actor.Organization.ID, ids, project)
		if err != nil {
			return err
		}
		if locked.RowsAffected() != int64(len(ids)) {
			return httpapi.ErrNotFound
		}
		c, err := target(ctx, tx, ids, value)
		if err != nil {
			return err
		}
		if value == "" {
			_, err = tx.Exec(ctx, `with changed as (delete from issue_assignments where issue_id=any($1) returning issue_id)
				insert into assignment_activity(issue_id,actor_id,assignee) select issue_id,$2,'' from changed`, ids, actor.UserID)
			return err
		}
		result = &c.actor
		label := result.Email
		if c.team != nil {
			label = "#" + result.Slug
		}
		_, err = tx.Exec(ctx, `with changed as (
			insert into issue_assignments as a (issue_id,member_id,team_id) select unnest($1::bigint[]),$2,$3
			on conflict(issue_id) do update set member_id=excluded.member_id,team_id=excluded.team_id
			where (a.member_id,a.team_id) is distinct from (excluded.member_id,excluded.team_id) returning issue_id)
			insert into assignment_activity(issue_id,actor_id,assignee) select issue_id,$4,$5 from changed`, ids, c.member, c.team, actor.UserID, label)
		return err
	})
	if err != nil {
		return err
	}
	return httpapi.Write(w, 200, map[string]any{"assignedTo": result})
}

type assignmentChange struct {
	Actor    string    `json:"actor"`
	Assignee string    `json:"assignee"`
	At       time.Time `json:"at"`
}

func (s *Service) assignments(ctx context.Context, id int64) ([]assignmentChange, error) {
	rows, err := s.db.Query(ctx, `select coalesce(u.email,'Former user'),h.assignee,h.created_at
		from assignment_activity h left join users u on u.id=h.actor_id where h.issue_id=$1 order by h.id desc limit 20`, id)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[assignmentChange])
}
