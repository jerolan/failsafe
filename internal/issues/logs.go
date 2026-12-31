package issues

import (
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type logRow struct {
	Project     string          `json:"project"`
	ProjectID   int64           `json:"projectId"`
	Trace       string          `json:"trace"`
	Span        string          `json:"spanID"`
	Time        string          `json:"time"`
	Severity    int             `json:"severity"`
	Service     string          `json:"service"`
	Environment string          `json:"environment"`
	Host        string          `json:"host"`
	Body        string          `json:"body"`
	Attributes  json.RawMessage `json:"-"`
	ID          int64           `json:"-"`
}

var logLevels = []string{"trace", "debug", "info", "warn", "error", "fatal"}

// The two halves also give detail requests an indexed event time and tie-breaker.
func (l logRow) uuid() string {
	ns, _ := strconv.ParseInt(l.Time, 10, 64)
	x := fmt.Sprintf("%016x%016x", ns, l.ID)
	return x[:8] + "-" + x[8:12] + "-" + x[12:16] + "-" + x[16:20] + "-" + x[20:]
}

func (l logRow) public() map[string]any {
	ns, _ := strconv.ParseInt(l.Time, 10, 64)
	attrs := map[string]struct{ Value json.RawMessage }{}
	_ = json.Unmarshal(l.Attributes, &attrs)
	data := map[string]json.RawMessage{}
	for k, attr := range attrs {
		data[k] = attr.Value
	}
	var trace, span any
	if t := l.Trace; len(t) == 32 {
		trace = t[:8] + "-" + t[8:12] + "-" + t[12:16] + "-" + t[16:20] + "-" + t[20:]
	}
	if l.Span != "" {
		span = l.Span
	}
	return map[string]any{"id": l.uuid(), "timestamp": time.Unix(0, ns).UTC(), "body": l.Body,
		"projectId": l.ProjectID, "level": logLevels[(l.Severity-1)/4], "severityNumber": l.Severity,
		"traceID": trace, "spanID": span, "service": l.Service, "host": l.Host, "environment": l.Environment, "data": data}
}

type logPosition struct {
	Start, End, NS, ID, Watermark int64
}

func (s *Service) logs(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	q := r.URL.Query()
	public := r.PathValue("org") != ""
	detail := r.PathValue("log")
	limit := 50
	if public {
		limit = 100
		if q.Has("limit") {
			limit, _ = strconv.Atoi(q.Get("limit"))
			if limit < 1 || limit > 200 {
				return httpapi.Invalid("limit", "Choose 1 to 200 logs")
			}
		}
		if !q.Has("start") {
			q.Set("start", "now-7d")
		}
	}
	start, end, err := transactionInterval(q, time.Now())
	if err != nil {
		return err
	}
	pos := logPosition{start.UnixNano(), end.UnixNano(), math.MaxInt64, math.MaxInt64, math.MaxInt64}
	if detail != "" {
		x := strings.ReplaceAll(detail, "-", "")
		if len(x) != 32 {
			return httpapi.ErrNotFound
		}
		pos.Start, _ = strconv.ParseInt(x[:16], 16, 64)
		pos.Watermark, _ = strconv.ParseInt(x[16:], 16, 64)
		pos.End = pos.Start + 1
	} else if q.Has("cursor") {
		data, err := base64.RawURLEncoding.DecodeString(q.Get("cursor"))
		if err != nil || json.Unmarshal(data, &pos) != nil || pos.Start < 0 || pos.Start >= pos.End || pos.ID <= 0 || pos.NS <= 0 {
			return httpapi.Invalid("cursor", "Choose a log position")
		}
	} else {
		if !q.Has("start") && q.Get("trace") != "" && !q.Has("viewer") {
			pos.Start = 0
		}
		if err := s.db.QueryRow(ctx, `select last_value from logs_id_seq`).Scan(&pos.Watermark); err != nil {
			return err
		}
	}
	lower := pos.Start
	if !public && q.Has("page") && (q.Has("start") || q.Get("query") != "" || q.Has("host") || q.Has("service") || q.Has("environment") || q.Has("level")) {
		lower = max(lower, pos.End-int64(7*24*time.Hour))
	}
	a := logArgs{identity.From(ctx).Organization.ID, lower, pos.End, pos.NS, pos.ID, pos.Watermark, limit + 1}
	project := ""
	if q.Get("project") != "" {
		if public {
			project = " and p.id::text=any(" + a.bind(q["project"]) + "::text[])"
		} else {
			project = " and p.slug=" + a.bind(q.Get("project"))
		}
	}
	filters := ""
	if detail != "" {
		filters = " and id=$6"
	}
	for _, key := range []string{"service", "environment", "host"} {
		if v := q.Get(key); v != "" {
			filters += " and " + key + "=" + a.bind(v)
		}
	}
	trace := strings.ReplaceAll(q.Get("trace")+q.Get("traceId"), "-", "")
	if trace != "" {
		if _, err := hex.DecodeString(trace); err != nil || len(trace) != 32 {
			return httpapi.Invalid("trace", "Choose a trace ID")
		}
		filters += " and trace=" + a.bind(trace) + "::text::uuid"
	}
	var levels []string
	for _, level := range q["level"] {
		found := false
		for i, name := range logLevels {
			if strings.EqualFold(level, name) || name == "warn" && strings.EqualFold(level, "warning") {
				levels = append(levels, fmt.Sprintf("severity between %d and %d", i*4+1, i*4+4))
				found = true
			}
		}
		if !found && !public && level != "" {
			return httpapi.Invalid("level", "Choose a log level")
		}
	}
	if len(levels) > 0 {
		filters += " and (" + strings.Join(levels, " or ") + ")"
	}
	if public && q.Get("query") != "" {
		filters += " and body ilike " + a.bind("%"+logLiteral.Replace(q.Get("query"))+"%")
	} else {
		search, err := a.search(q.Get("query"))
		if err != nil {
			return err
		}
		filters += search
	}
	match := ` from logs where project_id=p.id and event_ns >= $2 and event_ns < $3 and (event_ns,id)<($4,$5)
		and id <= $6` + filters
	rows, err := s.db.Query(ctx, `select p.name,p.id,coalesce(replace(l.trace::text,'-',''),''),coalesce(l.span,''),
		l.event_ns::text,l.severity,l.service,l.environment,l.host,l.body,l.attributes,l.id from `+identity.Projects(ctx)+` p cross join lateral (
		select *`+match+` order by event_ns desc,id desc limit $7) l
		where p.organization_id=$1`+project+` order by l.event_ns desc,l.id desc limit $7`, a...)
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[logRow])
	if err != nil {
		return err
	}
	if detail != "" {
		if len(items) != 1 || items[0].uuid() != strings.ToLower(detail) {
			return httpapi.ErrNotFound
		}
		return httpapi.Write(w, 200, items[0].public())
	}
	next := ""
	more := len(items) > limit
	if more || lower > pos.Start {
		if more {
			items = items[:limit]
			last := items[limit-1]
			pos.NS, _ = strconv.ParseInt(last.Time, 10, 64)
			pos.ID = last.ID
			lower = pos.NS
		} else {
			pos.End = lower
		}
		data, _ := json.Marshal(pos)
		next = base64.RawURLEncoding.EncodeToString(data)
	}
	if public {
		hits := len(items)
		if !q.Has("cursor") && more {
			a[6] = 1000
			err := s.db.QueryRow(ctx, `select count(*) from (select 1 from `+identity.Projects(ctx)+` p
				cross join lateral (select 1`+match+` limit $7) l
				where p.organization_id=$1`+project+` limit $7) bounded`, a...).Scan(&hits)
			if err != nil {
				return err
			}
		}
		w.Header().Set("X-Hits", strconv.Itoa(hits))
		w.Header().Set("X-Max-Hits", "1000")
		q.Del("cursor")
		base := s.publicURL + r.URL.EscapedPath() + "?"
		previous := `<` + base + q.Encode() + `>; rel="previous"; results="false"`
		if next != "" {
			q.Set("cursor", next)
		}
		w.Header().Set("Link", fmt.Sprintf(`%s, <%s%s>; rel="next"; results="%t"; cursor="%s"`, previous, base, q.Encode(), more, next))
		out := make([]map[string]any, len(items))
		for i, item := range items {
			out[i] = item.public()
		}
		return httpapi.Write(w, 200, out)
	}
	type row struct {
		logRow
		Cursor string `json:"cursor"`
		Raw    string `json:"raw"`
	}
	out := make([]row, len(items))
	for i, item := range items {
		out[i] = row{item, item.uuid(), string(item.Attributes)}
	}
	if q.Has("page") {
		return httpapi.Write(w, 200, map[string]any{"items": out, "next": next, "more": more, "from": time.Unix(0, lower).UTC(), "until": end.UTC()})
	}
	return httpapi.Write(w, 200, out)
}

