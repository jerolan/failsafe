// Package releases owns the versions of applications that builds report.
package releases

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/projects"
	"github.com/jerolan/failsafe/internal/schedule"
)

const (
	pageSize    = 50
	maxPageSize = 100
	// maxBody leaves space for the commits that sentry-cli can send.
	maxBody = 10 << 20
)

// Service manages releases.
type Service struct {
	db        *pgxpool.Pool
	publicURL string
}

// New returns the release service. Links to other pages contain the public URL.
func New(db *pgxpool.Pool, publicURL string) *Service {
	return &Service{db: db, publicURL: publicURL}
}

// Release is one version of the projects that it contains.
type Release struct {
	ID         int64      `json:"id"`
	Version    string     `json:"version"`
	Ref        *string    `json:"ref"`
	CreatedAt  time.Time  `json:"created_at"`
	ReleasedAt *time.Time `json:"released_at"`
	Projects   []Project  `json:"projects"`
	Status     string     `json:"status"`
	Commits    int        `json:"commitCount"`
	Deploys    int        `json:"deployCount"`

	LastDeploy json.RawMessage `json:"lastDeploy"`
	LastCommit json.RawMessage `json:"lastCommit"`
}

// Project is a project of a release.
type Project struct {
	Name string `json:"name"`
	Slug string `json:"slug"`
}

// Register adds the routes of the private API.
func (s *Service) Register(mux httpapi.Registrar) {
	mux.Handle("GET /internal/releases", httpapi.Handler(s.list))
	mux.Handle("GET /internal/repos", httpapi.Handler(s.repositories))
	const path = "/internal/releases/{version}"
	mux.Handle("GET "+path, httpapi.Handler(s.get))
	mux.Handle("PUT "+path, identity.Scoped(identity.ManageReleases, s.update))
	mux.Handle("GET "+path+"/commits", httpapi.Handler(s.commits))
	mux.Handle("GET "+path+"/deploys", httpapi.Handler(s.deploys))
	mux.Handle("GET "+path+"/issues", httpapi.Handler(s.issues))
	mux.Handle("GET "+path+"/files", httpapi.Handler(s.files))
	mux.Handle("DELETE "+path+"/files/{file}", identity.Scoped(identity.ManageReleases, s.deleteFile))
}

// RegisterPublic adds the routes of the Sentry API. sentry-cli 2 uses the paths
// of a project, and later versions use the paths of the organization.
func (s *Service) RegisterPublic(mux httpapi.Registrar, identities *identity.Service) {
	for _, path := range []string{"/api/0/organizations/{org}/releases/", "/api/0/projects/{org}/{project}/releases/"} {
		identities.Public(mux, "GET "+path, identity.ManageReleases, projects.RedirectMoved(s.db, s.listPublic))
		identities.Public(mux, "POST "+path, identity.ManageReleases, s.create)
		identities.Public(mux, "GET "+path+"{version}/", identity.ManageReleases, projects.RedirectMoved(s.db, s.get))
		identities.Public(mux, "PUT "+path+"{version}/", identity.ManageReleases, s.update)
		identities.Public(mux, "DELETE "+path+"{version}/", identity.ManageReleases, s.delete)
		base := path + "{version}/"
		identities.Public(mux, "GET "+base+"files/", identity.ManageReleases, s.files)
		identities.Public(mux, "GET "+base+"files/{file}/", identity.ManageReleases, s.file)
		identities.Public(mux, "DELETE "+base+"files/{file}/", identity.ManageReleases, s.deleteFile)
		identities.Public(mux, "GET "+base+"commits/", identity.ManageReleases, s.commits)
	}
	const org = "/api/0/organizations/{org}/"
	const release = org + "releases/{version}/"
	identities.Public(mux, "POST "+release+"commits/", identity.ManageReleases, s.setCommits)
	identities.Public(mux, "GET "+release+"deploys/", identity.ManageReleases, s.deploys)
	identities.Public(mux, "POST "+release+"deploys/", identity.ManageReleases, s.deploy)
	identities.Public(mux, "GET "+org+"repos/", identity.ReadOrganization, s.repositories)
	identities.Public(mux, "POST "+org+"repos/", identity.WriteOrganization, s.repository)
}

