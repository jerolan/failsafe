package issues

import (
	"encoding/hex"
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
	Cursor      string `json:"cursor"`
	Project     string `json:"project"`
	Trace       string `json:"trace"`
	Time        string `json:"time"`
	Severity    int    `json:"severity"`
	Service     string `json:"service"`
	Environment string `json:"environment"`
	Body        string `json:"body"`
}

func (s *Service) logs(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	start, end, err := transactionInterval(q, time.Now())
	if err != nil {
		return err
	}
	trace := strings.ReplaceAll(q.Get("trace"), "-", "")
	if trace != "" {
		if _, err := hex.DecodeString(trace); err != nil || len(trace) != 32 {
			return httpapi.Invalid("trace", "Choose a trace ID")
		}
		if !q.Has("start") {
			start = time.Unix(0, 0)
		}
	}
	ns, id := int64(math.MaxInt64), int64(math.MaxInt64)
	if q.Has("cursor") {
		a, b, _ := strings.Cut(q.Get("cursor"), ":")
		ns, _ = strconv.ParseInt(a, 10, 64)
		id, _ = strconv.ParseInt(b, 10, 64)
		if ns <= 0 || id <= 0 {
			return httpapi.Invalid("cursor", "Choose a log position")
		}
	}
	level, ok := map[string]int{"": 0, "trace": 1, "debug": 5, "info": 9, "warn": 13, "error": 17, "fatal": 21}[q.Get("level")]
	if !ok {
		return httpapi.Invalid("level", "Choose a log level")
	}
	ctx := r.Context()
	rows, err := s.db.Query(ctx, `select l.event_ns||':'||l.id,p.name,coalesce(replace(l.trace::text,'-',''),''),
		l.event_ns::text,l.severity,l.service,l.environment,l.body from `+identity.Projects(ctx)+` p cross join lateral (
		select * from logs where project_id=p.id and ($3='' or environment=$3)
		and ($4::int=0 or severity between $4 and $4+3) and ($5='' or trace=nullif($5,'')::uuid)
		and event_ns >= $6 and event_ns < $7 and (event_ns,id)<($8,$9)
		order by event_ns desc,id desc limit 51) l
		where p.organization_id=$1 and ($2='' or p.slug=$2) order by l.event_ns desc,l.id desc limit 51`,
		identity.From(ctx).Organization.ID, q.Get("project"), q.Get("environment"), level, trace, start.UnixNano(), end.UnixNano(), ns, id)
	if err != nil {
		return err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[logRow])
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, items)
}
