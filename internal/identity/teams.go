package identity

import (
	"errors"
	"net/http"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/jerolan/failsafe/internal/httpapi"
)

func (s *Service) RegisterTeams(private, public httpapi.Registrar) {
	register := func(method, path, scope string, h httpapi.Handler) {
		base := "/organizations/{org}" + path
		if strings.HasPrefix(path, "/teams/") {
			base = "/teams/{org}" + strings.TrimPrefix(path, "/teams")
		}
		if strings.HasPrefix(path, "/projects/") {
			base = "/projects/{org}" + strings.TrimPrefix(path, "/projects")
		}
		private.Handle(method+" /internal"+path, Scoped(scope, h))
		s.Public(public, method+" /api/0"+base+"/", scope, h)
	}
	const team = "/teams/{team}"
	const project = "/projects/{project}/teams"
	register("GET", "/teams", ReadTeams, s.teams)
	register("POST", "/teams", WriteTeams, s.changeTeam)
	register("GET", team, ReadTeams, s.teams)
	register("PUT", team, WriteTeams, s.changeTeam)
	register("DELETE", team, AdminTeams, s.changeTeam)
	register("GET", team+"/members", ReadMembers, s.members)
	register("GET", team+"/projects", ReadProjects, s.teams)
	register("GET", project, ReadTeams, s.teams)
	for _, method := range []string{"POST", "DELETE"} {
		register(method, "/members/{member}"+team, WriteTeams, s.changeTeam)
		register(method, project+"/{team}", WriteProjects, s.changeTeam)
	}
}

const teamJSON = `jsonb_build_object('id',t.id::text,'slug',t.slug,'dateCreated',t.created_at,
	'isMember',exists(select from team_members where team_id=t.id and member_id=m.id),
	'memberCount',(select count(*) from team_members where team_id=t.id))`

const projectJSON = `jsonb_build_object('id',p.id::text,'slug',p.slug,'name',p.name,
	'platform',nullif(p.platform,''),'dateCreated',p.created_at,'firstEvent',p.first_event_at,'hasAccess',true,
	'isMember',exists(select from team_projects tp join team_members tm using(team_id) where tp.project_id=p.id and tm.member_id=m.id),
	'teams',coalesce((select jsonb_agg(jsonb_build_object('slug',t.slug,'id',t.id::text) order by t.slug)
		from team_projects tp join teams t on t.id=tp.team_id where tp.project_id=p.id),'[]'))`

func (s *Service) teams(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	m := From(ctx)
	slug, project := r.PathValue("team"), r.PathValue("project")
	if !httpapi.IsText(slug) || !httpapi.IsText(project) {
		return httpapi.ErrNotFound
	}
	var pid int64
	if project != "" {
		err := s.db.QueryRow(ctx, `select id from `+Projects(ctx)+` where organization_id=$1 and (slug=$2 or id::text=$2) order by slug=$2 desc limit 1`, m.Organization.ID, project).Scan(&pid)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.ErrNotFound
		}
		if err != nil {
			return err
		}
	}
	rows, err := s.db.Query(ctx, `select `+teamJSON+` || case when $4::bigint<>0 then '{}'::jsonb else jsonb_build_object('projects',coalesce((
		select jsonb_agg(`+projectJSON+` order by p.slug) from team_projects link join `+Projects(ctx)+` p on p.id=link.project_id
		where link.team_id=t.id and p.organization_id=m.organization_id),'[]')) end
		from teams t join members m using(organization_id) where t.organization_id=$1 and m.id=$2 and ($3='' or t.slug=$3)
		and ($4=0 or exists(select from team_projects where team_id=t.id and project_id=$4)) order by t.slug`, m.Organization.ID, m.ID, slug, pid)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, pgx.RowTo[map[string]any])
	if err != nil {
		return err
	}
	if slug == "" {
		return httpapi.Write(w, 200, all)
	}
	if len(all) == 0 {
		return httpapi.ErrNotFound
	}
	if strings.HasSuffix(strings.TrimSuffix(strings.TrimSuffix(r.Pattern, "{$}"), "/"), "/projects") {
		return httpapi.Write(w, 200, all[0]["projects"])
	}
	status := 200
	if r.Method == "POST" {
		status = 201
	}
	return httpapi.Write(w, status, all[0])
}

var teamSlug = regexp.MustCompile(`^[a-z0-9_-]{1,50}$`)

