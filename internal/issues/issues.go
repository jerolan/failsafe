// Package issues shows the issues that the events of a project belong to.
package issues

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/issuefix"
	"github.com/jerolan/failsafe/internal/sourcelinks"
)

// Service reads issues and changes their status. The package events creates them.
type Service struct {
	db        *pgxpool.Pool
	publicURL string
	smtp      bool
}

// New returns the issue service.
func New(db *pgxpool.Pool, publicURL string, smtp bool) *Service {
	return &Service{db: db, publicURL: publicURL, smtp: smtp}
}

// Issue is a set of events linked by one or more fingerprints.
type Issue struct {
	ID         int64     `json:"id"`
	ShortID    string    `json:"shortId"`
	Title      string    `json:"title"`
	Culprit    string    `json:"culprit"`
	Level      string    `json:"level"`
	Status     string    `json:"status"`
	Project    Project   `json:"project"`
	EventCount int64     `json:"event_count"`
	FirstSeen  time.Time `json:"first_seen"`
	LastSeen   time.Time `json:"last_seen"`
	// RegressedAt is the time of the event that opened the resolved issue again.
	RegressedAt *time.Time `json:"regressed_at"`
	Moving      bool       `json:"moving,omitempty"`
	Stats       series     `json:"stats,omitempty"`
	Details     Resolution `json:"statusDetails"`
	NumComments int64      `json:"numComments"`
	AssignedTo  *assignee  `json:"assignedTo"`
	publicFix   Resolution
}

