package releases

import (
	"context"
	"regexp"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/issuefix"
)

var (
	markdownLink = regexp.MustCompile(`\[([^\]\n]+)\]\([^)]*\)`)
	statement    = regexp.MustCompile(`(?i)\b(?:fix(?:es|ed)?|clos(?:e|es|ed)|resolv(?:e|es|ed)):?[[:space:]]+([a-z0-9_,[:space:]-]+)`)
	shortID      = regexp.MustCompile(`(?i)\b[a-z0-9_-]+-[a-z0-9]+\b`)
)

type reference struct {
	slug   string
	number int64
}

func fixes(message string) map[reference]bool {
	refs := map[reference]bool{}
	for _, match := range statement.FindAllStringSubmatch(markdownLink.ReplaceAllString(message, "$1"), -1) {
		for _, id := range shortID.FindAllString(match[1], -1) {
			slug, n := issuefix.Parse(id)
			if n > 0 {
				refs[reference{slug, n}] = true
			}
		}
	}
	return refs
}

type references struct {
	positions []int32
	slugs     []string
	numbers   []int64
}

func (r *references) add(position int, message string) {
	for ref := range fixes(message) {
		r.positions = append(r.positions, int32(position))
		r.slugs = append(r.slugs, ref.slug)
		r.numbers = append(r.numbers, ref.number)
	}
}

func (r references) apply(ctx context.Context, tx pgx.Tx, org, release int64) error {
	if _, err := tx.Exec(ctx, "lock table issues in row exclusive mode"); err != nil {
		return err
	}
	// Match current and historical slugs only in accessible release projects.
	targets := `with names as (
	select p.id,p.slug from release_projects rp join ` + identity.Projects(ctx) + ` p on p.id=rp.project_id
	where rp.release_id=$1 and p.organization_id=$2
	union all select p.id,a.slug from release_projects rp join ` + identity.Projects(ctx) + ` p on p.id=rp.project_id
	join project_aliases a on a.project_id=p.id and a.organization_id=$2
	where rp.release_id=$1 and p.organization_id=$2
), targets as (
	select distinct i.id, ref.pos from unnest($3::int[], $4::text[], $5::bigint[]) ref(pos,slug,num)
	join names p on p.slug=ref.slug join issue_numbers n on n.project_id=p.id and n.number=ref.num
	join issues i on i.id=coalesce(n.redirected_to,n.issue_id) and i.project_id=p.id and i.event_count>0
) `

	args := []any{release, org, r.positions, r.slugs, r.numbers}
	// Wait in issue order before reading existing links in a fresh snapshot.
	if _, err := tx.Exec(ctx, targets+`select id from issues where id in (select id from targets)
		order by id for no key update`, args...); err != nil {
		return err
	}
	if _, err := tx.Exec(ctx, targets+`insert into fixing_commits(repository_id,revision,message,author_name,committed_at)
		select repository_id,revision,message,author_name,committed_at from release_commits
		where release_id=$1 and position in (select pos from targets)
		order by repository_id,revision on conflict do nothing`, args...); err != nil {
		return err
	}
	rows, err := tx.Query(ctx, targets+`, added as (
		insert into issue_commits(issue_id,commit_id,version)
		select t.id,f.id,r.version from targets t join release_commits c on c.release_id=$1 and c.position=t.pos
		join releases r on r.id=c.release_id join fixing_commits f on f.repository_id=c.repository_id and f.revision=c.revision
		where not exists (select from issue_numbers n join issue_commits l on l.issue_id=n.issue_id
			where n.redirected_to=t.id and l.commit_id=f.id)
		on conflict do nothing returning issue_id
	) select distinct issue_id from added`, args...)
	if err != nil {
		return err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil || len(ids) == 0 {
		return err
	}
	var version string
	var created time.Time
	if err := tx.QueryRow(ctx, `select version,created_at from releases where id=$1`, release).Scan(&version, &created); err != nil {
		return err
	}
	// A named boundary needs no project-specific Next release lookup.
	_, err = tx.Exec(ctx, issuefix.Store, ids, version, created, "release", int64(0))
	return err
}