// public is a release in the Sentry API.
func public(release Release) any {
	return map[string]any{
		"id": release.ID, "version": release.Version, "shortVersion": release.Version, "ref": release.Ref, "url": nil,
		"status": release.Status, "dateCreated": release.CreatedAt, "dateReleased": release.ReleasedAt, "projects": release.Projects,
		"repository": nil, "data": map[string]any{}, "commitCount": release.Commits, "deployCount": release.Deploys,
		"lastDeploy": release.LastDeploy, "lastCommit": release.LastCommit,
	}
}

func visibleDeploy(ctx context.Context) string {
	if identity.From(ctx).Global() {
		return "true"
	}
	return `exists (select from deploy_projects dp join ` + identity.Projects(ctx) + ` p on p.id=dp.project_id where dp.deploy_id=d.id)`
}

func selectReleases(ctx context.Context) string {
	return `
	select r.id, r.version, r.ref, r.created_at, r.released_at, (
		select coalesce(json_agg(json_build_object('name', p.name, 'slug', p.slug) order by lower(p.name), p.id), '[]')
		from release_projects rp join ` + identity.Projects(ctx) + ` p on p.id = rp.project_id where rp.release_id = r.id
	), r.status,
	(select count(*) from release_commits where release_id = r.id),
	(select count(*) from deploys d where d.release_id = r.id and ` + visibleDeploy(ctx) + `),
	(` + deployQuery + ` where d.release_id = r.id and ` + visibleDeploy(ctx) + ` order by d.id desc limit 1),
	(` + commitQuery + ` where c.release_id = r.id and position = 0)
	from releases r where r.organization_id = $1 and exists (
		select from release_projects rp join ` + identity.Projects(ctx) + ` p on p.id = rp.project_id where rp.release_id = r.id
	) `
}

const inProjects = "exists (select from release_projects rp where rp.release_id = r.id and rp.project_id = any($2)) "

// find returns the release in the path.
func (s *Service) find(r *http.Request) (Release, error) {
	version := r.PathValue("version")
	if !ValidVersion(version) {
		return Release{}, httpapi.ErrNotFound
	}
	query, args := selectReleases(r.Context())+"and r.version = $2", []any{identity.From(r.Context()).Organization.ID, version}
	if r.PathValue("project") != "" {
		project, err := projects.InPath(r, s.db)
		if err != nil {
			return Release{}, err
		}
		query, args = selectReleases(r.Context())+"and "+inProjects+"and r.version = $3", []any{args[0], []int64{project}, version}
	}
	rows, err := s.db.Query(r.Context(), query, args...)
	if err != nil {
		return Release{}, err
	}
	release, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByPos[Release])
	if errors.Is(err, pgx.ErrNoRows) {
		err = httpapi.Fail(http.StatusNotFound, "This release does not exist")
	}
	return release, err
}

func (s *Service) get(w http.ResponseWriter, r *http.Request) error {
	release, err := s.find(r)
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, public(release))
}

// input is what a build can say about a release.
type input struct {
	Version  string
	Projects bounded[string]
	Ref      *string
	Released *time.Time `json:"dateReleased"`
	Status   string
	Commits  bounded[commit]
	Refs     bounded[ref]
}

