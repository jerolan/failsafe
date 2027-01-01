package issues

import (
	"context"
	"net/http"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type logPoint struct {
	Bucket int64 `json:"bucket"`
	Level  int   `json:"level"`
	Count  int64 `json:"count"`
}

// UTC-aligned buckets stay fixed as the scan moves backwards. Leave room for
// clipped buckets on both ends, including very long custom intervals.
func logStep(span int64) int64 {
	for _, minutes := range []int64{1, 5, 10, 30, 60, 180, 360, 720, 1440} {
		step := minutes * int64(time.Minute)
		if span <= 180*step {
			return step
		}
	}
	return (span/(180*int64(24*time.Hour)) + 1) * int64(24*time.Hour)
}

func (s *Service) logStats(w http.ResponseWriter, r *http.Request) error {
	q, err := logParams(r)
	if err != nil {
		return err
	}
	public := r.PathValue("org") != ""
	if public {
		for _, key := range []string{"cursor", "trace", "traceId", "host", "query"} {
			q.Del(key)
		}
		for _, id := range q["project"] {
			if _, err := strconv.ParseInt(id, 10, 64); err != nil {
				return httpapi.Invalid("project", "Choose project IDs")
			}
		}
	}
	pos, err := logRange(q, "")
	if err != nil {
		return err
	}
	step := logStep(pos.Until - pos.Start)
	lower := max(pos.Start, pos.End-int64(24*time.Hour))
	budget := 400 * time.Millisecond
	if public {
		// The public protocol has no continuation. Never return partial totals.
		step = int64(time.Hour)
		lower = max(pos.Start, pos.End-int64(90*24*time.Hour))
		budget = 800 * time.Millisecond
	}
	ctx, cancel := context.WithTimeout(r.Context(), 900*time.Millisecond)
	defer cancel()
	a := logArgs{identity.From(ctx).Organization.ID, lower, pos.End, step}
	project, filters, err := a.logFilters(q, public, public)
	if err != nil {
		return err
	}
	var points []logPoint
	var cold bool
	read := func(ctx context.Context, tx pgx.Tx) error {
		if q.Get("query") != "" {
			var err error
			cold, err = archivedRange(ctx, tx, lower, pos.End)
			if err != nil || cold {
				return err
			}
		}
		rows, err := tx.Query(ctx, `select event_ns/$4::bigint, (severity-1)/4, count(*)
			from logs where event_ns >= $2 and event_ns < $3 and project_id in
			(select p.id from `+identity.Projects(ctx)+` p where p.organization_id=$1`+project+`)`+filters+`
			group by 1,2 order by 1,2`, a...)
		if err != nil {
			return err
		}
		points, err = pgx.CollectRows(rows, pgx.RowToStructByPos[logPoint])
		return err
	}
	err = s.logRead(ctx, budget, read)
	if !public && err == logTimeout && pos.End-lower > int64(time.Hour) {
		lower = pos.End - (pos.End-lower)/8
		a[1] = lower
		err = s.logRead(ctx, budget, read)
	}
	if err != nil {
		return err
	}
	if cold {
		points, err = s.blockStats(ctx, q, pos, lower, step)
		if err != nil {
			return err
		}
	}
	if public {
		return writeLogHours(w, points)
	}
	var next string
	if lower > pos.Start {
		pos.End = lower
		next = pos.encode()
	}
	// A slice can split a bucket. Only reveal it once both parts are counted.
	first := lower / step
	if lower > pos.Start && lower%step != 0 {
		first++
	}
	return httpapi.Write(w, 200, map[string]any{
		"points": points, "next": next, "first": first, "step": step / int64(time.Millisecond),
		"begin": pos.Start / step, "last": (pos.Until - 1) / step,
	})
}

func writeLogHours(w http.ResponseWriter, points []logPoint) error {
	type series struct {
		Name string  `json:"name"`
		Data []int64 `json:"data"`
	}
	hours := []time.Time{}
	values := make([][]int64, len(logLevels))
	var previous int64 = -1
	for _, p := range points {
		if p.Bucket != previous {
			hours = append(hours, time.Unix(p.Bucket*3600, 0).UTC())
			previous = p.Bucket
		}
		if values[p.Level] == nil {
			values[p.Level] = make([]int64, len(points))
		}
		values[p.Level][len(hours)-1] = p.Count
	}
	out := []series{}
	for level, data := range values {
		if data != nil {
			out = append(out, series{logLevels[level], data[:len(hours)]})
		}
	}
	return httpapi.Write(w, 200, map[string]any{"intervals": hours, "series": out})
}