func (s *Service) changeTeam(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	actor := From(ctx)
	org := actor.Organization.ID
	slug, member, project := r.PathValue("team"), r.PathValue("member"), r.PathValue("project")
	remove := r.Method == "DELETE"
	var in struct{ Slug string }
	if !remove && member == "" && project == "" {
		if err := httpapi.Read(w, r, &in); err != nil {
			return err
		}
		if !teamSlug.MatchString(in.Slug) || strings.Trim(in.Slug, "0123456789") == "" {
			return httpapi.Invalid("slug", "Use up to 50 lowercase letters, digits, hyphens or underscores. Include at least one non-digit.")
		}
	}
	var result map[string]any
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var open bool
		if err := tx.QueryRow(ctx, "select open_membership from organizations where id=$1 for update", org).Scan(&open); err != nil {
			return err
		}
		scope := WriteTeams
		if member != "" {
			scope = ReadTeams
		}
		role, err := currentRole(ctx, tx, actor, scope)
		if err != nil {
			return err
		}
		actor.Role, actor.OpenMembership = role, open
		var id int64
		if slug == "" {
			err = tx.QueryRow(ctx, "insert into teams(organization_id,slug) values ($1,$2) returning id", org, in.Slug).Scan(&id)
			if err != nil {
				return err
			}
			r.SetPathValue("team", in.Slug)
			_, err = tx.Exec(ctx, "insert into team_members values ($1,$2)", id, actor.ID)
			return err
		}
		var joined bool
		err = tx.QueryRow(ctx, `select id,exists(select from team_members where team_id=t.id and member_id=$3)
			from teams t where organization_id=$1 and slug=$2`, org, slug, actor.ID).Scan(&id, &joined)
		if err != nil {
			return err
		}
		denied := httpapi.Fail(403, "You cannot change this team.")
		if project != "" {
			var pid int64
			err = tx.QueryRow(ctx, `select id from `+Projects(ctx)+` where organization_id=$1 and (slug=$2 or id::text=$2) order by slug=$2 desc limit 1`, org, project).Scan(&pid)
			if err != nil {
				return err
			}
			if remove {
				if !actor.Global() && !joined {
					return denied
				}
				_, err = tx.Exec(ctx, "delete from team_projects where team_id=$1 and project_id=$2", id, pid)
			} else {
				_, err = tx.Exec(ctx, "insert into team_projects values ($1,$2) on conflict do nothing", id, pid)
			}
			if err != nil {
				return err
			}
			return tx.QueryRow(ctx, `select `+projectJSON+` from active_projects p join members m using(organization_id) where p.id=$1 and m.id=$2`, pid, actor.ID).Scan(&result)
		}
		if member != "" {
			target := actor.ID
			if member != "me" {
				target, err = strconv.ParseInt(member, 10, 64)
				if err != nil {
					return httpapi.ErrNotFound
				}
			}
			if err := tx.QueryRow(ctx, "select id from members where id=$1 and organization_id=$2", target, org).Scan(&target); err != nil {
				return err
			}
			self := target == actor.ID && (remove || actor.Global())
			manage := slices.Contains(roleScopes[role], WriteTeams) && (joined || actor.Global())
			if remove && !joined && !slices.Contains(managingRoles, role) {
				manage = false
			}
			if !self && !manage {
				return denied
			}
			if remove {
				_, err = tx.Exec(ctx, "delete from team_members where team_id=$1 and member_id=$2", id, target)
			} else {
				_, err = tx.Exec(ctx, "insert into team_members values ($1,$2) on conflict do nothing", id, target)
			}
			return err
		}
		if !actor.Global() && !joined {
			return denied
		}
		if remove {
			_, err = tx.Exec(ctx, "delete from teams where id=$1", id)
		} else {
			r.SetPathValue("team", in.Slug)
			_, err = tx.Exec(ctx, "update teams set slug=$2 where id=$1", id, in.Slug)
		}
		return err
	})
	var conflict *pgconn.PgError
	if errors.As(err, &conflict) && conflict.Code == "23505" {
		if slug != "" {
			return httpapi.Invalid("slug", "This team slug is in use.")
		}
		return httpapi.Fail(409, "A team with this slug already exists.")
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	if project != "" {
		if remove {
			return httpapi.Write(w, 200, result)
		}
		return httpapi.Write(w, 201, result)
	}
	if remove && member == "" {
		w.WriteHeader(204)
		return nil
	}
	return s.teams(w, r)
}
