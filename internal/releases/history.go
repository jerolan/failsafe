package releases

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

// A body of only empty objects can expand to hundreds of megabytes when
// decoded as []commit. Stop before allocating the next element.
type bounded[T any] []T

func (b *bounded[T]) UnmarshalJSON(data []byte) error {
	if bytes.Equal(data, []byte("null")) {
		*b = nil
		return nil
	}
	d := json.NewDecoder(bytes.NewReader(data))
	if token, err := d.Token(); err != nil || token != json.Delim('[') {
		return errors.New("expected an array")
	}
	list := bounded[T]{}
	for d.More() {
		if len(list) == 1000 {
			return errors.New("array exceeds 1000 entries")
		}
		var value T
		if err := d.Decode(&value); err != nil {
			return err
		}
		list = append(list, value)
	}
	*b = list
	return nil
}

type commit struct {
	ID         string
	Repository string
	Message    string
	AuthorName string `json:"author_name"`
	Email      string `json:"author_email"`
	Name       string `json:"authorName"`
	Mail       string `json:"authorEmail"`
	Timestamp  time.Time
	Patch      bounded[change] `json:"patch_set"`
}

type change struct {
	Type string `json:"type"`
	Path string `json:"path"`
}

type ref struct {
	Repository     string
	Commit         string
	PreviousCommit string
}

func text(value string, limit int) bool {
	return httpapi.IsText(value) && utf8.RuneCountInString(value) <= limit
}

func (in *input) prepare(org int64) error {
	for _, r := range in.Refs {
		if !ValidVersion(r.Repository) || !ValidVersion(r.Commit) {
			return httpapi.Invalid("refs", "Each reference needs a repository and a revision")
		}
		if r.PreviousCommit != "" || strings.Contains(r.Commit, "..") {
			return httpapi.Invalid("refs", "Failsafe has no Git provider to compare revisions. Send commits with --local")
		}
	}
	for i := range in.Commits {
		c := &in.Commits[i]
		if c.Repository == "" {
			c.Repository = fmt.Sprintf("organization-%d", org)
		}
		if c.AuthorName == "" {
			c.AuthorName = c.Name
		}
		if c.Email == "" {
			c.Email = c.Mail
		}
		if !ValidVersion(c.Repository) || !ValidVersion(c.ID) || !text(c.AuthorName, 255) || !text(c.Email, 320) ||
			!text(c.Message, 16384) || c.Timestamp.UTC().Year() < 1 || c.Timestamp.UTC().Year() > 9999 {
			return httpapi.Invalid("commits", "Check the revision, repository and author. Each commit allows 16384 message characters and 1000 files")
		}
		if c.Patch == nil {
			c.Patch = bounded[change]{}
		}
		for _, file := range c.Patch {
			if file.Path == "" || !text(file.Path, 4096) || !text(file.Type, 16) {
				return httpapi.Invalid("patch_set", "Check the file path and change type")
			}
		}
	}
	slices.SortStableFunc(in.Commits, func(a, b commit) int { return b.Timestamp.Compare(a.Timestamp) })
	return nil
}

// The release row serializes replacements. Send the history in bulk so the
// transaction never needs one network round trip per commit or changed file.
func (in input) save(ctx context.Context, tx pgx.Tx, org, release int64) error {
	if len(in.Commits) == 0 && in.Refs == nil {
		return nil
	}
	names := make([]string, 0, len(in.Commits)+len(in.Refs))
	for _, c := range in.Commits {
		names = append(names, c.Repository)
	}
	if _, err := tx.Exec(ctx, `insert into repositories (organization_id, name)
		select distinct $1::bigint, name from unnest($2::text[]) name order by name on conflict do nothing`, org, names); err != nil {
		return err
	}
	for _, r := range in.Refs {
		names = append(names, r.Repository)
	}
	rows, err := tx.Query(ctx, `select name, id from repositories where organization_id = $1 and name = any($2)`, org, names)
	if err != nil {
		return err
	}
	repos := map[string]int64{}
	var name string
	var id int64
	_, err = pgx.ForEachRow(rows, []any{&name, &id}, func() error {
		repos[name] = id
		return nil
	})
	if err != nil {
		return err
	}
	heads := map[int64]string{}
	if len(in.Commits) > 0 || len(in.Refs) == 0 {
		for _, table := range []string{"release_heads", "release_commits"} {
			if _, err := tx.Exec(ctx, "delete from "+table+" where release_id = $1", release); err != nil {
				return err
			}
		}
		seen := map[[2]string]bool{}
		now := time.Now()
		var batch [][]any
		var links references
		for _, c := range in.Commits {
			key := [2]string{c.Repository, c.ID}
			if seen[key] {
				continue
			}
			seen[key] = true
			repo := repos[c.Repository]
			if heads[repo] == "" {
				heads[repo] = c.ID
			}
			if c.Timestamp.IsZero() {
				c.Timestamp = now
			}
			links.add(len(batch), c.Message)
			batch = append(batch, []any{release, len(batch), repo, c.ID, c.Message, c.AuthorName, c.Email, c.Timestamp, c.Patch})
		}
		_, err = tx.CopyFrom(ctx, pgx.Identifier{"release_commits"},
			[]string{"release_id", "position", "repository_id", "revision", "message", "author_name", "author_email", "committed_at", "patch_set"}, pgx.CopyFromRows(batch))
		if err != nil {
			return err
		}
		if len(links.numbers) > 0 {
			if err := links.apply(ctx, tx, org, release); err != nil {
				return err
			}
		}
	}
	for _, r := range in.Refs {
		id, ok := repos[r.Repository]
		if !ok {
			return httpapi.Invalid("refs", "Invalid repository names: "+r.Repository)
		}
		heads[id] = r.Commit
	}
	var ids []int64
	var revisions []string
	for id, revision := range heads {
		ids = append(ids, id)
		revisions = append(revisions, revision)
	}
	_, err = tx.Exec(ctx, `insert into release_heads (release_id, repository_id, revision)
		select $1, unnest($2::bigint[]), unnest($3::text[])
		on conflict (release_id, repository_id) do update set revision = excluded.revision`, release, ids, revisions)
	return err
}

