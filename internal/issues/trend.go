package issues

import (
	"cmp"
	"encoding/binary"
	"math"
	"net/http"
	"slices"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type trendPoint struct {
	Date         time.Time `json:"date"`
	Count        int       `json:"count"`
	Transactions int       `json:"transactionCount"`
	Average      float64   `json:"avgDuration"`
	Total        float64   `json:"totalTime"`
	Markers      []string  `json:"markers,omitempty"`
}

func groupRange(r *http.Request) (int64, time.Time, time.Time, error) {
	q := r.URL.Query()
	key := r.PathValue("group")
	if key == "" {
		key = q.Get("group")
	} else if !q.Has("start") {
		q.Set("start", "now-7d")
	}
	id, err := strconv.ParseInt(key, 10, 64)
	if err != nil || id <= 0 {
		return 0, time.Time{}, time.Time{}, httpapi.ErrNotFound
	}
	start, end, err := transactionInterval(q, time.Now())
	return id, start, end, err
}

func (s *Service) durationTrend(w http.ResponseWriter, r *http.Request) error {
	id, start, end, err := groupRange(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	q := r.URL.Query()
	// Use the group index for a single trend. Reading every project's
	// transaction samples here doubles the bandwidth of the group list.
	rows, err := s.db.Query(ctx, `select p.id,date_trunc('day',r.started_at,'UTC'),count(*),sum(r.duration)
		from `+identity.Projects(ctx)+` p join query_roots r on r.project_id=p.id
		where p.organization_id=$1 and r.group_id=$2 and r.started_at >= $3 and r.started_at < $4
		and ($5='' or r.environment=$5) and ($6='' or r.status=$6) group by 1,2`,
		identity.From(ctx).Organization.ID, id, start, end, q.Get("environment"), q.Get("status"))
	if err != nil {
		return err
	}
	var project int64
	daily := make(map[time.Time]*trendPoint)
	for rows.Next() {
		point := new(trendPoint)
		if err := rows.Scan(&project, &point.Date, &point.Count, &point.Total); err != nil {
			return err
		}
		point.Date = point.Date.UTC()
		daily[point.Date] = point
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(daily) == 0 {
		return httpapi.Write(w, http.StatusOK, []trendPoint{})
	}
	rows, err = s.db.Query(ctx, `select released_at,'Release '||version from releases r
		join release_projects p on p.release_id=r.id where p.project_id=$1 and released_at >= $2 and released_at < $3
		union all select finished_at,'Deploy '||version||' · '||environment from deploys d
		join deploy_projects p on p.deploy_id=d.id join releases r on r.id=d.release_id
		where p.project_id=$1 and finished_at >= $2 and finished_at < $3 and ($4='' or environment=$4) order by 1`,
		project, start, end, q.Get("environment"))
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var at time.Time
		var label string
		if err := rows.Scan(&at, &label); err != nil {
			return err
		}
		day := at.UTC().Truncate(24 * time.Hour)
		if daily[day] == nil {
			daily[day] = &trendPoint{Date: day}
		}
		point := daily[day]
		point.Markers = append(point.Markers, label)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	points := make([]*trendPoint, 0, len(daily))
	for _, p := range daily {
		p.Transactions = p.Count
		if p.Count > 0 {
			p.Average = p.Total / float64(p.Count)
		}
		points = append(points, p)
	}
	slices.SortFunc(points, func(a, b *trendPoint) int { return a.Date.Compare(b.Date) })
	return httpapi.Write(w, http.StatusOK, points)
}

// The lateral scan prunes every packed partition, including empty ones.
// Only unresolved segments need a second lookup after their root arrives.
const querySamples = `with roots as materialized (
	select * from query_roots where project_id=$1 and group_id=$2 and ($3='' or environment=$3) and ($4='' or status=$4)
), batches as (
	select op,description,group_hash,samples,example,example_day from query_days where project_id=$1 and group_id=$2
		and ($3='' or environment=$3) and ($4='' or status=$4)
		and last_start >= $5 and first_start < $6
	union all
	select q.op,q.description,q.group_hash,q.samples,r.event_id,r.day from roots r join query_days q using(project_id,trace_id,segment_id)
	where q.project_id=$1 and q.group_id is null and q.last_start >= $5 and q.first_start < $6
	union all
	select s.op,s.description,s.group_hash,timestamptz_send(s.started_at)||float8send(s.duration),r.event_id,r.day
	from roots r cross join lateral (
		select day from span_days d where d.project_id=$1 and d.trace_id=r.trace_id
		and not exists(select from query_packs p where p.day=d.day) offset 0
	) d cross join lateral (
		select op,description,group_hash,started_at,duration from spans
		where project_id=$1 and trace_id=r.trace_id and day=d.day and segment_id=r.segment_id
		and category='db' and span_id<>segment_id and started_at >= $5 and started_at < $6 offset 0
	) s
)
select op,description,encode(group_hash,'hex'),samples,coalesce(t.event_id::text,'') from batches b left join lateral (
	select event_id from transactions where project_id=$1 and day=b.example_day and event_id=b.example limit 1
) t on true`

type queryRank struct {
	Op          string    `json:"op"`
	Description string    `json:"description"`
	Count       int       `json:"count"`
	Average     float64   `json:"avgDuration"`
	P95         float64   `json:"p95Duration"`
	Total       float64   `json:"totalTime"`
	Example     string    `json:"example,omitempty"`
	Slug        string    `json:"slug"`
	durations   []float64
}

func (s *Service) slowQueries(w http.ResponseWriter, r *http.Request) error {
	id, start, end, err := groupRange(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	var project int64
	var slug string
	err = s.db.QueryRow(ctx, `select p.id,p.slug from `+identity.Projects(ctx)+` p join transaction_groups g on g.project_id=p.id
		where p.organization_id=$1 and g.id=$2`, identity.From(ctx).Organization.ID, id).Scan(&project, &slug)
	if err == pgx.ErrNoRows {
		if r.PathValue("group") != "" {
			return httpapi.Write(w, http.StatusOK, []queryRank{})
		}
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	q := r.URL.Query()
	rows, err := s.db.Query(ctx, querySamples, project, id, q.Get("environment"), q.Get("status"), start, end)
	if err != nil {
		return err
	}
	defer rows.Close()
	groups := map[[3]string]*queryRank{}
	lo, hi := start.UnixMicro()-pgEpoch, end.UnixMicro()-pgEpoch
	for rows.Next() {
		var key [3]string
		var data pgtype.DriverBytes
		var example string
		if err := rows.Scan(&key[0], &key[1], &key[2], &data, &example); err != nil {
			return err
		}
		for ; len(data) >= 16; data = data[16:] {
			at := int64(binary.BigEndian.Uint64(data))
			if at < lo || at >= hi {
				continue
			}
			g := groups[key]
			if g == nil {
				g = &queryRank{Slug: slug, Op: key[0], Description: key[1]}
				groups[key] = g
			}
			if example != "" {
				g.Example = example
			}
			ms := math.Float64frombits(binary.BigEndian.Uint64(data[8:]))
			g.durations = append(g.durations, ms)
			g.Total += ms
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	items := make([]*queryRank, 0, len(groups))
	for _, g := range groups {
		g.Count = len(g.durations)
		g.Average = g.Total / float64(g.Count)
		slices.Sort(g.durations)
		pos := .95 * float64(g.Count-1)
		lower := g.durations[int(pos)]
		g.P95 = lower + (pos-math.Floor(pos))*(g.durations[int(math.Ceil(pos))]-lower)
		items = append(items, g)
	}
	metric := func(g *queryRank) float64 {
		switch q.Get("order") {
		case "count":
			return float64(g.Count)
		case "average":
			return g.Average
		}
		return g.Total
	}
	slices.SortFunc(items, func(a, b *queryRank) int {
		return cmp.Or(cmp.Compare(metric(b), metric(a)), cmp.Compare(a.Description, b.Description), cmp.Compare(a.Op, b.Op))
	})
	return httpapi.Write(w, http.StatusOK, items)
}
