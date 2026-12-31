package uptime

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/outbound"
)

type Service struct {
	DB      *pgxpool.Pool
	Private bool
}

type config struct {
	Name     string `json:"name"`
	Kind     string `json:"monitorType"`
	URL      string `json:"url"`
	Interval int    `json:"interval"`
	Timeout  *int   `json:"timeout"`
	Status   *int   `json:"expectedStatus"`
	Body     string `json:"expectedBody"`
	Failures int    `json:"confirmationThreshold"`
	Recovery int    `json:"recoveryThreshold"`
}

type input struct {
	config
	Project     *string `json:"project"`
	Environment *int64  `json:"environmentID"`
}

func (s *Service) Register(private, public httpapi.Registrar, auth *identity.Service) {
	for _, route := range []struct{ method, path, scope string }{
		{"GET", "", identity.ReadOrganization}, {"GET", "/{monitor}", identity.ReadOrganization},
		{"GET", "/{monitor}/checks", identity.ReadOrganization}, {"POST", "", identity.WriteProjects},
		{"PUT", "/{monitor}", identity.WriteProjects}, {"DELETE", "/{monitor}", identity.WriteProjects},
	} {
		private.Handle(route.method+" /internal/monitors"+route.path, identity.Scoped(route.scope, s.handle))
		auth.Public(public, route.method+" /api/0/organizations/{org}/monitors"+route.path+"/", route.scope, s.handle)
	}
}

func (s *Service) validate(ctx context.Context, c *config) error {
	c.Name = strings.TrimSpace(c.Name)
	if c.Name == "" || !httpapi.IsText(c.Name) || utf8.RuneCountInString(c.Name) > 200 {
		return httpapi.Invalid("name", "Use 1 to 200 characters")
	}
	if c.Interval < 1 || c.Interval > 86400 || c.Timeout != nil && (*c.Timeout < 1 || *c.Timeout > 60) ||
		c.Failures < 1 || c.Failures > 100 || c.Recovery < 1 || c.Recovery > 100 {
		return httpapi.Fail(400, "Use an interval of 1–86400 seconds, a timeout of 1–60 seconds and thresholds of 1–100")
	}
	switch c.Kind {
	case "GET", "POST":
		if c.Status != nil && (*c.Status < 100 || *c.Status > 599) || !httpapi.IsText(c.Body) || utf8.RuneCountInString(c.Body) > 2000 {
			return httpapi.Fail(400, "Use an HTTP status and up to 2000 characters of expected text")
		}
	case "Ping", "TCP Port":
		c.Status, c.Body = nil, ""
	default:
		return httpapi.Invalid("monitorType", "Choose GET, POST, Ping or TCP Port")
	}
	host, err := target(c.URL, c.Kind == "TCP Port")
	if err != nil || utf8.RuneCountInString(c.URL) > 2000 {
		return httpapi.Invalid("url", "Enter an HTTP or HTTPS URL without credentials, or host:port for TCP")
	}
	if c.Kind == "TCP Port" {
		c.URL = host
	}
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	if _, err := s.resolve(ctx, (&url.URL{Host: host}).Hostname()); errors.Is(err, outbound.ErrInternal) {
		return httpapi.Invalid("url", "Private addresses are blocked")
	}
	return nil
}

func (in input) save(ctx context.Context, tx pgx.Tx, org int64, id *int64) error {
	var pid *int64
	if in.Project != nil {
		project, err := strconv.ParseInt(*in.Project, 10, 64)
		if err != nil {
			return httpapi.Invalid("project", "Choose a project")
		}
		err = tx.QueryRow(ctx, `select id from `+identity.Projects(ctx)+` where organization_id=$1 and id=$2 for share`, org, project).Scan(&pid)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Invalid("project", "Choose an available project")
		}
		if err != nil {
			return err
		}
	}
	if in.Environment != nil {
		err := tx.QueryRow(ctx, `select id from project_environments where project_id=$1 and id=$2 for share`, pid, in.Environment).Scan(in.Environment)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Invalid("environmentID", "Choose an environment in this project")
		}
		if err != nil {
			return err
		}
	}
	if *id == 0 {
		return tx.QueryRow(ctx, `insert into monitors(organization_id,project_id,environment_id,config) values($1,$2,$3,$4) returning id`, org, pid, in.Environment, in.config).Scan(id)
	}
	_, err := tx.Exec(ctx, `update monitors set config=$2,project_id=$3,environment_id=$4,claim=null,due=now(),streak=0,is_up=null,last_change=null where id=$1`, *id, in.config, pid, in.Environment)
	return err
}