func (s *Service) setCommits(w http.ResponseWriter, r *http.Request) error {
	var in input
	if err := httpapi.ReadUpTo(maxBody, w, r, &in.Commits); err != nil {
		return err
	}
	if err := in.prepare(identity.From(r.Context()).Organization.ID); err != nil {
		return err
	}
	return s.apply(w, r, in, http.StatusOK)
}

const repoJSON = `json_build_object('id', b.id::text, 'name', b.name, 'url', b.url,
	'dateCreated', b.created_at, 'provider', b.provider, 'status', 'active',
	'integrationId', null, 'externalSlug', b.external_slug, 'externalId', null)`

func (s *Service) repository(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Name         string
		URL          *string
		Provider     map[string]string
		ExternalSlug *string
	}
	if err := httpapi.Read(w, r, &in); err != nil {
		return err
	}
	if !ValidVersion(in.Name) || in.URL != nil && !text(*in.URL, 2048) || in.ExternalSlug != nil && !text(*in.ExternalSlug, 255) {
		return httpapi.Invalid("name", "Check the repository name, URL and external slug")
	}
	if len(in.Provider) == 0 {
		in.Provider = map[string]string{"id": "unknown", "name": "Unknown Provider"}
	}
	if !ValidVersion(in.Provider["id"]) || !ValidVersion(in.Provider["name"]) || len(in.Provider) != 2 {
		return httpapi.Invalid("provider", "Enter a provider id and name")
	}
	var result json.RawMessage
	err := s.db.QueryRow(r.Context(), `insert into repositories as b (organization_id, name, url, provider, external_slug)
		values ($1,$2,$3,$4,$5) on conflict do nothing returning `+repoJSON,
		identity.From(r.Context()).Organization.ID, in.Name, in.URL, in.Provider, in.ExternalSlug).Scan(&result)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.Fail(http.StatusConflict, "A repository with this name already exists")
	}
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusCreated, result)
}

const deployJSON = `json_build_object('id', d.id::text, 'name', d.name, 'url', d.url,
	'environment', d.environment, 'dateStarted', d.started_at, 'dateFinished', d.finished_at)`

const deployQuery = `select ` + deployJSON + ` from deploys d`

func (s *Service) deploy(w http.ResponseWriter, r *http.Request) error {
	release, err := s.find(r)
	if err != nil {
		return err
	}
	var in struct {
		Projects     bounded[string]
		Environment  string
		Name         *string
		URL          *string
		DateStarted  *time.Time
		DateFinished *time.Time
	}
	if err := httpapi.Read(w, r, &in); err != nil {
		return err
	}
	for _, project := range in.Projects {
		if !slices.ContainsFunc(release.Projects, func(p Project) bool { return p.Slug == project }) {
			return httpapi.Invalid("projects", "Choose a project of this release")
		}
	}
	if in.Projects != nil && len(in.Projects) == 0 {
		return httpapi.Invalid("projects", "Choose at least one project")
	}
	for _, date := range []*time.Time{in.DateStarted, in.DateFinished} {
		if date != nil && (date.UTC().Year() < 1 || date.UTC().Year() > 9999) {
			return httpapi.Invalid("dateFinished", "Check the deploy dates")
		}
	}
	if !ValidVersion(in.Environment) || !text(in.Environment, 64) || in.Environment == "None" || strings.ContainsAny(in.Environment, " /") {
		return httpapi.Invalid("environment", "Enter an environment of up to 64 characters without spaces or slashes")
	}
	if in.Name != nil && !text(*in.Name, 64) || in.URL != nil && !text(*in.URL, 2048) {
		return httpapi.Invalid("name", "Check the deploy name and URL")
	}
	var result json.RawMessage
	err = s.db.QueryRow(r.Context(), `with target as (
		update releases set used_on = (now() at time zone 'utc')::date where id = $1 returning id
	), added as (
		insert into deploys (release_id, environment, name, url, started_at, finished_at)
		select id, $2, $3, $4, $5, coalesce($6, now()) from target returning *
	), links as (
		insert into deploy_projects (deploy_id, project_id)
		select d.id, p.id from added d join release_projects rp on d.release_id = rp.release_id
		join `+identity.Projects(r.Context())+` p on p.id = rp.project_id where $7::text[] is null or p.slug = any($7)
	) select `+deployJSON+` from added d`,
		release.ID, in.Environment, in.Name, in.URL, in.DateStarted, in.DateFinished, []string(in.Projects)).Scan(&result)
	if errors.Is(err, pgx.ErrNoRows) {
		return httpapi.ErrNotFound
	}
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusCreated, result)
}
