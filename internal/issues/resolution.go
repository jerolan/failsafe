package issues

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/jerolan/failsafe/internal/httpapi"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/releases"
)

// Resolution is the release part of Sentry's statusDetails.
type Resolution struct {
	InRelease     string `json:"inRelease,omitempty"`
	InNextRelease bool   `json:"inNextRelease,omitempty"`
}

type releaseFix struct {
	project int64
	version string
	created time.Time
	kind    string
}

// Commit uploads lock releases before issues. Find the project without an
// issue lock here and recheck the entire selection after locking the issues.
func lockRelease(ctx context.Context, tx pgx.Tx, ids []int64, filter int64, status string, details *Resolution) (*releaseFix, error) {
	if status != "resolved" || (details.InNextRelease && details.InRelease != "") {
		return nil, httpapi.Invalid("statusDetails", "Choose one release for a resolved issue")
	}
	version := details.InRelease
	if details.InNextRelease {
		version = "latest"
	}
	if !releases.ValidVersion(version) {
		return nil, httpapi.Invalid("statusDetails", "Enter a valid release version")
	}
	var project int64
	err := tx.QueryRow(ctx, `select p.id from issues i join `+identity.Projects(ctx)+` p on p.id=i.project_id
		where i.id=any($1) and i.event_count>0 and p.organization_id=$2 and ($3::bigint=0 or p.id=$3)
		order by i.id limit 1`, ids, identity.From(ctx).Organization.ID, filter).Scan(&project)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpapi.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	// Current uses the project date order. Next uses the greatest
	// semantic version when the project follows semantic versioning.
	var created time.Time
	var semantic bool
	err = tx.QueryRow(ctx, `with scheme as materialized (select $3::boolean and project_uses_semver($1) as semantic)
		select r.version,r.created_at,semantic from release_projects rp join releases r on r.id=rp.release_id, scheme
		where rp.project_id=$1 and ($2='latest' or r.version=$2)
		order by (case when semantic then release_key(r.version) end) collate "C" desc nulls last,
			coalesce(r.released_at,r.created_at) desc,r.id desc limit 1 for share of r`,
		project, version, details.InNextRelease).Scan(&version, &created, &semantic)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, httpapi.Invalid("statusDetails", "No matching release in this project")
	}
	if err != nil {
		return nil, err
	}
	kind := "release"
	switch {
	case semantic:
		kind = "next_semver"
	case details.InNextRelease:
		kind = "next"
	default:
		details.InRelease = version
	}
	return &releaseFix{project, version, created, kind}, nil
}
