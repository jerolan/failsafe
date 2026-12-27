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
	rows, err := s.db.Query(r.Context(), `select data
		from events where issue_id = $1`, i.ID)
	if err != nil {
		return err
	}
	defer rows.Close()
	key := r.URL.Query().Get("key")
	counts := map[events.Field]int{}
	total := 0
	var reader events.TagReader
	for rows.Next() {
		var data pgtype.DriverBytes
		if err := rows.Scan(&data); err != nil {
			return err
		}
		fields, err := reader.Read(data)
		if err != nil {
			return err
		}
		total++
		// The event reader already resolves duplicate keys, as on the page.
		for _, f := range fields {
			if key == "" || f.Key == key {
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
	}
	// Read only a page when unfiltered. For sparse matches advance in larger
	// batches, preserving the same index prefix on every daily partition.
	public := strings.HasPrefix(r.URL.Path, "/api/")
	columns := "data, null::bytea"
	if public {
		columns = "data, originals"
	}
	prefix := `select event_id, received_at, ` + columns + ` from events where issue_id = $1`
	orderBy := " order by received_at " + direction + ", event_id " + direction
	all := []occurrence{}
	out := []map[string]any{}
	more := false
	var reader events.TagReader
	limit := pageSize + 1
	for {
		query := prefix + filter.where.String() + orderBy + fmt.Sprintf(" limit %d", limit)
		rows, err := s.db.Query(r.Context(), query, filter.args...)
		if err != nil {
			return err
		}
		read := 0
		var id [16]byte
		var received time.Time
		for rows.Next() {
			read++
			var data, originals pgtype.DriverBytes
			if err := rows.Scan(&id, &received, &data, &originals); err != nil {
				rows.Close()
				return err
			}
			tags, err := reader.Read(data)
			if err != nil {
				rows.Close()
				return err
			}
			if !matches(tags, wanted) {
				continue
			}
			if len(all) == pageSize {
				more = true
				break
			}
			e := occurrence{hex.EncodeToString(id[:]), received, tags}
			all = append(all, e)
			if public {
				d, err := events.StoredDetail(data, originals)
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
		// Continue from the last scanned row, not the last match.
		filter = search{args: []any{i.ID}}
		filter.and("(received_at, event_id) "+op+" (%s, %s)", received, id)
		limit = min(1024, limit*4)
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
		if !slices.ContainsFunc(tags, func(t events.Field) bool {
			if t == f || f.Key == "has" && t.Key == f.Value {
				return true
			}
			key := events.TagText(t.Key)
			return key == f.Key && events.TagText(t.Value) == f.Value || f.Key == "has" && key == f.Value
		}) {
			return false
		}
	}
	return true
}
