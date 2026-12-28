package issues

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/events"
	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
)

type commit struct {
	ID      string    `json:"id"`
	Message string    `json:"message"`
	Author  string    `json:"authorName"`
	Date    time.Time `json:"dateCreated"`
}

const firstCommits = ` from issues i join active_projects p on p.id=i.project_id
	join releases r on r.id=i.first_release_id and r.organization_id=p.organization_id
	join release_commits c on c.release_id=r.id where i.id=$1 order by c.position`

func (s *Service) commits(w http.ResponseWriter, r *http.Request) error {
	issue, err := s.find(r)
	if err != nil {
		return err
	}
	rows, err := s.db.Query(r.Context(), `select c.revision,c.message,c.author_name,c.committed_at,c.author_email`+firstCommits, issue.ID)
	if err != nil {
		return err
	}
	// Preserve the repository metadata supplied by the release uploader.
	type publicCommit struct {
		commit
		Email string `json:"authorEmail"`
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[publicCommit])
	if err != nil {
		return err
	}
	return httpapi.Write(w, 200, items)
}

type fix struct {
	ID      string `json:"id"`
	Message string `json:"message"`
	Author  string `json:"authorName"`
	Version string `json:"version"`
}

func (s *Service) fixingCommits(ctx context.Context, id int64) ([]fix, error) {
	rows, err := s.db.Query(ctx, `select f.revision,f.message,f.author_name,l.version
		from issue_numbers n join active_projects p on p.id=n.project_id
		join issue_commits l on l.issue_id=n.issue_id join fixing_commits f on f.id=l.commit_id
		join repositories b on b.id=f.repository_id and b.organization_id=p.organization_id
		where n.issue_id=$1 or n.redirected_to=$1 order by f.committed_at desc,f.id desc limit 100`, id)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[fix])
}

type change struct {
	commit
	Match string `json:"match,omitempty"`
	email string
}

func components(path string) []string {
	return strings.FieldsFunc(strings.ToLower(path), func(r rune) bool { return r == '/' || r == '\\' })
}

func score(file, frame []string) int {
	n := 0
	for n < min(len(file), len(frame)) && file[len(file)-1-n] == frame[len(frame)-1-n] {
		n++
	}
	if n == 1 && len(file) > 1 {
		return 0
	}
	return n
}

// ReadDetail already puts the newest calls first. Fall back to library
// calls only when no frame is marked as application code.
func framePaths(detail events.Detail) [][]string {
	var all, app [][]string
	for _, exception := range detail.Exceptions {
		for _, call := range exception.Frames {
			path := call.File
			if path == "" {
				path = call.Path
			}
			if len(all) < 25 {
				all = append(all, components(path))
			}
			if call.InApp {
				app = append(app, components(path))
				if len(app) == 25 {
					return app
				}
			}
		}
	}
	if len(app) > 0 {
		return app
	}
	return all
}

// Keep the strongest suffix for each frame, breaking ties in release order.
func (s *Service) changes(ctx context.Context, id int64, detail events.Detail) ([]change, error) {
	frames := framePaths(detail)
	type candidate struct {
		index int
		path  string
	}
	best := make([]int, len(frames))
	matches := make([][]candidate, len(frames))
	rows, err := s.db.Query(ctx, `select c.revision,c.message,c.author_name,c.author_email,c.committed_at,c.patch_set`+firstCommits, id)
	if err != nil {
		return nil, err
	}
	var result []change
	var item change
	var files []struct{ Path string }
	_, err = pgx.ForEachRow(rows, []any{&item.ID, &item.Message, &item.Author, &item.email, &item.Date, &files}, func() error {
		for _, file := range files {
			parts := components(file.Path)
			for i, frame := range frames {
				n := score(parts, frame)
				if n == 0 || n < best[i] {
					continue
				}
				if n > best[i] {
					best[i], matches[i] = n, nil
				}
				if len(matches[i]) < 5 && !slices.ContainsFunc(matches[i], func(c candidate) bool { return c.index == len(result) }) {
					matches[i] = append(matches[i], candidate{len(result), file.Path})
				}
			}
		}
		result = append(result, item)
		return nil
	})
	if err != nil {
		return nil, err
	}
	remaining := 5
	for _, group := range matches {
		for _, c := range group {
			if result[c.index].Match == "" && remaining > 0 {
				result[c.index].Match = c.path
				remaining--
			}
		}
	}
	return result, nil
}

// Only the IDs of eligible members reach the picker. Without SMTP a member
// cannot confirm a primary address, so accept that address on those servers.
func (s *Service) suspectAuthors(ctx context.Context, issue int64, changes []change) ([]string, error) {
	var emails []string
	for _, c := range changes {
		if c.Match != "" && c.email != "" {
			emails = append(emails, strings.ToLower(c.email))
		}
	}
	if len(emails) == 0 {
		return nil, nil
	}
	actor := identity.From(ctx)
	rows, err := s.db.Query(ctx, `select u.id::text from (`+eligible+`) choices
		join members m on m.id=choices.member_id join users u on u.id=m.user_id
		where ((u.email_confirmed or not $4) and lower(u.email)=any($5))
		or exists(select from secondary_emails a where a.user_id=u.id and a.confirmed and lower(a.email)=any($5))`,
		[]int64{issue}, actor.Organization.ID, actor.OpenMembership, s.smtp, emails)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