func read(w http.ResponseWriter, r *http.Request) (input, error) {
	var in input
	if err := httpapi.ReadUpTo(maxBody, w, r, &in); err != nil {
		return in, err
	}
	switch {
	case in.Ref != nil && (utf8.RuneCountInString(*in.Ref) > 255 || !httpapi.IsText(*in.Ref)):
		return in, httpapi.Invalid("ref", "The ref must have up to 255 characters")
	case in.Released != nil && (in.Released.UTC().Year() < 1970 || in.Released.UTC().Year() > 9999):
		return in, httpapi.Invalid("dateReleased", "The release date is not possible")
	case in.Status != "" && in.Status != "open" && in.Status != "archived":
		return in, httpapi.Invalid("status", "Choose open or archived")
	}
	return in, in.prepare(identity.From(r.Context()).Organization.ID)
}

// ValidVersion tells whether a release can have the version.
func ValidVersion(version string) bool {
	return version != "" && version != "." && version != ".." && version == strings.TrimSpace(version) &&
		utf8.RuneCountInString(version) <= 255 && httpapi.IsText(version) && !strings.ContainsFunc(version, unicode.IsControl)
}

// create makes the release, or adds projects to an equal version. A build can
// run again, and several projects can build one version at the same time.
func (s *Service) create(w http.ResponseWriter, r *http.Request) error {
	in, err := read(w, r)
	if err != nil {
		return err
	}
	if !ValidVersion(in.Version) {
		return httpapi.Invalid("version", "The version must have from 1 to 255 characters, without line breaks or spaces at its ends")
	}
	organizationID := identity.From(r.Context()).Organization.ID
	var ids []int64
	if r.PathValue("project") != "" {
		id, err := projects.InPath(r, s.db)
		if err != nil {
			return err
		}
		ids = append(ids, id)
	} else if len(in.Projects) == 0 {
		// CLI 1 and 2 archive and restore by posting an existing version
		// with an empty project list. Never create a projectless release.
		if in.Status != "" {
			r.SetPathValue("version", in.Version)
			return s.apply(w, r, in, http.StatusAlreadyReported)
		}
		return httpapi.Invalid("projects", "A release needs one project or more")
	}
	more, err := s.resolve(r, in.Projects)
	if err != nil {
		return err
	}
	err = pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
		ctx := r.Context()
		id, err := Ensure(ctx, tx, organizationID, in.Version, append(ids, more...))
		if err != nil {
			return err
		}
		// As in Sentry, only a member of all its projects changes a version. An
		// upload or an event still adds a project.
		tag, err := tx.Exec(ctx, `update releases set ref=coalesce(ref,$2), released_at=coalesce(released_at,$3),
			status=coalesce(nullif($4,''),status) where id=$1`+allProjects(ctx), id, in.Ref, in.Released, in.Status)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return httpapi.Invalid("projects", "This version also belongs to a project that you cannot access. Upload its files without creating the release, or ask a manager for access")
		}
		return in.save(ctx, tx, organizationID, id)
	})
	if err != nil {
		return err
	}
	return s.answer(w, r, http.StatusCreated, in.Version)
}

// Ensure returns the ID of a release. It makes the release if it does not exist,
// and adds the projects.
func Ensure(ctx context.Context, tx pgx.Tx, organizationID int64, version string, projects []int64) (int64, error) {
	var id int64
	err := tx.QueryRow(ctx, `
		insert into releases (organization_id, version) values ($1, $2)
		on conflict (organization_id, version) do update set used_on = excluded.used_on
		returning id`, organizationID, version).Scan(&id)
	if err != nil {
		return 0, err
	}
	return id, addProjects(ctx, tx, id, projects)
}

// Metadata and deletion affect the whole version, including other teams.
func allProjects(ctx context.Context) string {
	if identity.From(ctx).Global() {
		return ""
	}
	return ` and not exists (select from release_projects rp join active_projects a on a.id=rp.project_id where rp.release_id=$1
		and rp.project_id not in (select id from ` + identity.Projects(ctx) + ` p))`
}

// update changes only what the request contains.
func (s *Service) update(w http.ResponseWriter, r *http.Request) error {
	in, err := read(w, r)
	if err != nil {
		return err
	}
	return s.apply(w, r, in, http.StatusOK)
}

