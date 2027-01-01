package uptime

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

// The caller holds the monitor's read lock after checking project visibility.
// Results can't change between reading the page and aggregating the period.
func history(w http.ResponseWriter, r *http.Request, tx pgx.Tx, id int64, checks string) (json.RawMessage, error) {
	q := r.URL.Query()
	limit := 60
	if q.Has("limit") {
		limit, _ = strconv.Atoi(q.Get("limit"))
		if limit < 1 || limit > 100 {
			return nil, httpapi.Invalid("limit", "Choose 1 to 100 checks")
		}
	}
	days := 90
	if q.Has("days") {
		days, _ = strconv.Atoi(q.Get("days"))
		if days != 1 && days != 7 && days != 90 {
			return nil, httpapi.Invalid("days", "Choose 1, 7 or 90 days")
		}
	}
	query := checks + "$1"
	switch q.Get("is_change") {
	case "true":
		query += " and is_change"
	case "false":
		query += " and not is_change"
	case "":
	default:
		return nil, httpapi.Invalid("is_change", "Choose true or false")
	}
	args := []any{id}
	if q.Has("days") || q.Get("summary") == "1" {
		query += fmt.Sprintf(" and started_at >= now() - interval '%d hours'", 24*days)
	}
	cursor := q.Get("cursor")
	back := strings.HasPrefix(cursor, "p")
	order := " desc"
	if cursor != "" {
		at, err := time.Parse(time.RFC3339Nano, cursor[1:])
		if err != nil || !back && cursor[0] != 'n' || at.Year() < 1 {
			return nil, httpapi.Invalid("cursor", "Invalid check cursor")
		}
		if back {
			query += " and started_at > $2"
			order = " asc"
		} else {
			query += " and started_at < $2"
		}
		args = append(args, at)
	}
	query += fmt.Sprintf(" order by started_at%s limit %d", order, limit+1)
	rows, err := tx.Query(r.Context(), query, args...)
	if err != nil {
		return nil, err
	}
	type row struct {
		At   time.Time
		Item json.RawMessage
	}
	page, err := pgx.CollectRows(rows, pgx.RowToStructByPos[row])
	if err != nil {
		return nil, err
	}
	prev, next := cursor != "", len(page) > limit
	page = page[:min(limit, len(page))]
	if back {
		prev, next = next, prev
		slices.Reverse(page)
	}
	items := make([]json.RawMessage, len(page))
	for i, check := range page {
		items[i] = check.Item
	}
	link := func(rel string, available bool, index int) string {
		values := r.URL.Query()
		values.Del("cursor")
		var token string
		if available && len(page) > 0 {
			token = rel[:1] + page[index].At.UTC().Format(time.RFC3339Nano)
			values.Set("cursor", token)
		}
		w.Header().Add("Link", fmt.Sprintf(`<%s?%s>; rel="%s"; results="%t"; cursor="%s"`, r.URL.EscapedPath(), values.Encode(), rel, token != "", token))
		return token
	}
	before, after := link("previous", prev, 0), link("next", next, len(page)-1)
	if q.Get("summary") != "1" {
		return json.Marshal(items)
	}
	var result map[string]any
	if err := tx.QueryRow(r.Context(), summary, id, days).Scan(&result); err != nil {
		return nil, err
	}
	result["items"], result["previous"], result["next"] = items, before, after
	return json.Marshal(result)
}

// Full hours come from the rollup. Read the partial first hour and any
// pre-upgrade checks directly. Always weight averages by sample count.
const summary = `with bounds as (
	select since,greatest(hourly_from,date_trunc('hour',since,'UTC')+interval '1 hour') cutoff,
		case when $2::int=90 then interval '24 hours' else interval '1 hour' end step
	from monitors, lateral (select now()-make_interval(hours=>24*$2::int) since) b where id=$1
), samples as (
	select bucket,total,known,successes,measured,ms from monitor_hours,bounds where monitor_id=$1 and bucket>=cutoff
	union all
	select date_trunc('hour',started_at,'UTC'),count(*),count(is_up),count(*) filter(where is_up),count(duration_ms),sum(duration_ms)
	from monitor_checks,bounds where monitor_id=$1 and started_at>=since and started_at<cutoff group by 1
), chart as (
	select date_bin(step,bucket,'2000-01-01 UTC') t,sum(total) n,sum(known) k,sum(successes) ok,sum(measured) d,sum(ms) ms
	from samples,bounds group by 1
), timeline as (
	select generate_series(date_bin(step,since,'2000-01-01 UTC'),now(),step) t from bounds
)
select jsonb_build_object('total',coalesce(sum(n),0),'unknown',coalesce(sum(n-k),0),
	'successPercent',round(100*sum(ok)/nullif(sum(k),0),4),'meanMs',round(sum(ms)/nullif(sum(d),0),2),
	'buckets',jsonb_agg(jsonb_build_object('start',t,'total',coalesce(n,0),'unknown',coalesce(n-k,0),
	'meanMs',round(ms/nullif(d,0),2)) order by t)) from timeline left join chart using(t)`
