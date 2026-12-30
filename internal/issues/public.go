package issues

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

func (s *Service) RegisterPublic(mux httpapi.Registrar, auth *identity.Service) {
	get := func(path string, h httpapi.Handler) {
		auth.Public(mux, "GET /api/0/"+path, identity.ReadEvents, h)
	}
	for _, base := range []string{"issues/{issue}/", "organizations/{org}/issues/{issue}/"} {
		get(base, s.publicIssue)
		get(base+"commits/", s.commits)
		get(base+"user-reports/", s.feedback)
		for _, suffix := range []string{"notes/", "comments/"} {
			path := "/api/0/" + base + suffix
			auth.Public(mux, "GET "+path, identity.ReadEvents, s.comments)
			auth.Public(mux, "POST "+path, identity.WriteEvents, s.changeComment)
			auth.Public(mux, "PUT "+path+"{comment}/", identity.WriteEvents, s.changeComment)
			auth.Public(mux, "DELETE "+path+"{comment}/", identity.WriteEvents, s.changeComment)
		}
		get(base+"tags/", s.tags)
		get(base+"events/", s.timeline)
		get(base+"events/{event}/", s.event)
	}
	get("organizations/{org}/issues/{issue}/events/{event}/json/", s.event)
	get("organizations/{org}/shortids/{issue}/", s.publicIssue)
	get("organizations/{org}/issues/", s.publicList)
	get("organizations/{org}/transaction-groups/", s.transactionGroups)
	get("organizations/{org}/transaction-groups/{group}/", s.transactionGroups)
	get("organizations/{org}/transaction-groups/{group}/trend/", s.durationTrend)
	get("organizations/{org}/transaction-groups/{group}/spans/", s.slowQueries)
}

func (s *Service) group(r *http.Request, i Issue) map[string]any {
	link := fmt.Sprintf("%s/organizations/%s/issues/%d", s.publicURL, identity.From(r.Context()).Organization.Slug, i.ID)
	return map[string]any{"id": fmt.Sprint(i.ID), "permalink": link, "shortId": i.ShortID, "title": i.Title, "culprit": i.Culprit,
		"assignedTo": i.AssignedTo, "level": i.Level, "status": i.Status, "statusDetails": i.publicFix, "firstSeen": i.FirstSeen, "lastSeen": i.LastSeen, "count": fmt.Sprint(i.EventCount), "numComments": i.NumComments,
		"project": map[string]any{"id": fmt.Sprint(i.Project.ID), "name": i.Project.Name, "slug": i.Project.Slug}}
}

func (s *Service) publicIssue(w http.ResponseWriter, r *http.Request) error {
	i, err := s.find(r)
	if err != nil {
		return err
	}
	if strings.Contains(r.Pattern, "/shortids/") {
		if _, n := parseNumber(r.PathValue("issue")); n == 0 {
			return httpapi.ErrNotFound
		}
		return httpapi.Write(w, 200, map[string]any{"organizationSlug": identity.From(r.Context()).Organization.Slug,
			"projectSlug": i.Project.Slug, "groupId": fmt.Sprint(i.ID), "group": s.group(r, i), "shortId": i.ShortID})
	}
	var count int64
	if err := s.db.QueryRow(r.Context(), `select count(*) from feedback f where `+onIssue, i.Project.ID, i.ID).Scan(&count); err != nil {
		return err
	}
	result := s.group(r, i)
	result["userReportCount"] = count
	return httpapi.Write(w, 200, result)
}

func (s *Service) publicList(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	p, err := s.page(r, q.Get("after"), q.Get("before"))
	if err != nil {
		return err
	}
	if err := s.trends(r, p.Issues); err != nil {
		return err
	}
	if p.Direct {
		w.Header().Set("X-Sentry-Direct-Hit", "1")
	}
	all := []map[string]any{}
	for _, i := range p.Issues {
		item := s.group(r, i)
		item["stats"] = i.Stats
		all = append(all, item)
	}
	return httpapi.Write(w, 200, all)
}

func publicEvent(i Issue, id string, received time.Time, d events.Detail) map[string]any {
	created := received
	if d.Timestamp != nil {
		created = *d.Timestamp
	}
	entries := []any{}
	kind := "default"
	if len(d.Exceptions) > 0 {
		kind = "error"
		entries = append(entries, map[string]any{"type": "exception", "data": exceptions(d, true)})
	}
	if len(d.Breadcrumbs) > 0 {
		entries = append(entries, map[string]any{"type": "breadcrumbs", "data": breadcrumbs(d)})
	}
	if d.Request != nil {
		entries = append(entries, map[string]any{"type": "request", "data": request(d.Request, "query", "inferredContentType")})
	}
	if d.Message != "" {
		entries = append(entries, map[string]any{"type": "message", "data": map[string]string{"formatted": d.Message}})
	}
	return map[string]any{"id": id, "eventID": id, "projectID": i.Project.ID, "groupID": fmt.Sprint(i.ID),
		"dateCreated": created, "dateReceived": received, "type": kind, "platform": d.Platform, "message": d.Message,
		"tags": append([]events.Field{}, d.Tags...), "entries": entries, "metadata": map[string]string{}, "level": d.Level,
		"title": d.Title, "contexts": contexts(d), "context": fields(d.Extra), "sdk": fields(d.Library),
		"dist": orNull(d.Dist), "culprit": d.Culprit, "packages": fields(d.Packages), "user": fields(d.User)}
}

