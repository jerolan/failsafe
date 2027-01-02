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

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/outbound"
)

type Service struct {
	BaseURL string
	DB      *pgxpool.Pool
	Events  *events.Store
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
	Cron *CronConfig `json:"cron"`
	Slug string `json:"slug"`
	Env string `json:"environment"`
	Muted bool `json:"muted"`
	Disabled bool `json:"disabled"`
	config
	Project     *string `json:"project"`
	Environment *int64  `json:"environmentID"`
}

func (s *Service) Register(private, public httpapi.Registrar, auth *identity.Service) {
	s.registerPages(private, public, auth)
	const heartbeat = "POST /api/0/organizations/{org}/heartbeat_check/{secret}"
	public.Handle(heartbeat+"/{$}", httpapi.Handler(s.receive))
	public.Handle(heartbeat, httpapi.Handler(s.receive))
	for _, route := range []struct{ method, path, scope string }{
		{"GET", "", identity.ReadOrganization}, {"GET", "/{monitor}", identity.ReadOrganization},
		{"GET", "/{monitor}/checks", identity.ReadOrganization}, {"POST", "", identity.WriteProjects},
		{"POST", "/{monitor}/rotate", identity.WriteProjects},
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
	if c.Kind == "Cron" { return nil }
	if c.Interval < 1 || c.Interval > 86400 || c.Timeout != nil && (*c.Timeout < 1 || *c.Timeout > 60) ||
		c.Failures < 1 || c.Failures > 100 || c.Recovery < 1 || c.Recovery > 100 {
		return httpapi.Fail(400, "Use an interval of 1–86400 seconds, a timeout of 1–60 seconds and thresholds of 1–100")
	}
	switch c.Kind {
	case "Heartbeat":
		c.URL, c.Status, c.Body, c.Timeout = "", nil, "", nil
		return nil
	case "GET", "POST":
		if c.Status != nil && (*c.Status < 100 || *c.Status > 599) || !httpapi.IsText(c.Body) || utf8.RuneCountInString(c.Body) > 2000 {
			return httpapi.Fail(400, "Use an HTTP status and up to 2000 characters of expected text")
		}
	case "Ping", "TCP Port":
		c.Status, c.Body = nil, ""
	default:
		return httpapi.Invalid("monitorType", "Choose GET, POST, Ping, TCP Port or Heartbeat")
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
		lock := " for share"
		if in.Kind == "Cron" { lock = " for update" }
		err = tx.QueryRow(ctx, `select id from `+identity.Projects(ctx)+` where organization_id=$1 and id=$2`+lock, org, project).Scan(&pid)
		if errors.Is(err, pgx.ErrNoRows) {
			return httpapi.Invalid("project", "Choose an available project")
		}
		if err != nil {
			return err
		}
	}
	if in.Kind == "Cron" {
		msg := CheckIn{Slug:in.Slug,Environment:in.Env,Status:"ok",Config:in.Cron}
		if pid == nil || in.Cron == nil || !msg.valid() { return httpapi.Fail(400,"Choose a project, slug, schedule, time zone and valid thresholds") }
		saved,err := msg.configure(ctx,tx,*pid,in.Name)
		if err != nil { return err }
		if *id != 0 && *id != saved { return httpapi.Fail(400,"A scheduled job keeps its project, slug and environment") }
		*id = saved
		_,err = tx.Exec(ctx,`update monitors set cron_disabled=$3,
			cron_due=case when not $3 then cron_next+make_interval(mins=>(cron_config->>'checkin_margin')::int) end,
			cron_muted=case when id=$4 then $5 else cron_muted end where project_id=$1 and cron_slug=$2`,*pid,msg.Slug,in.Disabled,saved,in.Muted)
		if err != nil { return err }
		if !in.Disabled {
			rows,err := tx.Query(ctx,`select id,statement_timestamp() from monitors where project_id=$1 and cron_slug=$2 and cron_due<=now()`,*pid,msg.Slug)
			if err != nil { return err }
			type stale struct { ID int64; At time.Time }
			jobs,err := pgx.CollectRows(rows,pgx.RowToStructByPos[stale])
			if err != nil { return err }
			for _,job := range jobs {
				if err := in.Cron.arm(ctx,tx,job.ID,job.At); err != nil { return err }
			}
		} else {
			_,err = tx.Exec(ctx,`update cron_runs r set deadline=null,result='Disabled' from monitors m where r.monitor_id=m.id and m.project_id=$1 and m.cron_slug=$2 and r.deadline is not null`,*pid,msg.Slug)
		}
		return err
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
	rotate := r.Method == "POST" && id != 0
	save := !rotate && (r.Method == "POST" || r.Method == "PUT")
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
			if save && in.Kind == "Cron" {
				// configure locks the project before the monitor, like SDK writers.
				lock = ""
			} else if r.Method != "GET" {
				lock = " for update of m"
			}
			var isCron bool
			if err := tx.QueryRow(ctx, "select m.id,m.cron_slug is not null"+from+" and m.id=$2"+lock, org, id).Scan(&id,&isCron); err != nil {
				return err
			}
			if save && isCron != (in.Kind == "Cron") { return httpapi.Fail(400,"Create a separate monitor to change scheduled job type") }
		}
		if rotate {
			var err error
			response, err = s.rotate(ctx, tx, id)
			return err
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
		checks := `select started_at,jsonb_build_object('startCheck',started_at,'isUp',is_up,'responseTime',duration_ms,
			'reason',case reason when 'Heartbeat received' then null when 'Timeout' then 1 when 'Wrong status' then 2 when 'Missing text' then 3 when 'TLS error' then 4 when 'Network error' then 5 else 0 end,
			'detail',reason,'isChange',is_change) item from monitor_checks where monitor_id=`
		if strings.HasSuffix(strings.TrimSuffix(r.URL.Path, "/"), "/checks") {
			var err error
			response, err = history(w, r, tx, id, checks)
			return err
		}
		checks = `select coalesce(jsonb_agg(item order by started_at desc),'[]') from (` + checks + "m.id"
		query := `select m.config || jsonb_build_object('id',m.id,'organizationID',m.organization_id,'projectID',m.project_id::text,
			'projectName',p.name,'environmentID',e.id,'envName',e.name,'created',m.created,'endpointID',null,'heartbeatEndpoint',null,
			'cron',m.cron_config,'slug',m.cron_slug,'muted',m.cron_muted,'disabled',m.cron_disabled,'nextRun',m.cron_next,
			'running',case when m.cron_slug is not null then (select count(*) from cron_runs where monitor_id=m.id and deadline is not null) end,
			'lastReceipt',m.last_receipt,'hasHeartbeatURL',m.heartbeat_digest is not null,
			'incidentID',m.incident,'isUp',m.is_up,'lastChange',m.last_change,'checks',(`+checks+` order by started_at desc limit 60) c)) item`+from
		if id > 0 {
			if err := tx.QueryRow(ctx, query+` and m.id=$2`, org, id).Scan(&response); err != nil { return err }
			var item struct { Cron *CronConfig; NextRun *time.Time; Disabled bool }
			if err := json.Unmarshal(response,&item); err != nil { return err }
			if item.Cron != nil && !item.Disabled && item.NextRun != nil {
				preview := []time.Time{*item.NextRun}
				for range 4 { preview = append(preview,item.Cron.next(preview[len(preview)-1])) }
				return tx.QueryRow(ctx,`select $1::jsonb || jsonb_build_object('preview',$2::timestamptz[])`,response,preview).Scan(&response)
			}
			return nil
		}
		var err error
		response, err = list(w, r, tx, org, query)
		return err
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
