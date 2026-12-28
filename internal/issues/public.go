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

func (s *Service) RegisterPublic(mux *http.ServeMux, auth *identity.Service) {
	get := func(path string, h httpapi.Handler) {
		auth.Public(mux, "GET /api/0/"+path, identity.ReadEvents, h)
	}
	for _, base := range []string{"issues/{issue}/", "organizations/{org}/issues/{issue}/"} {
		get(base, s.publicIssue)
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
}

func group(i Issue) map[string]any {
	return map[string]any{"id": fmt.Sprint(i.ID), "shortId": i.ShortID, "title": i.Title, "culprit": i.Culprit,
		"level": i.Level, "status": i.Status, "statusDetails": i.publicFix, "firstSeen": i.FirstSeen, "lastSeen": i.LastSeen, "count": fmt.Sprint(i.EventCount), "numComments": i.NumComments,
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
			"projectSlug": i.Project.Slug, "groupId": fmt.Sprint(i.ID), "group": group(i), "shortId": i.ShortID})
	}
	return httpapi.Write(w, 200, group(i))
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
		item := group(i)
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
		entries = append(entries, map[string]any{"type": "request", "data": d.Request})
	}
	if d.Message != "" {
		entries = append(entries, map[string]any{"type": "message", "data": map[string]string{"formatted": d.Message}})
	}
	return map[string]any{"id": id, "eventID": id, "projectID": i.Project.ID, "groupID": fmt.Sprint(i.ID),
		"dateCreated": created, "dateReceived": received, "type": kind, "platform": d.Platform, "message": d.Message,
		"tags": append([]events.Field{}, d.Tags...), "entries": entries, "metadata": map[string]string{}, "level": d.Level,
		"title": i.Title, "contexts": contexts(d), "context": fields(d.Extra), "sdk": sdk(d.SDK),
		"dist": nil, "culprit": i.Culprit, "packages": fields(d.Packages), "user": fields(d.User)}
}

func fields(list []events.Field) map[string]string {
	m := map[string]string{}
	for _, f := range list {
		m[f.Key] = f.Value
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
	return map[string]any{"event_id": p.ID, "project": i.Project.ID, "timestamp": float64(created.UnixMicro()) / 1e6,
		"datetime": created, "platform": d.Platform, "level": d.Level, "message": d.Message, "tags": fields(d.Tags),
		"type": kind, "environment": fields(d.Tags)["environment"], "title": i.Title, "hashes": []string{},
		"contexts": contexts(d), "modules": fields(d.Packages), "extra": fields(d.Extra), "user": fields(d.User),
		"request": d.Request, "sdk": sdk(d.SDK), "exception": exceptions(d, false), "breadcrumbs": breadcrumbs(d)}
}

func sdk(text string) map[string]string {
	name, version, _ := strings.Cut(text, " ")
	return map[string]string{"name": name, "version": version}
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
