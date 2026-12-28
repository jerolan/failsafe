// Package sourcemaps owns the source maps that builds upload. With them, it
// finds the original places of the frames of an event.
package sourcemaps

import (
	"compress/gzip"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/klauspost/compress/zstd"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/projects"
	"github.com/jerolan/failsafe/internal/releases"
	"github.com/jerolan/failsafe/internal/schedule"
)

const (
	// chunkSize must be a power of two. A small one needs less memory.
	chunkSize = 8 << 20
	// maxUpload is the limit for one upload, which is a ZIP file.
	maxUpload = 256 << 20
	// chunkLife is the time that a build has between a chunk and its last use.
	chunkLife = 6 * time.Hour
	// uploadTime is the time for one request of a build.
	uploadTime = 5 * time.Minute
)

// Service stores source maps and uses them.
type Service struct {
	db      *pgxpool.Pool
	encoder *zstd.Encoder
	decoder *zstd.Decoder
	// chunks and uploads limit the memory of the requests in progress.
	chunks, uploads chan struct{}
	cache           *cache
	// loading limits the memory for files that are not in the cache.
	loading chan struct{}
}

// New returns the source map service.
func New(db *pgxpool.Pool) (*Service, error) {
	encoder, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(1))
	if err != nil {
		return nil, err
	}
	decoder, err := zstd.NewReader(nil, zstd.WithDecoderConcurrency(1), zstd.WithDecoderMaxMemory(maxFile))
	if err != nil {
		return nil, err
	}
	return &Service{
		db: db, encoder: encoder, decoder: decoder,
		chunks: make(chan struct{}, 4), uploads: make(chan struct{}, 1), cache: newCache(maxCache),
		loading: make(chan struct{}, 1),
	}, nil
}

// RegisterPublic adds the routes that sentry-cli uses.
func (s *Service) RegisterPublic(mux httpapi.Registrar, identities *identity.Service) {
	const path = "/api/0/organizations/{org}/"
	identities.Public(mux, "GET "+path+"chunk-upload/", identity.ManageReleases, s.settings)
	identities.Public(mux, "POST "+path+"chunk-upload/", identity.ManageReleases, s.receive)
	identities.Public(mux, "POST "+path+"artifactbundle/assemble/", identity.ManageReleases, s.assemble)
}

// settings tells sentry-cli how to send a large file in parts.
func (s *Service) settings(w http.ResponseWriter, r *http.Request) error {
	return httpapi.Write(w, http.StatusOK, map[string]any{
		// Without a host, sentry-cli uses the address that it knows.
		"url":       "/api/0/organizations/" + url.PathEscape(r.PathValue("org")) + "/chunk-upload/",
		"chunkSize": chunkSize, "chunksPerRequest": 1, "maxRequestSize": chunkSize, "maxFileSize": maxUpload,
		"concurrency": 2, "hashAlgorithm": "sha1", "compression": []string{"gzip"},
		"accept": []string{"release_files", "sources", "artifact_bundles", "artifact_bundles_v2"},
	})
}

// take waits for a free place, so many builds at the same time only get slower.
func take(ctx context.Context, places chan struct{}) (release func(), err error) {
	ctx, cancel := context.WithTimeout(ctx, uploadTime/2)
	defer cancel()
	select {
	case places <- struct{}{}:
		return func() { <-places }, nil
	case <-ctx.Done():
		return nil, httpapi.Fail(http.StatusServiceUnavailable, "The server has too many uploads. Try again later")
	}
}

