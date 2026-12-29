package issues

import (
	"cmp"
	"encoding/binary"
	"math"
	"slices"
	"strings"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

func (s *Service) transactionGroups(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	start, end, err := transactionInterval(q, time.Now())
	if err != nil {
		return err
	}
	order := q.Get("sort")
	if order == "" {
		order = "-avg_duration"
	}
	metric := strings.TrimPrefix(order, "-")
	switch metric {
	case "avg_duration", "created", "count", "p50", "p75", "p95", "p99", "failures":
	default:
		return httpapi.Invalid("sort", "Choose a transaction group order")
	}
	public := r.PathValue("org") != ""
	var group int64
	var projects []int64
	name, slug := q.Get("name"), q.Get("project")
	size, offset := 50, 0
	if public {
		name, slug = q.Get("query"), ""
		for _, value := range q["project"] {
			id, err := strconv.ParseInt(value, 10, 64)
			if err != nil {
				return httpapi.Invalid("project", "Choose a project ID")
			}
			projects = append(projects, id)
		}
		if key := r.PathValue("group"); key != "" {
			group, err = strconv.ParseInt(key, 10, 64)
			if err != nil || group < 1 {
				return httpapi.ErrNotFound
			}
		}
		size = 100
		if q.Has("per_page") {
			size, err = strconv.Atoi(q.Get("per_page"))
			if err != nil || size < 1 || size > 100 {
				return httpapi.Invalid("per_page", "Choose a page size from 1 to 100")
			}
		}
		if q.Get("cursor") != "" {
			offset, err = strconv.Atoi(q.Get("cursor"))
			if err != nil || offset < 0 || offset > 1<<31 {
				return httpapi.Invalid("cursor", "Invalid page cursor")
			}
		}
	} else if q.Has("page") {
		page, err := strconv.ParseUint(q.Get("page"), 10, 32)
		if err != nil {
			return httpapi.Invalid("page", "Choose a valid page")
		}
		offset = int(page) * size
	}
	items, err := s.groupStats(r, projects, slug, group, name, start, end)
	if err != nil {
		return err
	}
	slices.SortFunc(items, func(a, b *transactionGroup) int {
		d := cmp.Compare(a.metric(metric), b.metric(metric))
		if d == 0 {
			return cmp.Compare(a.ID, b.ID)
		}
		if strings.HasPrefix(order, "-") {
			return -d
		}
		return d
	})
	items = items[min(offset, len(items)):]
	items = items[:min(size+1, len(items))]
	if group != 0 {
		if len(items) == 0 {
			return httpapi.ErrNotFound
		}
		return httpapi.Write(w, http.StatusOK, items[0])
	}
	if public {
		link := func(rel string, position int, available bool) string {
			cursor := ""
			if available {
				cursor = strconv.Itoa(position)
			}
			q.Set("cursor", cursor)
			return fmt.Sprintf(`<%s%s?%s>; rel="%s"; results="%t"; cursor="%s"`, s.publicURL, r.URL.EscapedPath(), q.Encode(), rel, available, cursor)
		}
		w.Header().Set("Link", link("previous", max(0, offset-size), offset > 0)+", "+link("next", offset+size, len(items) > size))
		items = items[:min(size, len(items))]
	}
	return httpapi.Write(w, http.StatusOK, items)
}

type transactionGroup struct {
	ID          int64      `json:"id"`
	Project     int64      `json:"project"`
	ProjectName string     `json:"projectName"`
	Slug        string     `json:"slug"`
	Name        string     `json:"transaction"`
	Op          string     `json:"op"`
	Method      string     `json:"method"`
	Count       int        `json:"count"`
	Average     float64    `json:"avgDuration"`
	P50         float64    `json:"p50"`
	P75         float64    `json:"p75"`
	P95         float64    `json:"p95"`
	P99         float64    `json:"p99"`
	Failures    int        `json:"errorCount"`
	ErrorRate   float64    `json:"errorRate"`
	First       time.Time  `json:"firstSeen"`
	Last        time.Time  `json:"lastSeen"`
	Throughput  *float64   `json:"throughput"`
	Sampled     bool       `json:"sampled"`
	durations   []float64
	first, last int64
}

func (g *transactionGroup) metric(name string) float64 {
	switch name {
	case "count":
		return float64(g.Count)
	case "created":
		return float64(g.ID)
	case "p50":
		return g.P50
	case "p75":
		return g.P75
	case "p95":
		return g.P95
	case "p99":
		return g.P99
	case "failures":
		return float64(g.Failures) / float64(g.Count)
	}
	return g.Average
}

// PostgreSQL's binary timestamptz is microseconds since 2000-01-01 UTC.
const pgEpoch = 946684800000000

func (g *transactionGroup) summarize() {
	g.Count = len(g.durations)
	g.First, g.Last = time.UnixMicro(g.first+pgEpoch).UTC(), time.UnixMicro(g.last+pgEpoch).UTC()
	g.Average /= float64(g.Count)
	g.ErrorRate = math.RoundToEven(10000*float64(g.Failures)/float64(g.Count)) / 100
	if g.last > g.first {
		rate := math.RoundToEven(6e9*float64(g.Count)/float64(g.last-g.first)) / 100
		g.Throughput = &rate
	}
	slices.Sort(g.durations)
	percentile := func(q float64) float64 {
		pos := q * float64(g.Count-1)
		lo := g.durations[int(pos)]
		return lo + (pos-math.Floor(pos))*(g.durations[int(math.Ceil(pos))]-lo)
	}
	g.P50, g.P75, g.P95, g.P99 = percentile(.5), percentile(.75), percentile(.95), percentile(.99)
	g.durations = nil
}

// Read each day once regardless of group cardinality. The catalog join
// excludes a day dropped by an older receiver even before maintenance.
const observations = `with days as materialized (
	select to_date(right(c.relname,8),'YYYYMMDD') as day from pg_inherits i join pg_class c on c.oid=i.inhrelid
	where i.inhparent='transactions'::regclass and c.relname ~ '^transactions_[0-9]{8}$')
	select status,samples from transaction_days b join days using(day)
	where project_id=any($1) and ($2='' or status=$2) and ($3='' or environment=$3)
	union all
	select r.status,r.samples from days d cross join lateral (
		select t.status,string_agg(transaction_sample(g.id,t.started_at,t.duration,t.sampled),''::bytea) samples
		from transactions t join transaction_groups g using(project_id,name,op,method)
		where t.day=d.day and t.project_id=any($1) and ($2='' or t.status=$2) and ($3='' or t.environment=$3)
			and t.started_at >= $4 and t.started_at < $5
			and not exists(select from transaction_days where day=d.day)
		group by t.status
	) r`

func (s *Service) groupStats(r *http.Request, ids []int64, slug string, id int64, name string, start, end time.Time) ([]*transactionGroup, error) {
	ctx := r.Context()
	q := r.URL.Query()
	// Keep project access, group identities and observations in one snapshot.
	tx, err := s.db.BeginTx(ctx, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly})
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	rows, err := tx.Query(ctx, `select g.id,p.id,p.name,p.slug,g.name,g.op,g.method
		from `+identity.Projects(ctx)+` p join transaction_groups g on g.project_id=p.id
		where p.organization_id=$1 and ($2::bigint[] is null or p.id=any($2)) and ($3='' or p.slug=$3)
			and ($4::bigint=0 or g.id=$4) and strpos(lower(g.name),lower($5))>0 and ($6='' or g.op=$6)`,
		identity.From(ctx).Organization.ID, ids, slug, id, name, q.Get("op"))
	if err != nil {
		return nil, err
	}
	groups := make(map[int64]*transactionGroup)
	projects := make(map[int64]bool)
	for rows.Next() {
		g := new(transactionGroup)
		if err := rows.Scan(&g.ID, &g.Project, &g.ProjectName, &g.Slug, &g.Name, &g.Op, &g.Method); err != nil {
			return nil, err
		}
		groups[g.ID] = g
		projects[g.Project] = true
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	items := []*transactionGroup{}
	if len(groups) == 0 {
		return items, nil
	}
	visible := make([]int64, 0, len(projects))
	for project := range projects {
		visible = append(visible, project)
	}
	rows, err = tx.Query(ctx, observations, visible, q.Get("status"), q.Get("environment"), start, end)
	if err != nil {
		return nil, err
	}
	for rows.Next() {
		var status string
		var data pgtype.DriverBytes
		if err := rows.Scan(&status, &data); err != nil {
			return nil, err
		}
		if err := readSamples(groups, data, status, start.UnixMicro()-pgEpoch, end.UnixMicro()-pgEpoch); err != nil {
			rows.Close()
			return nil, err
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	for _, g := range groups {
		if len(g.durations) != 0 {
			g.summarize()
			items = append(items, g)
		}
	}
	return items, nil
}

// See transaction_sample in migration 0050. The slice belongs to pgx.
func readSamples(groups map[int64]*transactionGroup, data []byte, status string, start, end int64) error {
	if len(data)%25 != 0 {
		return fmt.Errorf("incomplete transaction sample")
	}
	failed := status != "ok" && status != "cancelled" && status != "unknown"
	for ; len(data) > 0; data = data[25:] {
		at := int64(binary.BigEndian.Uint64(data[8:]))
		if at < start || at >= end {
			continue
		}
		g := groups[int64(binary.BigEndian.Uint64(data))]
		if g == nil {
			continue
		}
		if len(g.durations) == 0 {
			g.first, g.last = at, at
		}
		g.first, g.last = min(g.first, at), max(g.last, at)
		duration := math.Float64frombits(binary.BigEndian.Uint64(data[16:]))
		g.durations = append(g.durations, duration)
		g.Average += duration
		g.Sampled = g.Sampled || data[24] != 0
		if failed {
			g.Failures++
		}
	}
	return nil
}
