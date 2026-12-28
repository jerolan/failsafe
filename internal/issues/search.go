package issues

import (
	"encoding/hex"
	"fmt"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/httpapi"
)

const pageSize = 50

var statuses = []string{"unresolved", "resolved", "ignored"}

const statusNames = "unresolved, resolved, or ignored"

var periods = map[string]time.Duration{
	"1h": time.Hour, "24h": 24 * time.Hour, "7d": 7 * 24 * time.Hour, "14d": 14 * 24 * time.Hour, "30d": 30 * 24 * time.Hour, "90d": 90 * 24 * time.Hour,
}

// order is one way to sort the list. The largest value is first.
type order struct {
	column string
	value  func(Issue) int64
	// read makes a value for PostgreSQL from the number in a cursor.
	read func(int64) any
}

func moment(value int64) any { return time.UnixMicro(value) }

var orders = map[string]order{
	"":           {"i.last_seen", func(i Issue) int64 { return i.LastSeen.UnixMicro() }, moment},
	"last_seen":  {"i.last_seen", func(i Issue) int64 { return i.LastSeen.UnixMicro() }, moment},
	"first_seen": {"i.first_seen", func(i Issue) int64 { return i.FirstSeen.UnixMicro() }, moment},
	"events":     {"i.event_count", func(i Issue) int64 { return i.EventCount }, func(value int64) any { return value }},
}

// search is a query that grows with each filter.
type search struct {
	where  strings.Builder
	args   []any
	member int64
}

// and adds a condition. Each %s in it is one of the arguments.
func (s *search) and(condition string, args ...any) {
	s.where.WriteString(" and (" + s.place(condition, args...) + ")")
}

func (s *search) place(condition string, args ...any) string {
	places := make([]any, len(args))
	for i, arg := range args {
		s.args = append(s.args, arg)
		places[i] = "$" + strconv.Itoa(len(s.args))
	}
	return fmt.Sprintf(condition, places...)
}

// filter reads the address of the list.
func (s *search) filter(q url.Values, now time.Time) error {
	if project := q.Get("project"); project != "" {
		s.and("p.slug = %s", events.TagText(project))
	}
	if environment := q.Get("environment"); environment != "" {
		s.and(hasTag, "environment", events.TagText(environment))
	}
	switch status := q.Get("status"); {
	case status == "":
		s.and("i.status = 'unresolved'")
	case slices.Contains(statuses, status):
		s.and("i.status = %s", status)
	case status != "all":
		return httpapi.Invalid("status", "The status must be all, "+statusNames)
	}
	if period := q.Get("period"); period != "" {
		length, ok := periods[period]
		if !ok {
			return httpapi.Invalid("period", "The period must be 1h, 24h, 7d, 14d, 30d, or 90d")
		}
		s.and("i.last_seen >= %s", now.Add(-length))
	}
	if err := s.days(q.Get("start"), q.Get("end")); err != nil {
		return err
	}
	if value := q.Get("assigned"); value != "" {
		s.assignment(events.TagText(value))
	}
	for _, word := range split(q.Get("query")) {
		s.word(word)
	}
	return nil
}

// days keeps the issues that have an event between two UTC days, including
// both days. One of them can be empty.
func (s *search) days(start, end string) error {
	if start == "" && end == "" {
		return nil
	}
	from, to := time.Unix(0, 0).UTC(), time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC)
	var err error
	if start != "" {
		if from, err = time.Parse(time.DateOnly, start); err != nil {
			return httpapi.Invalid("start", "The start must be a date such as 2026-01-31")
		}
	}
	if end != "" {
		if to, err = time.Parse(time.DateOnly, end); err != nil {
			return httpapi.Invalid("end", "The end must be a date such as 2026-01-31")
		}
		to = to.AddDate(0, 0, 1)
	}
	s.and("i.last_seen >= %s and i.first_seen < %s", from, to)
	s.and("exists (select from events e where e.issue_id = i.id and e.received_at >= %s and e.received_at < %s)", from, to)
	return nil
}

const hasTag = "i.id in (select issue_id from issue_tags where key = %s and value = %s)"

