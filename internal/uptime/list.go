package uptime

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
)

type cursor struct {
	Sort string
	Key  string
	ID   int64
	Back bool
}

type pageRow struct {
	Key  string
	ID   int64
	Item json.RawMessage
}

// The boundary is a value, never a row lookup. A removed monitor or a revoked
// grant cannot make the cursor disclose anything about the previous page.
func list(w http.ResponseWriter, r *http.Request, tx pgx.Tx, org int64, query string) (json.RawMessage, error) {
	q := r.URL.Query()
	sort := q.Get("sort")
	if sort == "" {
		sort = "-created"
	}
	key := map[string]string{
		"created": `to_char(m.created at time zone 'UTC','YYYYMMDDHH24MISSUS')`,
		"name":    `m.config->>'name'`,
		"project": `coalesce(p.name,'')`,
		"status":  `case m.is_up when false then '0' when true then '2' else '1' end`,
	}[strings.TrimPrefix(sort, "-")]
	if key == "" {
		return nil, httpapi.Invalid("sort", "Unknown sort field")
	}
	limit := 50
	if q.Has("limit") || q.Has("per_page") {
		value := q.Get("limit")
		if value == "" {
			value = q.Get("per_page")
		}
		var err error
		limit, err = strconv.Atoi(value)
		if err != nil || limit < 1 || limit > 100 {
			return nil, httpapi.Invalid("limit", "Choose a page size from 1 to 100")
		}
	}
	var edge cursor
	if raw := q.Get("cursor"); raw != "" {
		data, err := base64.RawURLEncoding.DecodeString(raw)
		if err != nil || len(data) > 8192 || json.Unmarshal(data, &edge) != nil || edge.Sort != sort || edge.ID <= 0 || !httpapi.IsText(edge.Key) {
			return nil, httpapi.Invalid("cursor", "Invalid monitor cursor")
		}
	}
	cmp, direction := ">", " asc"
	if strings.HasPrefix(sort, "-") != edge.Back {
		cmp, direction = "<", " desc"
	}
	// GlitchTip reverses the embedded ID for annotated fields. Creation
	// time uses an independent ascending ID even for newest first.
	tie, boundary := "m.id", "$4::bigint"
	if sort == "-created" {
		tie, boundary = "-m.id", "-$4::bigint"
	}
	statement := `select ` + key + `,m.id,` + strings.TrimPrefix(query, "select ")
	args := []any{org, limit + 1}
	if edge.ID != 0 {
		statement += ` and (` + key + `,` + tie + `)` + cmp + `($3::text,` + boundary + `)`
		args = append(args, edge.Key, edge.ID)
	}
	statement += ` order by 1` + direction + `,` + tie + direction + ` limit $2`
	rows, err := tx.Query(r.Context(), statement, args...)
	if err != nil {
		return nil, err
	}
	page, err := pgx.CollectRows(rows, pgx.RowToStructByPos[pageRow])
	if err != nil {
		return nil, err
	}
	previous, next := edge.ID != 0, len(page) > limit
	page = page[:min(limit, len(page))]
	if edge.Back {
		previous, next = next, previous
		slices.Reverse(page)
	}
	links := []string{}
	link := func(rel string, available bool, index int) string {
		values := r.URL.Query()
		values.Del("cursor")
		var token string
		if available && len(page) > 0 {
			row := page[index]
			data, _ := json.Marshal(cursor{sort, row.Key, row.ID, rel == "previous"})
			token = base64.RawURLEncoding.EncodeToString(data)
			values.Set("cursor", token)
		}
		links = append(links, fmt.Sprintf(`<%s?%s>; rel="%s"; results="%t"; cursor="%s"`, r.URL.EscapedPath(), values.Encode(), rel, token != "", token))
		return token
	}
	prev := link("previous", previous, 0)
	after := link("next", next, len(page)-1)
	w.Header().Set("Link", strings.Join(links, ", "))
	items := make([]json.RawMessage, len(page))
	for i, row := range page {
		items[i] = row.Item
	}
	if r.PathValue("org") == "" && q.Get("pageInfo") == "1" {
		return json.Marshal(map[string]any{"items": items, "previous": prev, "next": after})
	}
	return json.Marshal(items)
}