func (s *Service) apply(w http.ResponseWriter, r *http.Request, in input, status int) error {
	release, err := s.find(r)
	if err != nil {
		return err
	}
	ids, err := s.resolve(r, in.Projects)
	if err != nil {
		return err
	}
	err = pgx.BeginFunc(r.Context(), s.db, func(tx pgx.Tx) error {
		tag, err := tx.Exec(r.Context(), "update releases set status = coalesce(nullif($4, ''), status), ref = coalesce($2, ref), released_at = coalesce($3, released_at), used_on = (now() at time zone 'utc')::date where id = $1"+allProjects(r.Context()), release.ID, in.Ref, in.Released, in.Status)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 { // Another request deleted it.
			return httpapi.ErrNotFound
		}
		if err := addProjects(r.Context(), tx, release.ID, ids); err != nil {
			return err
		}
		return in.save(r.Context(), tx, identity.From(r.Context()).Organization.ID, release.ID)
	})
	if err != nil {
		return err
	}
	return s.answer(w, r, status, release.Version)
}

// resolve returns the IDs of all projects, or an error that has the unknown ones.
func (s *Service) resolve(r *http.Request, names []string) ([]int64, error) {
	organizationID := identity.From(r.Context()).Organization.ID
	ids, err := projects.Resolve(r.Context(), s.db, organizationID, names...)
	if err == nil && len(ids) != len(names) {
		err = httpapi.Invalid("projects", fmt.Sprintf("One of these projects does not exist: %s", strings.Join(names, ", ")))
	}
	return ids, err
}

func addProjects(ctx context.Context, tx pgx.Tx, releaseID int64, ids []int64) error {
	_, err := tx.Exec(ctx, "insert into release_projects (release_id, project_id) select $1, unnest($2::bigint[]) on conflict do nothing", releaseID, ids)
	return err
}

func (s *Service) answer(w http.ResponseWriter, r *http.Request, status int, version string) error {
	rows, err := s.db.Query(r.Context(), selectReleases(r.Context())+"and r.version = $2", identity.From(r.Context()).Organization.ID, version)
	if err != nil {
		return err
	}
	release, err := pgx.CollectExactlyOneRow(rows, pgx.RowToStructByPos[Release])
	if errors.Is(err, pgx.ErrNoRows) {
		err = httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	return httpapi.Write(w, status, public(release))
}

// minUnusedDays is how long a release stays without use, also if events expire
// earlier. Sentry has the same time.
const minUnusedDays = 90

// DeleteUnused removes the releases that had no event and no build for a long
// time, except the first releases of issues.
func (s *Service) DeleteUnused(ctx context.Context, db schedule.DB, days int) error {
	tag, err := db.Exec(ctx, `
		delete from releases r where used_on < (now() at time zone 'utc')::date - $1::int
			and not exists (select from issues i where i.first_release_id = r.id)`, max(days, minUnusedDays))
	if err == nil && tag.RowsAffected() > 0 {
		slog.Info("deleted unused releases", "releases", tag.RowsAffected())
	}
	return err
}

func (s *Service) delete(w http.ResponseWriter, r *http.Request) error {
	release, err := s.find(r)
	if err != nil {
		return err
	}
	tag, err := s.db.Exec(r.Context(), "delete from releases where id = $1"+allProjects(r.Context()), release.ID)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return httpapi.ErrNotFound
	}
	w.WriteHeader(http.StatusNoContent)
	return nil
}

// page is one part of the list, with the newest release first. The cursors are
// release IDs. They are empty at the ends of the list.
type page struct {
	Releases []Release `json:"releases"`
	Previous string    `json:"previous"`
	Next     string    `json:"next"`
}