func orNull(text string) any {
	if text == "" {
		return nil
	}
	return text
}

func fields(list []events.Field) map[string]any {
	m := map[string]any{}
	for _, f := range list {
		m[f.Key] = f.JSON()
	}
	return m
}

// Only expose fields already available on the event page. In particular, do
// not serve the compressed SDK envelope or arbitrary top-level attributes.
func eventJSON(i Issue, p events.Position, d events.Detail) map[string]any {
	created := p.ReceivedAt
	if d.Timestamp != nil {
		created = *d.Timestamp
	}
	kind := "default"
	if len(d.Exceptions) > 0 {
		kind = "error"
	}
	all := map[string]any{"event_id": p.ID, "project": i.Project.ID, "timestamp": float64(created.UnixMicro()) / 1e6,
		"datetime": created, "platform": d.Platform, "level": d.Level, "message": d.Message, "tags": fields(d.Tags),
		"type": kind, "title": d.Title, "culprit": d.Culprit, "hashes": []string{},
		"contexts": contexts(d), "modules": fields(d.Packages), "extra": fields(d.Extra), "user": fields(d.User),
		"sdk": fields(d.Library), "exception": exceptions(d, false), "breadcrumbs": breadcrumbs(d)}
	// GlitchTip leaves out what the event does not have.
	for key, value := range map[string]string{"environment": d.Environment, "transaction": d.Transaction, "release": d.Release, "dist": d.Dist} {
		if value != "" {
			all[key] = value
		}
	}
	if d.Request != nil {
		all["request"] = request(d.Request, "query_string", "inferred_content_type")
	}
	return all
}

// request has lists of pairs, because a query and headers can repeat a name.
func request(r *events.Request, query, contentType string) map[string]any {
	pairs := func(list []events.Field) [][]any {
		all := [][]any{}
		for _, f := range list {
			all = append(all, []any{f.Key, f.JSON()})
		}
		return all
	}
	var kind any
	for _, f := range r.Headers {
		if strings.EqualFold(f.Key, "Content-Type") {
			kind = f.Value
			break
		}
	}
	return map[string]any{"method": r.Method, "url": r.URL, query: pairs(r.Query), "headers": pairs(r.Headers),
		"cookies": pairs(r.Cookies), "env": fields(r.Env), "data": r.Body(), contentType: kind}
}

func contexts(d events.Detail) map[string]any {
	all := map[string]any{}
	for _, g := range d.Contexts {
		all[g.Name] = fields(g.Fields)
	}
	return all
}

func breadcrumbs(d events.Detail) map[string]any {
	values := []any{}
	for _, b := range slices.Backward(d.Breadcrumbs) {
		values = append(values, map[string]any{"timestamp": b.Timestamp, "type": b.Type, "category": b.Category,
			"level": b.Level, "message": b.Message, "data": fields(b.Data)})
	}
	return map[string]any{"values": values}
}

// Both wire formats put the cause and oldest call first. Only the event
// entries use camel case and numbered source lines.
func exceptions(d events.Detail, entry bool) map[string]any {
	values := []any{}
	system := false
	for _, e := range slices.Backward(d.Exceptions) {
		frames := []any{}
		for _, f := range slices.Backward(e.Frames) {
			frame := map[string]any{"filename": f.File, "module": f.Module, "function": f.Function, "vars": fields(f.Vars)}
			if entry {
				frame["lineNo"], frame["colNo"], frame["absPath"], frame["inApp"] = f.Line, f.Column, f.Path, f.InApp
				system = system || f.InApp
				var lines []any
				for j, text := range slices.Concat(f.Before, []string{f.Code}, f.After) {
					lines = append(lines, []any{f.Line + int64(j-len(f.Before)), text})
				}
				frame["context"] = lines
			} else {
				frame["lineno"], frame["colno"], frame["abs_path"], frame["in_app"] = f.Line, f.Column, f.Path, f.InApp
				frame["pre_context"], frame["context_line"], frame["post_context"] = f.Before, f.Code, f.After
			}
			frames = append(frames, frame)
		}
		values = append(values, map[string]any{"type": e.Type, "value": e.Value,
			"mechanism": map[string]any{"type": e.Mechanism, "handled": e.Handled}, "stacktrace": map[string]any{"frames": frames}})
	}
	result := map[string]any{"values": values}
	if entry {
		result["hasSystemFrames"] = system
	}
	return result
}
