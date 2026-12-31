package issues

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/jerolan/failsafe/internal/httpapi"
)

func logParams(r *http.Request) (url.Values, error) {
	invalid := httpapi.Invalid("query", "Use at most 16 KiB of filters and 2048 bytes per value")
	if len(r.URL.RawQuery) > 16<<10 {
		return nil, invalid
	}
	q, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return nil, invalid
	}
	for k, values := range q {
		if len(k) > 64 || !httpapi.IsText(k) {
			return nil, invalid
		}
		for _, value := range values {
			if len(value) > 2048 || !httpapi.IsText(value) {
				return nil, invalid
			}
		}
	}
	return q, nil
}

// End moves only after finishing a slice. Until is the original upper bound.
type logPosition struct {
	Start, End, Until, NS, ID int64
}

func (pos logPosition) encode() string {
	data, _ := json.Marshal(pos)
	return base64.RawURLEncoding.EncodeToString(data)
}

func logRange(q url.Values, detail string) (logPosition, error) {
	var pos logPosition
	if detail != "" {
		x := strings.ReplaceAll(detail, "-", "")
		if len(x) != 32 {
			return pos, httpapi.ErrNotFound
		}
		pos.Start, _ = strconv.ParseInt(x[:16], 16, 64)
		pos.ID, _ = strconv.ParseInt(x[16:], 16, 64)
		if pos.Start <= 0 || pos.Start == math.MaxInt64 || pos.ID <= 0 {
			return pos, httpapi.ErrNotFound
		}
		pos.End = pos.Start + 1
		pos.Until = pos.End
		pos.NS = pos.End
		return pos, nil
	}
	if q.Has("cursor") {
		data, err := base64.RawURLEncoding.DecodeString(q.Get("cursor"))
		if err != nil || json.Unmarshal(data, &pos) != nil || pos.Start < 0 || pos.Start >= pos.End || pos.End > pos.Until || pos.ID <= 0 || pos.NS <= 0 {
			return pos, httpapi.Invalid("cursor", "Choose a log position")
		}
		return pos, nil
	}
	now := time.Now()
	if !q.Has("start") {
		q.Set("start", "now-7d")
	}
	start, end, err := transactionInterval(q, now)
	if err != nil {
		return pos, err
	}
	if start.Before(time.Unix(0, 0)) || end.After(time.Unix(0, math.MaxInt64)) {
		return pos, httpapi.Invalid("start", "Choose a log interval between 1970 and April 2262")
	}
	return logPosition{start.UnixNano(), end.UnixNano(), end.UnixNano(), math.MaxInt64, math.MaxInt64}, nil
}

func (s *Service) logLinks(w http.ResponseWriter, r *http.Request, q url.Values, next string, hits int, partial bool) {
	w.Header().Set("X-Hits", strconv.Itoa(hits))
	w.Header().Set("X-Max-Hits", "1000")
	if partial {
		w.Header().Set("X-Hits-Scope", "slice")
	}
	q.Del("cursor")
	base := s.publicURL + r.URL.EscapedPath() + "?"
	previous := `<` + base + q.Encode() + `>; rel="previous"; results="false"`
	if next != "" {
		q.Set("cursor", next)
	}
	w.Header().Set("Link", fmt.Sprintf(`%s, <%s%s>; rel="next"; results="%t"; cursor="%s"`, previous, base, q.Encode(), next != "", next))
}

var logTimeout = httpapi.Fail(503, "Log search timed out. Choose a shorter interval or a single project.")

// Bound the whole request as well as each statement. SET LOCAL must never
// affect the next borrower of this pooled connection.
func (s *Service) logRead(ctx context.Context, budget time.Duration, read func(context.Context, pgx.Tx) error) error {
	ctx, cancel := context.WithTimeout(ctx, budget+50*time.Millisecond)
	defer cancel()
	err := pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		// A generic plan cannot use the event-time distribution of each day.
		// It can scan every partition even for a narrow slice.
		if _, err := tx.Exec(ctx, `set local statement_timeout='`+budget.String()+`'; set local plan_cache_mode=force_custom_plan`); err != nil {
			return err
		}
		return read(ctx, tx)
	})
	var pgErr *pgconn.PgError
	if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.As(err, &pgErr) && pgErr.Code == "57014" {
		return logTimeout
	}
	return err
}