func (s *search) assignment(value string) {
	switch value {
	case "none":
		s.and("not exists (select from issue_assignments a where a.issue_id=i.id)")
	case "me":
		s.and("i.id in (select issue_id from issue_assignments where member_id=%s)", s.member)
	case "my_teams":
		s.and("i.id in (select issue_id from issue_assignments join team_members tm using(team_id) where tm.member_id=%s)", s.member)
	default:
		if slug, ok := strings.CutPrefix(value, "#"); ok {
			s.and("i.id in (select issue_id from issue_assignments a join teams t on t.id=a.team_id where t.organization_id=$1 and t.slug=%s)", slug)
		} else {
			s.and("i.id in (select issue_id from issue_assignments a join members m on m.id=a.member_id join users u on u.id=m.user_id where m.organization_id=$1 and lower(u.email)=%s)", strings.ToLower(value))
		}
	}
}

// word keeps the issues that have the text. A word such as release:1.0 is also
// a tag, but text from an error can have a colon too.
func (s *search) word(w word) {
	if w.key == "assigned" && w.value != "" {
		s.assignment(w.value)
		return
	}
	if w.key == "is" && (w.value == "unassigned" || w.value == "assigned") {
		if w.value == "assigned" {
			s.and("exists (select from issue_assignments a where a.issue_id=i.id)")
		} else {
			s.assignment("none")
		}
		return
	}
	text := strings.ToLower(strings.Join(strings.Fields(w.text), " "))
	if text == "" {
		return
	}
	either := []string{s.place("strpos(i.search, %s) > 0", text)}
	if key, value := events.TagText(w.key), events.TagText(w.value); key != "" && value != "" {
		either = append(either, s.place(hasTag, key, value))
		switch key {
		case "level":
			either = append(either, s.place("i.level = %s", strings.ToLower(value)))
		case "has":
			either = append(either, s.place("i.id in (select issue_id from issue_tags where key = %s)", value))
		}
	}
	if id, err := hex.DecodeString(strings.ReplaceAll(text, "-", "")); err == nil && len(id) == 16 {
		either = append(either, s.place("exists (select from events e where e.project_id = i.project_id and e.event_id = %s and e.issue_id = i.id)", [16]byte(id)))
	}
	s.where.WriteString(" and (" + strings.Join(either, " or ") + ")")
}

// word is one part of the search text.
type word struct{ text, key, value string }

// split separates the search text at its spaces. Quotes keep spaces together,
// also in tags: "payment card":"visa gold". Between quotes, \" is a quote.
func split(query string) []word {
	var words []word
	var text strings.Builder
	quoted, colon := false, -1
	end := func() {
		if w := (word{text: text.String()}); w.text != "" {
			if colon >= 0 {
				w.key, w.value = w.text[:colon], w.text[colon+1:]
			}
			words = append(words, w)
		}
		text.Reset()
		colon = -1
	}
	// PostgreSQL does not accept these characters.
	query = strings.ReplaceAll(strings.ToValidUTF8(query, ""), "\x00", "")
	escaped := false
	for i, r := range query {
		switch {
		case escaped:
			escaped = false
		case quoted && strings.HasPrefix(query[i:], `\"`):
			escaped = true
			continue
		case r == '"':
			quoted = !quoted
			continue
		case !quoted && strings.ContainsRune(" \t\r\n", r):
			end()
			continue
		case !quoted && r == ':' && colon < 0:
			colon = text.Len()
		}
		text.WriteRune(r)
	}
	end()
	return words
}

// cursor is the place of an issue in a sorted list. New events can move other
// issues, but the place stays the same.
func (o order) cursor(i Issue) string { return fmt.Sprintf("%d_%d", o.value(i), i.ID) }

func (s *search) page(o order, comparison, cursor string) error {
	first, last, _ := strings.Cut(cursor, "_")
	value, err := strconv.ParseInt(first, 10, 64)
	id, err2 := strconv.ParseInt(last, 10, 64)
	if err != nil || err2 != nil {
		return httpapi.Fail(400, "The address of this page is not correct")
	}
	s.and("("+o.column+", i.id) "+comparison+" (%s, %s)", o.read(value), id)
	return nil
}
