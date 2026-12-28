package sourcemaps

import (
	"context"
	"fmt"
	"log/slog"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/httpapi"
)

const (
	// maxFrames and maxScripts limit the work for one event. An SDK sends up to
	// 50 frames for each stack trace.
	maxFrames  = 1000
	maxScripts = 20
	// resolveTime is shorter than the time of the SDK request, so the event
	// arrives also when the files are slow.
	resolveTime = 15 * time.Second
	// A minified file puts most of its code in long lines.
	longLine = 200
)

// script is a generated file that the frames of an event name.
type script struct {
	path    string // the address in the event
	debugID *[16]byte
	source  *name // the script itself
	mapped  *name // its source map
	problem string
	code    functions
	mapping *sourceMap
}

// name is a row of source_names.
type name struct {
	file    int64
	debugID *[16]byte
	dist    string
	name    string
	mapName *string
	isMap   bool
}

// Resolve finds the original places of the frames in the event. A problem never
// stops the event: the frame keeps its place, and the result tells why.
func (s *Service) Resolve(ctx context.Context, project int64, event *events.Payload) events.Originals {
	ctx, cancel := context.WithTimeout(ctx, resolveTime)
	defer cancel()
	stacks := event.Stacks()
	scripts := map[string]*script{}
	frames := 0
	each := func(use func(stack string, i int, f events.Frame)) {
		frames = 0
		for _, key := range sortedKeys(stacks) {
			for i, f := range stacks[key] {
				if f.Path == "" {
					f.Path = f.Filename // The browser SDK sends only this one.
				}
				platform := f.Platform
				if platform == "" {
					platform = event.Platform
				}
				if platform != "javascript" && platform != "node" || f.Path == "" || f.Line <= 0 || f.Column <= 0 || !httpapi.IsText(f.Path) {
					continue
				}
				if frames++; frames > maxFrames {
					return
				}
				use(key, i, f)
			}
		}
	}
	each(func(_ string, _ int, f events.Frame) {
		if scripts[f.Path] == nil && len(scripts) < maxScripts {
			scripts[f.Path] = &script{path: f.Path, debugID: debugID(event, f.Path)}
		}
	})
	if len(scripts) == 0 {
		return nil
	}
	release, dist := string(event.Release), string(event.Dist)
	if !httpapi.IsText(release) || !httpapi.IsText(dist) {
		release, dist = "", ""
	}
	if err := s.locate(ctx, project, release, dist, scripts); err != nil {
		slog.Error("cannot find the source maps of an event", "project", project, "error", err)
		for _, script := range scripts {
			script.source, script.mapped, script.problem = nil, nil, "Failsafe could not read the source maps when this event arrived."
		}
	}
	for _, path := range sortedKeys(scripts) {
		s.open(ctx, scripts[path])
	}

	originals := events.Originals{}
	each(func(stack string, i int, f events.Frame) {
		script := scripts[f.Path]
		if script == nil || ctx.Err() != nil {
			return
		}
		original, ok := script.original(f)
		if !ok {
			return
		}
		if originals[stack] == nil {
			originals[stack] = map[int]events.Original{}
		}
		originals[stack][i] = original
	})
	return originals
}

func sortedKeys[V any](all map[string]V) []string {
	keys := make([]string, 0, len(all))
	for key := range all {
		keys = append(keys, key)
	}
	slices.Sort(keys)
	return keys
}

// debugID finds the ID that the SDK read from the running script.
func debugID(event *events.Payload, path string) *[16]byte {
	var similar *[16]byte
	for _, image := range event.DebugMeta.Images {
		if image.Type != "sourcemap" {
			continue
		}
		id, ok := parseDebugID(image.DebugID)
		switch {
		case !ok:
		case image.CodeFile == path:
			return &id
		case similar == nil && base(image.CodeFile) == base(path):
			similar = &id
		}
	}
	return similar
}

// address removes the scheme, the host, and the query. A build does not know
// them, and writes ~ in their place.
func address(path string) string {
	if u, err := url.Parse(path); err == nil && u.Scheme != "" && len(u.Scheme) > 1 {
		path = u.Path
	} else {
		path, _, _ = strings.Cut(path, "?")
	}
	return "~/" + strings.TrimLeft(strings.ReplaceAll(path, "\\", "/"), "/")
}

func base(path string) string {
	path = address(path)
	return path[strings.LastIndexByte(path, '/')+1:]
}

// locate finds the files of all scripts with one query.
func (s *Service) locate(ctx context.Context, project int64, release, dist string, scripts map[string]*script) error {
	ids, bases := [][16]byte{}, []string{}
	for _, script := range scripts {
		if script.debugID != nil {
			ids = append(ids, *script.debugID)
		}
		if release != "" {
			bases = append(bases, base(script.path))
		}
	}
	if len(ids) == 0 && len(bases) == 0 {
		for _, script := range scripts {
			script.missing("")
		}
		return nil
	}
	rows, err := s.db.Query(ctx, `
		with released as (
			select r.id from releases r join active_projects p on p.organization_id = r.organization_id
			where p.id = $1 and r.version = $3 and exists (
				select from release_projects rp join active_projects owner on owner.id = rp.project_id where rp.release_id = r.id
			)
		), found as (
			select n.* from source_names n where n.release_id = (select id from released) and n.base = any($4) and ($1=any(n.upload_projects) or (n.upload_projects is null and exists (select from release_projects where release_id=n.release_id and project_id=$1)))
		)
		select file_id, debug_id, dist, name, map_name, is_map from source_names
		where organization_id = (select organization_id from active_projects where id = $1) and debug_id = any($2)
			and ($1=any(upload_projects) or (upload_projects is null and (select open_membership from organizations where id=organization_id)))
		union all
		select file_id, debug_id, dist, name, map_name, is_map from found
		union
		select n.file_id, n.debug_id, n.dist, n.name, n.map_name, n.is_map from found f
		join source_names n on n.release_id = f.release_id and n.dist = f.dist and n.name = f.map_name
		where n.upload_projects is null or $1=any(n.upload_projects)`,
		project, ids, release, bases)
	if err != nil {
		return err
	}
	names, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (n name, err error) {
		err = row.Scan(&n.file, &n.debugID, &n.dist, &n.name, &n.mapName, &n.isMap)
		return n, err
	})
	if err != nil {
		return err
	}
	for _, script := range scripts {
		script.choose(names, release, dist)
	}
	return nil
}

