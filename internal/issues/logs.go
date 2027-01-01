package issues

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type logRow struct {
	Hits        int             `json:"-"`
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
	Ref         []byte          `json:"-"`
}

var logLevels = []string{"trace", "debug", "info", "warn", "error", "fatal"}

// The two halves also give detail requests an indexed event time and tie-breaker.
func (l logRow) uuid() string {
	ns, _ := strconv.ParseInt(l.Time, 10, 64)
	x := fmt.Sprintf("%016x%016x", ns, l.ID)
	return x[:8] + "-" + x[8:12] + "-" + x[12:16] + "-" + x[16:20] + "-" + x[20:]
}

type logAttribute struct {
	Type  string `json:"type"`
	Value string `json:"value"`
	Unit  string `json:"unit,omitempty"`
}

// Keep numeric tokens (including array elements) out of JavaScript Number.
// PostgreSQL already separates array elements with spaces in jsonb output.
func displayAttributes(data json.RawMessage) (map[string]logAttribute, error) {
	var values map[string]struct {
		Type  string
		Value json.RawMessage
		Unit  string
	}
	if err := json.Unmarshal(data, &values); err != nil {
		return nil, err
	}
	out := make(map[string]logAttribute, len(values))
	for key, attr := range values {
		text := string(attr.Value)
		if strings.HasPrefix(text, `"`) {
			if err := json.Unmarshal(attr.Value, &text); err != nil {
				return nil, err
			}
		}
		out[key] = logAttribute{attr.Type, text, attr.Unit}
	}
	return out, nil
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

func (s *Service) logs(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	q, err := logParams(r)
	if err != nil {
		return err
	}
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
	}
	pos, err := logRange(q, detail)
	if err != nil {
		return err
	}
	// A missing term has to examine every candidate, including the open
	// day without GIN. Keep these scans small even when projects are skewed.
	span := 7 * 24 * time.Hour
	if q.Get("query") != "" || q.Has("host") || q.Has("service") || q.Has("level") || q.Has("environment") {
		span = 24 * time.Hour
	}
	lower := max(pos.Start, pos.End-int64(span))
	capacity := limit + 1
	if public && detail == "" && !q.Has("cursor") {
		capacity = 1000
	}
	a := logArgs{identity.From(ctx).Organization.ID, lower, pos.End, pos.NS, pos.ID, capacity, limit}
	project, filters, err := a.logFilters(q, public, false)
	if err != nil {
		return err
	}
	if detail != "" {
		filters += " and id=$5"
	}
	// Keep the lookahead and bounded count in PostgreSQL. A record may be
	// 2 MiB. Stop before sending another row once the page has used 6 MiB.
	var items []logRow
	var boundaryID int64
	var cold bool
	// The newest minutes can contain a whole burst. Bound those reads
	// from the first request, before scanning bodies. Older searches can
	// use the closed-day indexes. A trace already has a selective index.
	bounded := filters != "" && detail == "" && q.Get("trace") == "" && q.Get("traceId") == "" &&
		(public || q.Has("page")) && pos.End > time.Now().Add(-15*time.Minute).UnixNano()
	read := func(ctx context.Context, tx pgx.Tx) error {
		if q.Get("query") != "" {
			var err error
			cold, err = archivedRange(ctx, tx, lower, pos.End)
			if err != nil || cold {
				return err
			}
		}
		// Ingestion caps future timestamps at one minute. Allow three UTC
		// days of clock skew between the receiver and PostgreSQL. Never
		// cap the receipt day at the event end: late arrivals can be newer.
		args := a[:len(a):len(a)]
		firstDay := args.bind(time.Unix(0, lower).UTC().AddDate(0, 0, -3))
		predicate, count := filters, "$6"
		if bounded {
			predicate, count = "", "4096"
		}
		source := `select p.name,l.* from `+identity.Projects(ctx)+` p cross join lateral (
			select * from logs where project_id=p.id and day >= `+firstDay+`::date and event_ns >= $2 and event_ns < $3
			and (event_ns,id)<($4,$5)`+predicate+` order by event_ns desc,id desc limit `+count+`) l
			where p.organization_id=$1`+project+` order by l.event_ns desc,l.id desc limit `+count
		query := `with matches as (`+source
		marker := ""
		if bounded {
			// Return the last inspected key in the same snapshot even if
			// none matched. Negative hits distinguish it from real rows.
			query = `with candidates as materialized (`+source+`), matches as (
				select * from candidates where true`+filters+` order by event_ns desc,id desc limit $6`
			marker = ` union all select -1,'',0,'','',event_ns::text,0,'','','','','{}'::jsonb,id,null::bytea
				from (select event_ns,id from candidates order by event_ns desc,id desc offset 4095) boundary`
		}
		rows, err := tx.Query(ctx, query+`), page as (
			select count(*) over () hits, * from matches order by event_ns desc,id desc limit $7
		), sized as (
			select *,sum(coalesce(archive_size,octet_length(body)+octet_length(attributes::text))+octet_length(service)+
				octet_length(host)+octet_length(environment)) over (order by event_ns desc,id desc) used,
				row_number() over (order by event_ns desc,id desc) ordinal from page
		)
		(select hits,name,project_id,coalesce(replace(trace::text,'-',''),''),coalesce(span,''),
			event_ns::text,severity,service,environment,host,body,attributes,id,`+logReference+`
		from sized where used<=6291456 or ordinal=1 order by ordinal)`+marker, args...)
		if err != nil {
			return err
		}
		items, err = pgx.CollectRows(rows, pgx.RowToStructByPos[logRow])
		if err == nil && bounded {
			for i, row := range items {
				if row.Hits == -1 {
					lower, _ = strconv.ParseInt(row.Time, 10, 64)
					boundaryID = row.ID
					items = append(items[:i], items[i+1:]...)
					break
				}
			}
		}
		return err
	}
	// Cold heap reads can exhaust a whole day's budget. Retry a smaller
	// suffix and advance only through that suffix, even when it is empty.
	ctx, cancel := context.WithTimeout(ctx, 900*time.Millisecond)
	defer cancel()
	err = s.logRead(ctx, 400*time.Millisecond, read)
	if err == logTimeout && detail == "" {
		if pos.End-lower > int64(time.Hour) {
			lower = pos.End - (pos.End-lower)/8
		}
		a[1] = lower
		err = s.logRead(ctx, 400*time.Millisecond, read)
	}
	if err != nil {
		return err
	}
	if cold {
		items, lower, boundaryID, err = s.blockPage(ctx, q, public, pos, lower, detail != "", limit, capacity)
	} else {
		err = hydrateLogs(ctx, items)
	}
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
	hits := 0
	if len(items) > 0 {
		hits = items[0].Hits
	}
	partial := lower > pos.Start || boundaryID != 0
	more := hits > len(items)
	if more || partial {
		if more {
			last := items[len(items)-1]
			pos.NS, _ = strconv.ParseInt(last.Time, 10, 64)
			pos.ID = last.ID
			pos.End = pos.NS + 1 // Keep ties eligible while moving the search window.
			lower = pos.NS
		} else if boundaryID != 0 {
			// All matches through the boundary were returned, even if there
			// were none. Older IDs at the same timestamp still need a scan.
			pos.NS, pos.ID, pos.End = lower, boundaryID, lower+1
		} else {
			pos.End = lower
		}
		next = pos.encode()
	}
	if q.Has("cursor") || !public {
		hits = len(items)
	}
	s.logLinks(w, r, q, next, hits, partial)
	if public {
		out := make([]map[string]any, len(items))
		for i, item := range items {
			out[i] = item.public()
		}
		return httpapi.Write(w, 200, out)
	}
	type row struct {
		logRow
		Cursor string                  `json:"cursor"`
		Fields map[string]logAttribute `json:"fields"`
	}
	out := make([]row, len(items))
	for i, item := range items {
		fields, err := displayAttributes(item.Attributes)
		if err != nil {
			return err
		}
		out[i] = row{item, item.uuid(), fields}
	}
	if q.Has("page") {
		return httpapi.Write(w, 200, map[string]any{"items": out, "start": time.Unix(0, pos.Start).UTC(), "next": next, "more": more, "from": time.Unix(0, lower).UTC(), "until": time.Unix(0, pos.Until).UTC()})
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
	q, err := logParams(r)
	if err != nil {
		return err
	}
	kind := q.Get("resource_type")
	if kind != "" && kind != "environment" && kind != "service" && kind != "host" {
		return httpapi.Write(w, 200, []resource{})
	}
	// Bound fallback scans by receipt day. A short page can still have a
	// continuation if older partitions exist. A later row may have arrived late.
	var items []resource
	var next string
	err = s.logRead(ctx, 800*time.Millisecond, func(ctx context.Context, tx pgx.Tx) error {
		end := time.Now().UTC().Truncate(24 * time.Hour).AddDate(0, 0, 1)
		if q.Has("cursor") {
			var err error
			end, err = time.Parse(time.DateOnly, q.Get("cursor"))
			if err != nil {
				return httpapi.Invalid("cursor", "Choose a resource position")
			}
		}
		start := end.AddDate(0, 0, -1)
		for _, recent := range []bool{true, false} {
			source := `select l.* from ` + identity.Projects(ctx) + ` p cross join lateral (
				select service,environment,host,event_ns from logs where project_id=p.id and day >= $2 and day < $3
				order by event_ns desc fetch first 1024 rows with ties) l where p.organization_id=$1
				order by l.event_ns desc fetch first 1024 rows with ties`
			if !recent {
				source = `select service,environment,host,event_ns from logs where day >= $2 and day < $3 and project_id in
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
			rows, err := tx.Query(ctx, query, identity.From(ctx).Organization.ID, start, end)
			if err != nil {
				return err
			}
			items, err = pgx.CollectRows(rows, pgx.RowToStructByPos[resource])
			if err != nil {
				return err
			}
			if len(items) == 100 {
				break
			}
		}
		var older bool
		if err := tx.QueryRow(ctx, `select exists(select from pg_inherits h join pg_class c on c.oid=h.inhrelid
			where h.inhparent='logs'::regclass and c.relname < $1)`, "logs_"+start.Format("20060102")).Scan(&older); err != nil {
			return err
		}
		if older {
			next = start.Format(time.DateOnly)
		}
		return nil
	})
	if err != nil {
		return err
	}
	s.logLinks(w, r, q, next, len(items), next != "")
	return httpapi.Write(w, 200, items)
}

func (a *logArgs) logFilters(q url.Values, public, repeated bool) (string, string, error) {
	project := ""
	if q.Get("project") != "" {
		if public {
			project = " and p.id::text=any(" + a.bind(q["project"]) + "::text[])"
		} else {
			project = " and p.slug=" + a.bind(q.Get("project"))
		}
	}
	filters := ""
	for _, key := range []string{"service", "environment", "host"} {
		if repeated && q.Has(key) {
			filters += " and " + key + "=any(" + a.bind(q[key]) + "::text[])"
		} else if v := q.Get(key); v != "" {
			filters += " and " + key + "=" + a.bind(v)
		}
	}
	trace := strings.ReplaceAll(q.Get("trace")+q.Get("traceId"), "-", "")
	if trace != "" {
		if _, err := hex.DecodeString(trace); err != nil || len(trace) != 32 {
			return "", "", httpapi.Invalid("trace", "Choose a trace ID")
		}
		filters += " and trace=" + a.bind(trace) + "::text::uuid"
	}
	var levels []string
	var seen [6]bool
	for _, level := range q["level"] {
		found := false
		for i, name := range logLevels {
			if strings.EqualFold(level, name) || name == "warn" && strings.EqualFold(level, "warning") {
				if !seen[i] {
					levels = append(levels, fmt.Sprintf("severity between %d and %d", i*4+1, i*4+4))
					seen[i] = true
				}
				found = true
			}
		}
		if !found && !public && level != "" {
			return "", "", httpapi.Invalid("level", "Choose a log level")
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
			return "", "", err
		}
		filters += search
	}
	return project, filters, nil
}
