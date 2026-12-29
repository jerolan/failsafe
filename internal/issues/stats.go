package issues

import (
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type series map[string][][2]int64

func window(r *http.Request) (string, int, time.Duration, error) {
	switch r.URL.Query().Get("statsPeriod") {
	case "", "24h":
		return "24h", 24, time.Hour, nil
	case "14d":
		return "14d", 14, 24 * time.Hour, nil
	default:
		return "", 0, 0, httpapi.Invalid("statsPeriod", "Choose 24h or 14d")
	}
}

// Read only the authorized page. A pending merge has already added the
// source to the total; a split transfers ownership one batch at a time.
func (s *Service) trends(r *http.Request, issues []Issue) error {
	period, n, step, err := window(r)
	if err != nil || len(issues) == 0 {
		return err
	}
	start := time.Now().UTC().Truncate(step).Add(-time.Duration(n-1) * step)
	ids := make([]int64, len(issues))
	byID := make(map[int64][][2]int64)
	for i := range issues {
		points := make([][2]int64, n)
		for j := range points {
			points[j][0] = start.Add(time.Duration(j) * step).Unix()
		}
		ids[i] = issues[i].ID
		byID[ids[i]] = points
		issues[i].Stats = series{period: points}
	}
	end := start.Add(time.Duration(n) * step)
	return pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
		days, err := events.Days(r.Context(), tx, start, end)
		if err != nil || days == "" {
			return err
		}
		rows, err := tx.Query(r.Context(), `with owners as (
			select id, id as source from unnest($1::bigint[]) id
			union all select destination, source from issue_moves where destination=any($1) and not split
		)
		select o.id, date_bin($3::integer * interval '1 second', e.received_at, $2::timestamptz), count(*)
		from owners o join (`+days+`) e on e.issue_id=o.source
		where e.received_at >= $2 and e.received_at < $4
		group by 1,2`, ids, start, int(step/time.Second), end)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var id, count int64
			var at time.Time
			if err := rows.Scan(&id, &at, &count); err != nil {
				return err
			}
			byID[id][at.Sub(start)/step][1] = count
		}
		return rows.Err()
	})
}

type usage struct {
	Name      string `json:"name"`
	Slug      string `json:"slug"`
	Accepted  int64  `json:"accepted"`
	Discarded int64  `json:"discarded"`
	Refused   int64  `json:"refused"`
	Filtered  int64  `json:"filtered"`
	Transactions int64 `json:"transactions"`
	DiscardedTransactions int64 `json:"discardedTransactions"`
	RefusedTransactions int64 `json:"refusedTransactions"`
	FilteredTransactions int64 `json:"filteredTransactions"`
	Spans int64 `json:"spans"`
	DiscardedSpans int64 `json:"discardedSpans"`
	RefusedSpans int64 `json:"refusedSpans"`
	FilteredSpans int64 `json:"filteredSpans"`
}

func (s *Service) usage(w http.ResponseWriter, r *http.Request) error {
	_, n, step, err := window(r)
	if err != nil {
		return err
	}
	start := time.Now().UTC().Truncate(step).Add(-time.Duration(n-1) * step)
	// Whole UTC days can use the primary key alone. Only the first,
	// partial day needs the receipt time from the heap.
	partial := 0
	if !start.Equal(start.Truncate(24 * time.Hour)) {
		partial = 1
	}
	rows, err := s.db.Query(r.Context(), `select p.name, p.slug,
		(select count(*) from events where project_id=p.id and day >= $2::date + $4::integer) +
		(select count(*) from events where $4=1 and project_id=p.id and day=$2 and received_at >= $3),
		coalesce(o.discarded,0)::bigint, coalesce(o.refused,0)::bigint, coalesce(o.filtered,0)::bigint,
		(select count(*) from transactions where project_id=p.id and day >= $2 and received_at >= $3),
		coalesce(o.lost,0)::bigint, coalesce(o.denied,0)::bigint, coalesce(o.ignored,0)::bigint,
		(select count(*) from spans where project_id=p.id and day >= $2 and received_at >= $3),
		coalesce(o.discarded_spans,0)::bigint,coalesce(o.refused_spans,0)::bigint,coalesce(o.filtered_spans,0)::bigint
	from `+identity.Projects(r.Context())+` p cross join lateral (
		select sum(discarded) as discarded, sum(refused) as refused, sum(filtered) as filtered,
			sum(discarded_transactions) as lost, sum(refused_transactions) as denied, sum(filtered_transactions) as ignored,
			sum(discarded_spans) as discarded_spans,sum(refused_spans) as refused_spans,sum(filtered_spans) as filtered_spans
		from ingestion_outcomes where project_id=p.id and bucket >= $3
	) o where p.organization_id=$1 order by 3 desc,p.slug`, identity.From(r.Context()).Organization.ID, start, start, partial)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[usage])
	if err != nil {
		return err
	}
	return httpapi.Write(w, 200, all)
}