// Project is the project of an issue.
type Project struct {
	ID   int64  `json:"-"`
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// Register adds the routes of the private API.
func (s *Service) Register(mux httpapi.Registrar) {
	mux.Handle("GET /internal/feedback", httpapi.Handler(s.feedback))
	mux.Handle("GET /internal/issues/{issue}/feedback", httpapi.Handler(s.feedback))
	mux.Handle("GET /internal/issues/{issue}/comments", httpapi.Handler(s.comments))
	mux.Handle("POST /internal/issues/{issue}/comments", identity.Scoped(identity.WriteEvents, s.changeComment))
	mux.Handle("PUT /internal/issues/{issue}/comments/{comment}", identity.Scoped(identity.WriteEvents, s.changeComment))
	mux.Handle("DELETE /internal/issues/{issue}/comments/{comment}", identity.Scoped(identity.WriteEvents, s.changeComment))
	mux.Handle("GET /internal/assignees", httpapi.Handler(s.assignees))
	mux.Handle("GET /internal/issues", httpapi.Handler(s.list))
	mux.Handle("GET /internal/traces/{trace}", httpapi.Handler(s.trace))
	mux.Handle("GET /internal/performance/{slug}/{transaction}", httpapi.Handler(s.waterfall))
	mux.Handle("GET /internal/performance/findings", httpapi.Handler(s.findings))
	mux.Handle("GET /internal/logs", httpapi.Handler(s.logs))
	mux.Handle("GET /internal/logs/stats", httpapi.Handler(s.logStats))
	mux.Handle("GET /internal/performance", httpapi.Handler(s.performance))
	mux.Handle("GET /internal/usage", httpapi.Handler(s.usage))
	mux.Handle("PUT /internal/issues", identity.Scoped(identity.WriteEvents, s.bulk))
	mux.Handle("DELETE /internal/issues", identity.Scoped(identity.AdminEvents, s.bulk))
	mux.Handle("GET /internal/issues/{issue}/hashes", httpapi.Handler(s.hashes))
	mux.Handle("PUT /internal/issues/{issue}/hashes", identity.Scoped(identity.WriteEvents, s.split))
	mux.Handle("PATCH /internal/issues", identity.Scoped(identity.WriteEvents, s.change))
	mux.Handle("GET /internal/environments", httpapi.Handler(s.environments))
	mux.Handle("GET /internal/issues/{issue}", httpapi.Handler(s.get))
	mux.Handle("GET /internal/issues/{issue}/tags", httpapi.Handler(s.tags))
	mux.Handle("GET /internal/issues/{issue}/events", httpapi.Handler(s.timeline))
	mux.Handle("GET /internal/issues/{issue}/events/{event}", httpapi.Handler(s.event))
	mux.Handle("GET /internal/issues/{issue}/events/{event}/json", httpapi.Handler(s.event))
}

// An issue has no events if two different events with one ID arrived at the
// same time.
func selectIssues(ctx context.Context) string {
	return `
	select i.id, n.number, i.title, i.culprit, i.level, i.status, p.id, p.name, p.slug, i.event_count, i.first_seen, i.last_seen, i.regressed_at,
		exists(select from issue_moves where source=i.id or destination=i.id),
		coalesce(f.kind,''), case when f.kind='next' then coalesce((
			select r.version from release_projects rp join releases r on r.id=rp.release_id
			where rp.project_id=f.project_id and r.created_at>f.created_at
			order by r.created_at,r.id limit 1),'') else coalesce(f.version,'') end,
		(select count(*) from issue_comments where issue_id=i.id), ` + assignedTo + `
	from issues i join issue_numbers n on n.issue_id = i.id join ` + identity.Projects(ctx) + ` p on p.id = i.project_id
	left join issue_resolutions f on f.issue_id=i.id
	where p.organization_id = $1 and i.event_count > 0 `
}

func scan(row pgx.CollectableRow) (i Issue, err error) {
	var number int64
	var kind, version string
	err = row.Scan(&i.ID, &number, &i.Title, &i.Culprit, &i.Level, &i.Status, &i.Project.ID, &i.Project.Name, &i.Project.Slug, &i.EventCount, &i.FirstSeen, &i.LastSeen, &i.RegressedAt, &i.Moving, &kind, &version, &i.NumComments, &i.AssignedTo)
	// Sentry exposes a known release in the API. The issue page retains
	// the original choice even when that release is the semver anchor.
	if kind != "" {
		i.publicFix = Resolution{InRelease: version, InNextRelease: version == ""}
		i.Details = i.publicFix
		if kind != "release" {
			i.Details = Resolution{InNextRelease: true}
		}
	}
	i.ShortID = ShortID(i.Project.Slug, number)
	return i, err
}

// find returns the issue in the address, if it belongs to the organization of
// the member.
func (s *Service) find(r *http.Request) (Issue, error) {
	return s.lookup(r, r.PathValue("issue"))
}

func (s *Service) lookup(r *http.Request, key string) (Issue, error) {
	org := identity.From(r.Context()).Organization.ID
	id, err := strconv.ParseInt(key, 10, 64)
	var rows pgx.Rows
	if err == nil {
		rows, err = s.db.Query(r.Context(), selectIssues(r.Context())+"and i.id = coalesce((select redirected_to from issue_numbers where issue_id = $2), $2)", org, id)
	} else {
		slug, number := parseNumber(key)
		if number == 0 {
			return Issue{}, httpapi.ErrNotFound
		}
		rows, err = s.db.Query(r.Context(), selectIssues(r.Context())+byNumber, org, number, slug)
	}
	if err != nil {
		return Issue{}, err
	}
	issue, err := pgx.CollectExactlyOneRow(rows, scan)
	if errors.Is(err, pgx.ErrNoRows) {
		err = httpapi.ErrNotFound
	}
	return issue, err
}

func (s *Service) get(w http.ResponseWriter, r *http.Request) error {
	issue, err := s.find(r)
	if err != nil {
		return err
	}
	items := []Issue{issue}
	if err := s.trends(r, items); err != nil {
		return err
	}
	fixes, err := s.fixingCommits(r.Context(), issue.ID)
	if err != nil {
		return err
	}
	history, err := s.assignments(r.Context(), issue.ID)
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, struct {
		Issue
		Fixes   []fix              `json:"fixes,omitempty"`
		History []assignmentChange `json:"assignments"`
	}{items[0], fixes, history})
}

// maxChanges is how many issues one request can change.
const maxChanges = 1000

