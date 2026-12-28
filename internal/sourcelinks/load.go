package sourcelinks

import (
	"context"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Load uses the selected event's release, which may differ from the one
// that introduced the issue. Absolute and more specific roots win.
func Load(ctx context.Context, db *pgxpool.Pool, project int64, version string) ([]Rule, error) {
	rows, err := db.Query(ctx, `select m.id,b.name,m.url,m.provider,m.branch,m.stack_root,m.source_root,coalesce(h.revision,'')
		from source_links m join projects p on p.id=m.project_id
		join repositories b on b.id=m.repository_id and b.organization_id=p.organization_id
		left join releases r on r.organization_id=p.organization_id and r.version=$2
			and exists(select from release_projects rp where rp.release_id=r.id and rp.project_id=p.id)
		left join release_heads h on h.release_id=r.id and h.repository_id=b.id
		where m.project_id=$1 order by (m.stack_root ~ '^(/|[A-Za-z]:/)') desc, length(m.stack_root) desc, m.id`, project, version)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Rule])
}