// page reads the list. If the filter is nil, it contains all projects.
func (s *Service) page(r *http.Request, filter []int64, after, before string, size int) (page, error) {
	query, args := selectReleases(r.Context()), []any{identity.From(r.Context()).Organization.ID}
	if filter != nil {
		query, args = query+"and "+inProjects, append(args, filter)
	}
	status := r.URL.Query().Get("status")
	if !r.URL.Query().Has("status") {
		status = "open"
	}
	switch status {
	case "": // Explicitly empty means all statuses.
	case "open":
		query += "and r.status = 'open' "
	case "archived":
		query += "and r.status = 'archived' "
	default:
		return page{}, httpapi.Invalid("status", "Choose open or archived")
	}
	order := "desc"
	if cursor := after + before; cursor != "" {
		id, err := strconv.ParseInt(cursor, 10, 64)
		if err != nil {
			return page{}, httpapi.Invalid("cursor", "The address of this page is not correct")
		}
		args = append(args, id)
		if before != "" {
			order = "asc"
			query += fmt.Sprintf("and r.id > $%d ", len(args))
		} else {
			query += fmt.Sprintf("and r.id < $%d ", len(args))
		}
	}
	rows, err := s.db.Query(r.Context(), fmt.Sprintf("%s order by r.id %s limit %d", query, order, size+1), args...)
	if err != nil {
		return page{}, err
	}
	all, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Release])
	if err != nil || len(all) == 0 {
		return page{Releases: []Release{}}, err
	}
	more := len(all) > size
	all = all[:min(len(all), size)]
	if before != "" {
		slices.Reverse(all)
	}
	p := page{Releases: all}
	if after != "" || before != "" && more {
		p.Previous = strconv.FormatInt(all[0].ID, 10)
	}
	if before != "" || more {
		p.Next = strconv.FormatInt(all[len(all)-1].ID, 10)
	}
	return p, nil
}

func (s *Service) list(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	after, before := q.Get("after"), q.Get("before")
	if before != "" {
		after = ""
	}
	p, err := s.page(r, nil, after, before, pageSize)
	// A build can delete releases. Nothing is left here, or the start is near.
	if err == nil && (after != "" && len(p.Releases) == 0 || before != "" && p.Previous == "") {
		p, err = s.page(r, nil, "", "", pageSize)
	}
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, p)
}

func (s *Service) listPublic(w http.ResponseWriter, r *http.Request) error {
	q := r.URL.Query()
	size := maxPageSize
	if text := q.Get("per_page"); text != "" {
		var err error
		if size, err = strconv.Atoi(text); err != nil || size < 1 || size > maxPageSize {
			return httpapi.Invalid("per_page", "The page size must be from 1 to 100")
		}
	}
	var filter []int64
	if r.PathValue("project") != "" {
		id, err := projects.InPath(r, s.db)
		if err != nil {
			return err
		}
		filter = []int64{id}
	} else if wanted := q["project"]; len(wanted) > 0 && !slices.Contains(wanted, "-1") { // -1 is all projects.
		ids, err := projects.Resolve(r.Context(), s.db, identity.From(r.Context()).Organization.ID, wanted...)
		if err != nil {
			return err
		}
		filter = append([]int64{}, ids...)
	}
	p, err := s.page(r, filter, q.Get("cursor"), "", size)
	if err != nil {
		return err
	}
	w.Header().Set("Link", s.link(r.URL, p.Next))
	all := make([]any, len(p.Releases))
	for i, release := range p.Releases {
		all[i] = public(release)
	}
	return httpapi.Write(w, http.StatusOK, all)
}

// link tells the client where the next page is, in the format of Sentry. A
// client reads both relations, but it only goes forward.
func (s *Service) link(address *url.URL, next string) string {
	relation := func(name, cursor string, results bool) string {
		q := address.Query()
		q.Set("cursor", cursor)
		return fmt.Sprintf(`<%s%s?%s>; rel="%s"; results="%t"; cursor="%s"`, s.publicURL, address.EscapedPath(), q.Encode(), name, results, cursor)
	}
	return relation("previous", "", false) + ", " + relation("next", next, next != "")
}
