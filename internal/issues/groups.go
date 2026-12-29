package issues

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

func (s *Service) transactionGroups(w http.ResponseWriter, r *http.Request) error {
	ctx := r.Context()
	q := r.URL.Query()
	start, end, err := transactionInterval(q, time.Now())
	if err != nil {
		return err
	}
	order := map[string]string{
		"": "average desc", "-avg_duration": "average desc", "avg_duration": "average",
		"created": "g.id", "-created": "g.id desc", "count": "n", "-count": "n desc",
		"-p50": "pct[1] desc", "-p75": "pct[2] desc", "-p95": "pct[3] desc", "-p99": "pct[4] desc",
		"-failures": "failures::float8/n desc",
	}[q.Get("sort")]
	if order == "" {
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
	rows, err := s.db.Query(ctx, groupQuery(identity.Projects(ctx), order, q.Get("status") != "" || q.Get("environment") != ""), identity.From(ctx).Organization.ID,
		projects, slug, group, name, q.Get("op"), start, end, q.Get("status"), q.Get("environment"), size+1, offset)
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, pgx.RowTo[json.RawMessage])
	if err != nil {
		return err
	}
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

// A single ordered aggregate interpolates all four percentiles. Restrict
// the projects first, then read each group's index range independently.
func groupQuery(projects, order string, filtered bool) string {
	stats := `with parts as materialized (
		select coalesce(b.first_seen,r.first_seen) first_seen,coalesce(b.last_seen,r.last_seen) last_seen,
			coalesce(b.failures,r.failures) failures,coalesce(b.sampled,r.sampled) sampled,
			coalesce(b.durations,r.durations) durations
		from days d left join transaction_days b on b.day=d.day and b.group_id=g.id and b.first_seen >= $7 and b.last_seen < $8
		left join lateral (
			select min(started_at) first_seen,max(started_at) last_seen,count(*) filter(where failed) failures,
				bool_or(sampled) sampled,array_agg(duration) durations
			from transactions where group_id=g.id and day=d.day and started_at >= $7 and started_at < $8
				and b.group_id is null
		) r on true
		where $9::text='' and $10::text=''
	)
	select * from (select min(first_seen) first_seen,max(last_seen) last_seen,
		sum(failures) failures,bool_or(sampled) sampled from parts) totals
	cross join (select count(*) n,avg(v) average,
		percentile_cont(array[0.5,0.75,0.95,0.99]) within group(order by v) pct
		from parts,unnest(durations) v) distribution`
	if filtered {
		stats = `select count(*) n,avg(duration) average,min(started_at) first_seen,max(started_at) last_seen,
			percentile_cont(array[0.5,0.75,0.95,0.99]) within group(order by duration) pct,
			count(*) filter (where failed) failures,bool_or(sampled) sampled
			from transactions where group_id=g.id and started_at >= $7 and started_at < $8
			and ($9='' or status=$9) and ($10='' or environment=$10)`
	}
	return `with days as materialized (
		select to_date(right(c.relname,8),'YYYYMMDD') as day from pg_inherits i join pg_class c on c.oid=i.inhrelid
		where i.inhparent='transactions'::regclass and c.relname ~ '^transactions_[0-9]{8}$')
		select json_build_object('id',g.id,'project',p.id,'projectName',p.name,'slug',p.slug,
		'transaction',g.name,'op',g.op,'method',g.method,'count',n,'avgDuration',average,
		'p50',pct[1],'p75',pct[2],'p95',pct[3],'p99',pct[4],'errorCount',failures,
		'errorRate',round(100.0*failures/n,2),'firstSeen',first_seen,'lastSeen',last_seen,
		'throughput',round(60.0*n/nullif(extract(epoch from last_seen-first_seen),0),2),'sampled',sampled)
		from ` + projects + ` p join transaction_groups g on g.project_id=p.id
		cross join lateral (
` + stats + `
		) stats
		where p.organization_id=$1 and ($2::bigint[] is null or p.id=any($2)) and ($3='' or p.slug=$3)
			and ($4::bigint=0 or g.id=$4) and strpos(lower(g.name),lower($5))>0 and ($6='' or g.op=$6) and n>0
		order by ` + order + `,g.id limit $11 offset $12`
}