func (s *Service) handle(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	org := identity.From(ctx).Organization.ID
	var id int64
	if raw := r.PathValue("monitor"); raw != "" {
		var err error
		if id, err = strconv.ParseInt(raw, 10, 64); err != nil || id < 1 {
			return httpapi.ErrNotFound
		}
	}
	in := input{config: config{Kind: "GET", Interval: 60, Failures: 3, Recovery: 1}}
	save := r.Method == "POST" || r.Method == "PUT"
	if save {
		if err := httpapi.ReadUpTo(32768, w, r, &in); err != nil {
			return err
		}
		if err := s.validate(ctx, &in.config); err != nil {
			return err
		}
	}
	var response json.RawMessage
	status := 200
	err := pgx.BeginFunc(ctx, s.DB, func(tx pgx.Tx) error {
		scope := identity.ReadOrganization
		if r.Method != "GET" {
			scope = identity.WriteProjects
		}
		if err := identity.LockAccess(ctx, tx, scope); err != nil {
			return err
		}
		from := ` from monitors m left join `+identity.Projects(ctx)+` p on p.id=m.project_id left join project_environments e on e.id=m.environment_id
			where m.organization_id=$1 and (m.project_id is null or p.id is not null)`
		if id != 0 {
			lock := " for share of m"
			if r.Method != "GET" {
				lock = " for update of m"
			}
			if err := tx.QueryRow(ctx, "select m.id"+from+" and m.id=$2"+lock, org, id).Scan(&id); err != nil {
				return err
			}
		}
		if r.Method == "DELETE" {
			status = 204
			_, err := tx.Exec(ctx, `delete from monitors where id=$1`, id)
			return err
		}
		if save {
			if id == 0 {
				status = 201
			}
			if err := in.save(ctx, tx, org, &id); err != nil {
				return err
			}
		}
		q := r.URL.Query()
		order := map[string]string{"created": "m.created", "project": "coalesce(p.name,'')", "name": "m.config->>'name'", "status": "case m.is_up when false then 0 when true then 2 else 1 end"}
		sort := q.Get("sort")
		if sort == "" {
			sort = "-created"
		}
		by := order[strings.TrimPrefix(sort, "-")]
		if by == "" {
			return httpapi.Invalid("sort", "Unknown sort field")
		}
		if strings.HasPrefix(sort, "-") {
			by += " desc"
		}
		checks := `select coalesce(jsonb_agg(item order by started_at desc),'[]') from (
			select started_at,jsonb_build_object('startCheck',started_at,'isUp',is_up,'responseTime',duration_ms,
			'reason',case reason when 'Timeout' then 1 when 'Wrong status' then 2 when 'Missing text' then 3 when 'TLS error' then 4 when 'Network error' then 5 else 0 end,
			'detail',reason,'isChange',is_change) item from monitor_checks where monitor_id=m.id`
		if strings.HasSuffix(strings.TrimSuffix(r.URL.Path, "/"), "/checks") {
			if q.Get("is_change") == "true" {
				checks += " and is_change"
			}
			return tx.QueryRow(ctx, `select (`+checks+` order by started_at desc limit 60) c)`+from+` and m.id=$2`, org, id).Scan(&response)
		}
		query := `select m.config || jsonb_build_object('id',m.id,'organizationID',m.organization_id,'projectID',m.project_id::text,
			'projectName',p.name,'environmentID',e.id,'envName',e.name,'created',m.created,'endpointID',null,'heartbeatEndpoint',null,
			'isUp',m.is_up,'lastChange',m.last_change,'checks',(`+checks+` order by started_at desc limit 60) c)) item`+from
		if id > 0 {
			return tx.QueryRow(ctx, query+` and m.id=$2`, org, id).Scan(&response)
		}
		return tx.QueryRow(ctx, `select coalesce(jsonb_agg(item),'[]') from (`+query+` order by `+by+`,m.id) items`, org).Scan(&response)
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	if status == 204 {
		w.WriteHeader(status)
		return nil
	}
	return httpapi.Write(w, status, response)
}