// receive stores one chunk. Its file name is the checksum of its data.
func (s *Service) receive(w http.ResponseWriter, r *http.Request) error {
	// A slow connection needs more time than the server gives to other requests.
	control := http.NewResponseController(w)
	_ = control.SetReadDeadline(time.Now().Add(uploadTime))
	_ = control.SetWriteDeadline(time.Now().Add(uploadTime))
	release, err := take(r.Context(), s.chunks)
	if err != nil {
		return err
	}
	defer release()
	// Data that does not get smaller gets a little larger with gzip.
	r.Body = http.MaxBytesReader(w, r.Body, chunkSize+64<<10)
	form, err := r.MultipartReader()
	if err != nil {
		return httpapi.Fail(http.StatusBadRequest, "The chunks must be files in a form")
	}
	for count := 0; ; count++ {
		part, err := form.NextPart()
		if err == io.EOF && count > 0 {
			w.WriteHeader(http.StatusOK)
			return nil
		}
		if err == io.EOF {
			return httpapi.Fail(http.StatusBadRequest, "The form has no chunk")
		}
		if err != nil {
			return unreadable(err)
		}
		var data io.Reader = part
		switch part.FormName() {
		case "file":
		case "file_gzip":
			if data, err = gzip.NewReader(part); err != nil {
				return unreadable(err)
			}
		default:
			return httpapi.Fail(http.StatusBadRequest, "The form has an unknown field")
		}
		content, err := io.ReadAll(io.LimitReader(data, chunkSize+1))
		if err != nil {
			return unreadable(err)
		}
		if len(content) > chunkSize {
			return httpapi.Fail(http.StatusRequestEntityTooLarge, "The chunk is too large")
		}
		sum := sha1.Sum(content)
		if hex.EncodeToString(sum[:]) != strings.ToLower(part.FileName()) {
			return httpapi.Fail(http.StatusBadRequest, "The checksum of the chunk is not correct")
		}
		if _, err := s.db.Exec(r.Context(), `
			insert into upload_chunks (organization_id, checksum, data) values ($1, $2, $3)
			on conflict (organization_id, checksum) do update set created_at = now()`,
			identity.From(r.Context()).Organization.ID, sum[:], content); err != nil {
			return err
		}
	}
}

func unreadable(err error) error {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return httpapi.Fail(http.StatusRequestEntityTooLarge, "The chunk is too large")
	}
	return httpapi.Fail(http.StatusBadRequest, "The chunk is not complete")
}

// DeleteExpired removes the chunks of uploads that ended or stopped, and the
// files that nothing uses anymore.
//
// The names of a file go when no upload or event used the file for a number of
// days. A script stays with its source map, because events use only the map.
func (s *Service) DeleteExpired(ctx context.Context, db schedule.DB, days int) error {
	for _, table := range []string{"source_names", "project_sources"} {
		sameProject := ""
		if table == "project_sources" {
			sameProject = "m.project_id=n.project_id and m.bundle=n.bundle and "
		}
		if _, err := db.Exec(ctx, `
			with unused as materialized (select id from source_files where used_on < current_date - $1::int)
			delete from `+table+` n using unused where n.file_id = unused.id
			and not exists (
				select from `+table+` m join source_files f on f.id = m.file_id
				where f.used_on >= current_date - $1::int and `+sameProject+` m.organization_id = n.organization_id and m.debug_id = n.debug_id
			) and not exists (
				select from `+table+` m join source_files f on f.id = m.file_id
				where f.used_on >= current_date - $1::int and `+sameProject+` m.release_id = n.release_id and m.dist = n.dist and m.name = n.map_name
			)`, days); err != nil {
			return err
		}
	}
	if _, err := db.Exec(ctx, "delete from upload_chunks where created_at < now() - $1::interval", chunkLife); err != nil {
		return err
	}
	// An upload stores its files first and their names at its end. A file from
	// today can belong to an upload in progress.
	_, err := db.Exec(ctx, `
		delete from source_files f where used_on < current_date - 1
		and not exists (select from source_names n where n.file_id = f.id)
		and not exists (select from project_sources n where n.file_id = f.id)`)
	return err
}

// state is the answer that sentry-cli understands.
type state struct {
	State   string   `json:"state"`
	Missing []string `json:"missingChunks"`
	Detail  *string  `json:"detail"`
}

