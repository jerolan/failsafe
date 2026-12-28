package issues

import (
	"cmp"
	"encoding/hex"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgtype"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/httpapi"
)

type valueCount struct {
	Key   string `json:"key"`
	Name  string `json:"name"`
	Value string `json:"value"`
	Count int    `json:"count"`
}

type tagCount struct {
	Key    string       `json:"key"`
	Name   string       `json:"name"`
	Total  int          `json:"totalValues"`
	Unique int          `json:"uniqueValues"`
	Values []valueCount `json:"topValues"`
}

// The lifetime count on issues includes expired events. Count the denominator
// in the same snapshot as the tags, including events with no tags at all.
func (s *Service) tags(w http.ResponseWriter, r *http.Request) error {
	i, err := s.find(r)
	if err != nil {
		return err
	}
	rows, err := s.db.Query(r.Context(), `select search_tags, case when search_tags is null then data end
		from events where issue_id = $1`, i.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	key := r.URL.Query().Get("key")
	counts := map[events.Field]int{}
	// Bound the distinct strings and map entries retained for sorting and
	// JSON encoding. Never return a partial distribution as a complete one.
	remaining := 20 << 20
	var reader events.TagReader
	total := 0
	for rows.Next() {
		var fields []events.Field
		var data pgtype.DriverBytes
		if err := rows.Scan(&fields, &data); err != nil {
			return err
		}
		if data != nil {
			fields, err = reader.Read(r.Context(), data)
			if err != nil {
				return err
			}
		}
		total++
		for j, f := range fields {
			if (key == "" || f.Key == key) && !slices.Contains(fields[:j], f) {
				if counts[f] == 0 {
					remaining -= 160 + len(f.Key) + len(f.Value)
					if remaining < 0 {
						return httpapi.Fail(http.StatusUnprocessableEntity, "Too many distinct tag values to display together. Filter by a single tag key.")
					}
				}
				counts[f]++
			}
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	byKey := map[string]*tagCount{}
	for f, n := range counts {
		t := byKey[f.Key]
		if t == nil {
			t = &tagCount{Key: f.Key, Name: f.Key}
			byKey[f.Key] = t
		}
		t.Values = append(t.Values, valueCount{f.Key, f.Value, f.Value, n})
		t.Unique++
		t.Total += n
	}
	all := []tagCount{}
	for _, t := range byKey {
		slices.SortFunc(t.Values, func(a, b valueCount) int {
			return cmp.Or(b.Count-a.Count, cmp.Compare(a.Value, b.Value))
		})
		all = append(all, *t)
	}
	slices.SortFunc(all, func(a, b tagCount) int { return cmp.Compare(a.Key, b.Key) })
	if strings.HasPrefix(r.URL.Path, "/api/") {
		return httpapi.Write(w, 200, all)
	}
	return httpapi.Write(w, 200, map[string]any{"events": total, "tags": all})
}

type occurrence struct {
	ID       string         `json:"id"`
	Received time.Time      `json:"dateReceived"`
	Tags     []events.Field `json:"tags"`
}

func (e occurrence) cursor() string { return fmt.Sprintf("%d_%s", e.Received.UnixMicro(), e.ID) }

func (s *Service) timeline(w http.ResponseWriter, r *http.Request) error {
	i, err := s.find(r)
	if err != nil {
		return err
	}
	q := r.URL.Query()
	cursor, direction, op := q.Get("after"), "desc", "<"
	back := q.Get("before") != ""
	if back {
		cursor, direction, op = q.Get("before"), "asc", ">"
	}
	filter := search{args: []any{i.ID}}
	if cursor != "" {
		stamp, text, _ := strings.Cut(cursor, "_")
		us, err := strconv.ParseInt(stamp, 10, 64)
		id, decodeErr := hex.DecodeString(text)
		if err != nil || decodeErr != nil || len(id) != 16 || us < 0 || us > 253402300799999999 {
			return httpapi.Invalid("cursor", "Invalid event cursor")
		}
		filter.and("(received_at, event_id) "+op+" (%s, %s)", moment(us), [16]byte(id))
	}
	var wanted []events.Field
	for _, word := range split(q.Get("query")) {
		if word.key == "" || word.value == "" {
			return httpapi.Invalid("query", "Use a tag such as environment:production")
		}
		f := events.Field{Key: events.TagText(word.key), Value: events.TagText(word.value)}
		wanted = append(wanted, f)
		if f.Key == "has" {
			f = events.Field{Key: f.Value}
			filter.and("search_tags is null or search_tags @> %s::jsonb", []map[string]string{{"key": f.Key}})
		} else {
			filter.and("search_tags is null or search_tags @> %s::jsonb", []events.Field{f})
		}
	}
	// Stream through older rows until a full page matches. New rows are
	// filtered in PostgreSQL before the compressed event crosses the wire.
	public := strings.HasPrefix(r.URL.Path, "/api/")
	columns := "case when search_tags is null then data end, null::bytea"
	if public {
		columns = "data, originals"
	}
	prefix := `select replace(event_id::text, '-', ''), received_at, search_tags, ` + columns + ` from events where issue_id = $1` + filter.where.String()
	base := len(filter.args)
	orderBy := " order by received_at " + direction + ", event_id " + direction
	query := prefix + orderBy
	// Bound each database read even when old rows require filtering in Go.
	all := []occurrence{}
	out := []map[string]any{}
	more := false
	var reader events.TagReader
	limit := pageSize + 1
	for {
		rows, err := s.db.Query(r.Context(), query+fmt.Sprintf(" limit %d", limit), filter.args...)
		if err != nil {
			return err
		}
		read := 0
		var last occurrence
		for rows.Next() {
			read++
			var e occurrence
			var data, originals pgtype.DriverBytes
			if err := rows.Scan(&e.ID, &e.Received, &e.Tags, &data, &originals); err != nil {
				rows.Close()
				return err
			}
			last = e
			if e.Tags == nil {
				e.Tags, err = reader.Read(r.Context(), data)
				if err != nil {
					rows.Close()
					return err
				}
				if !matches(e.Tags, wanted) {
					continue
				}
			}
			if len(all) == pageSize {
				more = true
				break
			}
			all = append(all, e)
			if public {
				d, err := events.StoredDetail(r.Context(), data, originals)
				if err != nil {
					rows.Close()
					return err
				}
				out = append(out, publicEvent(i, e.ID, e.Received, d))
			}
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return err
		}
		if more || read < limit {
			break
		}
		limit = min(512, limit*4)
		id, _ := hex.DecodeString(last.ID)
		// Continue from the last scanned row, not the last match.
		filter.args = append(filter.args[:base], last.Received, [16]byte(id))
		query = prefix + fmt.Sprintf(" and (received_at, event_id) %s ($%d, $%d)", op, base+1, base+2) + orderBy
	}
	if back {
		slices.Reverse(all)
		slices.Reverse(out)
	}
	previous, next := "", ""
	if len(all) > 0 {
		if back && more || !back && cursor != "" {
			previous = all[0].cursor()
		}
		if !back && more || back {
			next = all[len(all)-1].cursor()
		}
	}
	if public {
		for key, value := range map[string]string{"after": next, "before": previous} {
			if value != "" {
				q.Del("after")
				q.Del("before")
				q.Set(key, value)
				rel := map[string]string{"after": "next", "before": "previous"}[key]
				w.Header().Add("Link", fmt.Sprintf(`<%s?%s>; rel="%s"; results="true"; cursor="%s"`, r.URL.EscapedPath(), q.Encode(), rel, value))
			}
		}
		return httpapi.Write(w, 200, out)
	}
	return httpapi.Write(w, 200, map[string]any{"events": all, "previous": previous, "next": next})
}

func matches(tags, wanted []events.Field) bool {
	for _, f := range wanted {
		if !slices.Contains(tags, f) && !(f.Key == "has" && slices.ContainsFunc(tags, func(t events.Field) bool { return t.Key == f.Value })) {
			return false
		}
	}
	return true
}