func (s *Service) logResources(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	type resource struct {
		Name     string    `json:"name"`
		Type     string    `json:"type"`
		LastSeen time.Time `json:"lastSeen"`
	}
	kind := r.URL.Query().Get("resource_type")
	if kind != "" && kind != "environment" && kind != "service" && kind != "host" {
		return httpapi.Write(w, 200, []resource{})
	}
	// Once the newest prefix has 100 names, older rows cannot improve it.
	// Include ties at the boundary so alphabetical tie-breaking stays exact.
	source := `select l.* from ` + identity.Projects(ctx) + ` p cross join lateral (
		select service,environment,host,event_ns from logs where project_id=p.id
		order by event_ns desc fetch first 1024 rows with ties) l where p.organization_id=$1
		order by l.event_ns desc fetch first 1024 rows with ties`
	for _, recent := range []bool{true, false} {
		if !recent {
			source = `select service,environment,host,event_ns from logs where project_id in
				(select id from ` + identity.Projects(ctx) + ` where organization_id=$1)`
		}
		query := `select name,kind,to_timestamp(max(ns)/1e9) from (
			select service,environment,host,max(event_ns) ns from (` + source + `) visible group by 1,2,3) x
			cross join lateral (values ('service',service),('environment',environment),('host',host)) v(kind,name)
			where name<>'' group by name,kind order by max(ns) desc,kind,name limit 100`
		if kind != "" {
			query = `select ` + kind + `,'` + kind + `',to_timestamp(max(event_ns)/1e9) from (` + source + `) visible
				where ` + kind + `<>'' group by 1 order by max(event_ns) desc,1 limit 100`
		}
		rows, err := s.db.Query(ctx, query, identity.From(ctx).Organization.ID)
		if err != nil {
			return err
		}
		items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[resource])
		if err != nil {
			return err
		}
		if !recent || len(items) == 100 {
			return httpapi.Write(w, 200, items)
		}
	}
	return nil
}