// choose takes the files with the debug ID, because it is exact. Else it takes
// the file of the release with the most similar address.
func (s *script) choose(names []name, release, dist string) {
	for i, n := range names {
		if s.debugID != nil && n.debugID != nil && *n.debugID == *s.debugID {
			if n.isMap {
				s.mapped = &names[i]
			} else {
				s.source = &names[i]
			}
		}
	}
	if s.mapped != nil {
		return
	}
	s.source = nil
	wanted, best, equal, otherDist := address(s.path), 0, false, false
	for i, n := range names {
		if n.debugID != nil || n.isMap || base(n.name) != base(s.path) {
			continue
		}
		if n.dist != "" && n.dist != dist {
			otherDist = true
			continue
		}
		score := 2 * similar(address(n.name), wanted)
		if n.dist == dist {
			score++
		}
		equal = score == best || equal && score < best
		if score > best {
			best, s.source = score, &names[i]
		}
	}
	switch {
	case s.source == nil && otherDist:
		s.problem = fmt.Sprintf("Release %s has this file only for a different dist. Set the same dist in the SDK and in the upload.", release)
	case s.source == nil:
		s.missing(release)
	case equal:
		s.problem = fmt.Sprintf("Release %s has more than one file with the name %s, and none has the address of this one.", release, base(s.path))
		s.source = nil
	case s.source.mapName == nil:
		s.problem = "The uploaded file does not name its source map."
	default:
		for i, n := range names {
			if n.debugID == nil && n.dist == s.source.dist && n.name == *s.source.mapName {
				s.mapped = &names[i]
			}
		}
		if s.mapped == nil {
			s.problem = fmt.Sprintf("Release %s does not have the source map %s. Upload it together with the file.", release, *s.source.mapName)
		}
	}
}

// missing explains why there is no file. An application that is not minified
// needs no source map, so it gets no explanation.
func (s *script) missing(release string) {
	switch {
	case s.debugID != nil:
		id := s.debugID
		s.problem = fmt.Sprintf("No uploaded source map has the debug ID %x-%x-%x-%x-%x of this file.", id[:4], id[4:6], id[6:8], id[8:10], id[10:])
	case release != "" && s.minified():
		s.problem = fmt.Sprintf("Release %s has no source map for this file.", release)
	case s.minified():
		s.problem = "This file is minified and has no debug ID, and the event has no release."
	}
}

func (s *script) minified() bool { return strings.Contains(base(s.path), ".min.") }

// similar counts the equal parts at the end of two addresses.
func similar(a, b string) int {
	one, two := strings.Split(a, "/"), strings.Split(b, "/")
	n := 0
	for n < len(one) && n < len(two) && one[len(one)-1-n] == two[len(two)-1-n] {
		n++
	}
	return n
}

// open reads the files of a script.
func (s *Service) open(ctx context.Context, script *script) {
	if script.mapped == nil {
		return
	}
	mapped, err := s.file(ctx, script.mapped.file, true)
	if err != nil {
		slog.Error("cannot read a source map", "error", err)
		script.problem = "Failsafe could not read the source map when this event arrived."
		return
	}
	if mapped.problem != "" {
		script.problem = fmt.Sprintf("The source map %s is not valid: %s.", script.mapped.name, mapped.problem)
		return
	}
	script.mapping = mapped.mapping
	if script.source == nil {
		return // Only the function names need the script.
	}
	source, err := s.file(ctx, script.source.file, false)
	if err != nil {
		slog.Error("cannot read a script", "error", err)
		return
	}
	script.code = source.code
}

// original returns the place in the source code, or the problem.
func (s *script) original(f events.Frame) (events.Original, bool) {
	if s.mapping == nil {
		problem := s.problem
		if problem == "" && f.Column > longLine {
			problem = "This file looks minified, but it has no source map."
		}
		return events.Original{Problem: problem}, problem != ""
	}
	at := position{int32(f.Line) - 1, int32(f.Column) - 1}
	found, ok := s.mapping.lookup(at)
	if !ok || found.source == "" {
		return events.Original{Problem: "The source map has no source code for this line and column. The file on the server can be from a different build."}, true
	}
	o := events.Original{
		File: found.source, Line: int64(found.line) + 1, Column: int64(found.column) + 1,
		InApp:  (f.InApp || strings.HasPrefix(f.Path, "app:")) && !found.ignored && !library(found.source),
		Before: found.before, Code: found.code, After: found.after,
	}
	if in := s.code.find(at); in != nil {
		o.Function = short(in.name(s.mapping))
	}
	return o, true
}

// library tells whether the source code is not from the application.
func library(source string) bool {
	return strings.HasPrefix(source, "node_modules/") || strings.Contains(source, "/node_modules/") ||
		strings.HasPrefix(source, "webpack/") || strings.Contains(source, "/webpack/")
}