// change gives one status to all issues in the request.
func (s *Service) change(w http.ResponseWriter, r *http.Request) error {
	var input struct {
		IDs     []int64    `json:"ids"`
		Status  string     `json:"status"`
		Details Resolution `json:"statusDetails"`
	}
	if err := httpapi.Read(w, r, &input); err != nil {
		return err
	}
	if len(input.IDs) == 0 || len(input.IDs) > maxChanges {
		return httpapi.Invalid("ids", fmt.Sprintf("Select from 1 to %d issues", maxChanges))
	}
	if !slices.Contains(statuses, input.Status) {
		return httpapi.Invalid("status", "The status must be "+statusNames)
	}
	if err := s.update(r, input.IDs, &issueUpdate{Status: input.Status, Details: input.Details}); err != nil {
		return err
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

func (s *Service) update(r *http.Request, ids []int64, input *issueUpdate) error {
	project, err := s.projectFilter(r)
	if err != nil {
		return err
	}
	ctx := r.Context()
	org := identity.From(ctx).Organization.ID
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		if err := identity.LockAccess(ctx, tx, identity.WriteEvents); err != nil {
			return err
		}
		var fix *releaseFix
		if input.Details != (Resolution{}) {
			var err error
			fix, err = lockRelease(ctx, tx, ids, project, input.Status, &input.Details)
			if err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, lockForChange); err != nil {
			return err
		}
		// Drain writers before changing status or reading the old assignment.
		rows, err := tx.Query(ctx, `select i.id,i.project_id,
			$4::boolean and exists(select from issue_moves where source=i.id or destination=i.id)
			from issues i join `+identity.Projects(ctx)+` p on p.id=i.project_id
			where p.organization_id=$1 and i.id=any($2) and i.event_count>0 and ($3::bigint=0 or p.id=$3)
			order by i.id for no key update of i for share of p`, org, ids, project, input.Details.InNextRelease)
		if err != nil {
			return err
		}
		type match struct {
			ID, Project int64
			Moving      bool
		}
		found, err := pgx.CollectRows(rows, pgx.RowToStructByPos[match])
		if err != nil {
			return err
		}
		// Status-only requests historically skip missing IDs. Assignments
		// require the whole selection to match the picker's project grants.
		if len(found) == 0 || (input.Assign != nil && len(found) != len(ids)) {
			return httpapi.ErrNotFound
		}
		matched := make([]int64, len(found))
		for n, issue := range found {
			if issue.Moving {
				return busy
			}
			if fix != nil && issue.Project != fix.project {
				return httpapi.Invalid("ids", "Choose issues from one project to resolve in a release")
			}
			matched[n] = issue.ID
		}
		if fix != nil {
			_, err = tx.Exec(ctx, issuefix.Store, matched, fix.version, fix.created, fix.kind, fix.project)
		} else if input.Status != "" {
			_, err = tx.Exec(ctx, `
				with cleared as (
					delete from issue_resolutions where $2 = 'resolved'
						and issue_id in (select id from issues where id = any($1) and status = 'resolved')
				)
				update issues set status = $2, regressed_at = case status when $2 then regressed_at end
				where id = any($1)`, matched, input.Status)
		}
		if err == nil && input.Assign != nil {
			input.assigned, err = assign(ctx, tx, matched, input.Assign)
		}
		return err
	})
}

// event returns one event of an issue. The ID "latest" is the last event.
func (s *Service) event(w http.ResponseWriter, r *http.Request) error {
	issue, err := s.find(r)
	if err != nil {
		return err
	}
	var id *[16]byte
	if text := r.PathValue("event"); text != "latest" {
		value, err := hex.DecodeString(text)
		if err != nil || len(value) != 16 {
			return httpapi.ErrNotFound
		}
		id = (*[16]byte)(value)
	}
	position, data, originals, err := events.Find(r.Context(), s.db, issue.Project.ID, issue.ID, id)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	detail, err := events.ReadDetail(data, originals)
	if err != nil {
		return err
	}
	if strings.HasSuffix(strings.TrimSuffix(r.Pattern, "{$}"), "/json/") || strings.HasSuffix(r.Pattern, "/json") {
		return httpapi.Write(w, 200, eventJSON(issue, position, detail))
	}
	report, err := s.eventReport(r, issue, position.ID)
	if err != nil {
		return err
	}
	if strings.HasPrefix(r.URL.Path, "/api/") {
		result := publicEvent(issue, position.ID, position.ReceivedAt, detail)
		result["previousEventID"], result["nextEventID"] = position.Previous, position.Next
		result["userReport"] = nil
		if report != nil {
			result["userReport"] = report.public()
		}
		return httpapi.Write(w, 200, result)
	}
	if len(detail.Exceptions) > 0 {
		rules, err := sourcelinks.Load(r.Context(), s.db, issue.Project.ID, detail.Release)
		if err != nil {
			return err
		}
		if len(rules) > 0 {
			for _, exception := range detail.Exceptions {
				for i := range exception.Frames {
					frame := &exception.Frames[i]
					frame.SourceURL = sourceLink(rules, detail.Platform, detail.SDK, frame)
				}
			}
		}
	}
	changes, err := s.changes(r.Context(), issue.ID, detail)
	if err != nil {
		return err
	}
	suggestions, err := s.suspectAuthors(r.Context(), issue.ID, changes)
	if err != nil {
		return err
	}
	var trace string
	var transactions []traceLink
	if detail.TraceID != nil {
		trace = hex.EncodeToString(detail.TraceID[:])
		transactions, err = s.traceLinks(r, *detail.TraceID, false)
		if err != nil {
			return err
		}
	}
	return httpapi.Write(w, http.StatusOK, struct {
		events.Position
		events.Detail
		Report       *feedback   `json:"report"`
		Commits      []change    `json:"commits,omitempty"`
		Suggestions  []string    `json:"suggestedUsers,omitempty"`
		Trace        string      `json:"trace,omitempty"`
		Transactions []traceLink `json:"transactions,omitempty"`
	}{position, detail, report, changes, suggestions, trace, transactions})
}