// assemble makes a file from its chunks and stores what it contains. A client
// first calls it to see which chunks are missing.
func (s *Service) assemble(w http.ResponseWriter, r *http.Request) error {
	var in struct {
		Checksum string
		Chunks   []string
		Projects []string
		Version  string
		Dist     string
	}
	if err := httpapi.Read(w, r, &in); err != nil {
		return err
	}
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(uploadTime))
	organizationID := identity.From(r.Context()).Organization.ID
	ids, err := projects.Resolve(r.Context(), s.db, organizationID, in.Projects...)
	if err != nil {
		return err
	}
	if len(in.Projects) == 0 || len(ids) != len(in.Projects) {
		return httpapi.Invalid("projects", "One or more projects are invalid")
	}
	if in.Version != "" && !releases.ValidVersion(in.Version) {
		return httpapi.Invalid("version", "The version of the release is not valid")
	}
	if len(in.Dist) > maxName || !httpapi.IsText(in.Dist) {
		return httpapi.Invalid("dist", "The dist is not valid")
	}
	checksum, err := parseChecksum(in.Checksum)
	if err != nil {
		return err
	}
	if len(in.Chunks) == 0 || len(in.Chunks) > maxUpload/chunkSize {
		return httpapi.Invalid("chunks", fmt.Sprintf("An upload must have from 1 to %d chunks", maxUpload/chunkSize))
	}
	chunks := make([][]byte, len(in.Chunks))
	for i, text := range in.Chunks {
		if chunks[i], err = parseChecksum(text); err != nil {
			return err
		}
	}
	// The chunks must stay until the upload ends.
	rows, err := s.db.Query(r.Context(), `
		update upload_chunks set created_at = now() where organization_id = $1 and checksum = any($2)
		returning checksum, length(data)`, organizationID, chunks)
	if err != nil {
		return err
	}
	sizes := map[string]int64{}
	var sum []byte
	var size int64
	if _, err := pgx.ForEachRow(rows, []any{&sum, &size}, func() error {
		sizes[hex.EncodeToString(sum)] = size
		return nil
	}); err != nil {
		return err
	}
	missing := []string{}
	file := &chunkReader{ctx: r.Context(), service: s, organizationID: organizationID, chunks: chunks, current: -1, offsets: []int64{0}}
	for i, chunk := range chunks {
		size, ok := sizes[hex.EncodeToString(chunk)]
		if !ok && !slices.Contains(missing, in.Chunks[i]) {
			missing = append(missing, in.Chunks[i])
		}
		file.offsets = append(file.offsets, file.offsets[i]+size)
	}
	if len(missing) > 0 {
		return httpapi.Write(w, http.StatusOK, state{State: "not_found", Missing: missing})
	}
	release, err := take(r.Context(), s.uploads)
	if err != nil {
		return err
	}
	defer release()
	target := target{organizationID: organizationID, projects: ids, version: in.Version, dist: in.Dist}
	err = file.verify(checksum)
	for attempt := 0; err == nil && attempt < 3; attempt++ {
		err = s.store(r.Context(), target, file)
		// Someone removed the last other use of an equal file after this
		// upload found it. The next attempt stores the file again.
		var pgErr *pgconn.PgError
		if !errors.As(err, &pgErr) || pgErr.ConstraintName != "project_sources_file_id_fkey" {
			break
		}
		if attempt < 2 {
			err = nil
		}
	}
	if file.err != nil {
		return file.err // The file is not the problem.
	}
	var invalid invalidUpload
	if errors.As(err, &invalid) {
		detail := "Failsafe cannot use this upload: " + string(invalid)
		return httpapi.Write(w, http.StatusOK, state{State: "error", Missing: missing, Detail: &detail})
	}
	if err != nil {
		return err
	}
	return httpapi.Write(w, http.StatusOK, state{State: "ok", Missing: missing})
}

func parseChecksum(text string) ([]byte, error) {
	sum, err := hex.DecodeString(text)
	if err != nil || len(sum) != sha1.Size {
		return nil, httpapi.Fail(http.StatusBadRequest, "A checksum is not SHA-1")
	}
	return sum, nil
}

// chunkReader reads chunks as one file. It keeps one of them in memory.
type chunkReader struct {
	ctx            context.Context
	service        *Service
	organizationID int64
	chunks         [][]byte
	offsets        []int64 // of each chunk, and the size at the end
	current        int
	data           []byte
	err            error // of the database
}

func (c *chunkReader) size() int64 { return c.offsets[len(c.offsets)-1] }

func (c *chunkReader) ReadAt(p []byte, at int64) (int, error) {
	n := 0
	for n < len(p) {
		if at < 0 || at >= c.size() {
			return n, io.EOF
		}
		i, exact := slices.BinarySearch(c.offsets, at)
		if !exact {
			i--
		}
		for i+1 < len(c.offsets) && c.offsets[i+1] == at { // after an empty chunk
			i++
		}
		if i != c.current {
			c.current = -1
			if err := c.service.db.QueryRow(c.ctx, "select data from upload_chunks where organization_id = $1 and checksum = $2", c.organizationID, c.chunks[i]).Scan(&c.data); err != nil {
				c.err = err
				return n, err
			}
			c.current = i
		}
		copied := copy(p[n:], c.data[at-c.offsets[i]:])
		n, at = n+copied, at+int64(copied)
	}
	return n, nil
}

func (c *chunkReader) verify(checksum []byte) error {
	sum := sha1.New()
	if _, err := io.Copy(sum, io.NewSectionReader(c, 0, c.size())); err != nil {
		return err
	}
	if !slices.Equal(sum.Sum(nil), checksum) {
		return invalidUpload("its checksum is not correct")
	}
	return nil
}