// Page is one part of the list. The cursors are empty at its ends.
type Page struct {
	Direct   bool    `json:"direct,omitempty"`
	Issues   []Issue `json:"issues"`
	Previous string  `json:"previous"`
	Next     string  `json:"next"`
}

// list returns one page of the issues that match the address.
func (s *Service) list(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	page, err := s.page(r, q.Get("after"), q.Get("before"))
	if err != nil {
		return err
	}
	// Issues can leave a list. Nothing is left here, or the start is near.
	if q.Get("after") != "" && len(page.Issues) == 0 || q.Get("before") != "" && page.Previous == "" {
		if page, err = s.page(r, "", ""); err != nil {
			return err
		}
	}
	if err := s.trends(r, page.Issues); err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, page)
}

func (s *Service) page(r *http.Request, after, before string) (Page, error) {
	q := r.URL.Query()
	if _, n := parseNumber(q.Get("query")); n > 0 {
		i, err := s.lookup(r, q.Get("query"))
		if err == nil && (q.Get("project") == "" || q.Get("project") == i.Project.Slug) {
			return Page{Issues: []Issue{i}, Direct: true}, nil
		}
		if err != nil && !errors.Is(err, httpapi.ErrNotFound) {
			return Page{}, err
		}
	}
	sort, ok := orders[q.Get("sort")]
	if !ok {
		return Page{}, httpapi.Invalid("sort", "The sort order must be last_seen, first_seen, or events")
	}
	find := search{member: identity.From(r.Context()).ID, args: []any{identity.From(r.Context()).Organization.ID}}
	err := find.filter(q, time.Now())
	direction := "desc"
	switch {
	case err != nil:
	case after != "":
		err = find.page(sort, "<", after)
	case before != "":
		direction = "asc"
		err = find.page(sort, ">", before)
	}
	if err != nil {
		return Page{}, err
	}
	rows, err := s.db.Query(r.Context(), fmt.Sprintf("%s%s order by %s %s, i.id %s limit %d",
		selectIssues(r.Context()), find.where.String(), sort.column, direction, direction, pageSize+1), find.args...)
	if err != nil {
		return Page{}, err
	}
	all, err := pgx.CollectRows(rows, scan)
	if err != nil || len(all) == 0 {
		return Page{Issues: []Issue{}}, err
	}
	more := len(all) > pageSize
	all = all[:min(len(all), pageSize)]
	if before != "" {
		slices.Reverse(all)
	}
	page := Page{Issues: all}
	if after != "" || before != "" && more {
		page.Previous = sort.cursor(all[0])
	}
	if before != "" || more {
		page.Next = sort.cursor(all[len(all)-1])
	}
	return page, nil
}

// environments returns the names that events of the organization had.
func (s *Service) environments(w http.ResponseWriter, r *http.Request) error {
	project := r.URL.Query().Get("project")
	if !httpapi.IsText(project) {
		return httpapi.Write(w, http.StatusOK, []string{})
	}
	rows, err := s.db.Query(r.Context(), `
		select distinct e.name from project_environments e join `+identity.Projects(r.Context())+` p on p.id = e.project_id
		where not e.is_hidden and p.organization_id = $1 and ($2 = '' or p.slug = $2)
		order by 1 limit 1000`, identity.From(r.Context()).Organization.ID, project)
	if err != nil {
		return err
	}
	all, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, append([]string{}, all...))
}

func sourceLink(rules []sourcelinks.Rule, platform, sdk string, frame *events.Call) string {
	if !frame.InApp || frame.Line <= 0 {
		return ""
	}
	file := sourcelinks.FramePath(platform, sdk, frame.Module, frame.Package, frame.Path, frame.File)
	for _, rule := range rules {
		if link := rule.Link(file, frame.Line); link != "" {
			return link
		}
		if link := rule.Link(frame.Path, frame.Line); link != "" {
			return link
		}
	}
	return ""
}