// target is what an upload belongs to.
type target struct {
	organizationID int64
	projects       []int64
	version, dist  string
}

// store saves the files, and then all their names together. Thus an event sees
// the complete upload or nothing of it.
func (s *Service) store(ctx context.Context, to target, file *chunkReader) error {
	upload, err := openUpload(file, file.size())
	if err != nil {
		return err
	}
	if to.version == "" && releases.ValidVersion(upload.manifest.Release) {
		to.version = upload.manifest.Release
	}
	if to.dist == "" && len(upload.manifest.Dist) <= maxName && httpapi.IsText(upload.manifest.Dist) {
		to.dist = upload.manifest.Dist
	}
	names := map[any]name{}
	add := func(f sourceFile, id int64) {
		n := name{file: id, isMap: f.isMap, name: f.name}
		if f.mapName != "" {
			n.mapName = &f.mapName
		}
		if f.debugID != nil {
			n.debugID = f.debugID
			names[[2]any{*f.debugID, f.isMap}] = n
		}
		if to.version != "" {
			n.debugID, n.dist = nil, to.dist
			names[f.name] = n
		}
	}
	if err := upload.each(func(f sourceFile) error {
		id, err := s.save(ctx, to.organizationID, f.content)
		if err == nil {
			add(f, id)
		}
		return err
	}); err != nil {
		return err
	}
	if len(names) == 0 {
		return invalidUpload("its files have no debug IDs and no release. Run \"sentry-cli sourcemaps inject\" before the upload, or use --release")
	}
	all := make([]name, 0, len(names))
	for _, n := range names {
		all = append(all, n)
	}
	// Uploads at the same time change equal rows in the same order.
	slices.SortFunc(all, func(a, b name) int { return strings.Compare(a.key(), b.key()) })
	return pgx.BeginFunc(ctx, s.db, func(tx pgx.Tx) error {
		var releaseID *int64
		if to.version != "" {
			id, err := releases.Ensure(ctx, tx, to.organizationID, to.version, to.projects)
			if err != nil {
				return err
			}
			releaseID = &id
		}
		batch := &pgx.Batch{}
		slices.Sort(to.projects)
		for _, project := range to.projects {
			for _, n := range all {
				if n.debugID == nil {
					batch.Queue(`
						insert into project_sources (file_id, organization_id, is_map, release_id, dist, name, map_name, project_id) values ($1, $2, $3, $4, $5, $6, $7, $8)
						on conflict (project_id, release_id, dist, name)
						do update set uploaded_at = now(), file_id = excluded.file_id, is_map = excluded.is_map, map_name = excluded.map_name, bundle = excluded.bundle`,
						n.file, to.organizationID, n.isMap, releaseID, n.dist, n.name, n.mapName, project)
					continue
				}
				batch.Queue(`
					insert into project_sources (file_id, organization_id, is_map, debug_id, name, map_name, project_id) values ($1, $2, $3, $4, $5, $6, $7)
					on conflict (project_id, debug_id, is_map)
					do update set file_id = excluded.file_id, name = excluded.name, map_name = excluded.map_name, bundle = excluded.bundle`,
					n.file, to.organizationID, n.isMap, n.debugID, n.name, n.mapName, project)
			}
		}
		return tx.SendBatch(ctx, batch).Close()
	})
}

// save stores the content once and returns its ID.
func (s *Service) save(ctx context.Context, organizationID int64, content []byte) (int64, error) {
	sum := sha256.Sum256(content)
	legacy := sha1.Sum(content)
	var id int64
	// Most files of a new version are equal to the last version.
	err := s.db.QueryRow(ctx, "update source_files set used_on = current_date, sha1 = $3 where organization_id = $1 and checksum = $2 returning id", organizationID, sum[:], legacy[:]).Scan(&id)
	if !errors.Is(err, pgx.ErrNoRows) {
		return id, err
	}
	err = s.db.QueryRow(ctx, `
		insert into source_files (organization_id, checksum, size, data, sha1) values ($1, $2, $3, $4, $5)
		on conflict (organization_id, checksum) do update set used_on = current_date returning id`,
		organizationID, sum[:], len(content), s.encoder.EncodeAll(content, nil), legacy[:]).Scan(&id)
	return id, err
}

// key sorts the names of an upload.
func (n name) key() string {
	if n.debugID != nil {
		return fmt.Sprintf("%x %t", *n.debugID, n.isMap)
	}
	return n.name
}
