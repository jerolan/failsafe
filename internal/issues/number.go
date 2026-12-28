package issues

import "github.com/jerolan/failsafe/internal/issuefix"

func ShortID(slug string, n int64) string { return issuefix.ShortID(slug, n) }

func parseNumber(text string) (string, int64) { return issuefix.Parse(text) }

const byNumber = `and i.id = (select coalesce(requested.redirected_to, requested.issue_id)
	from issue_numbers requested where requested.project_id = p.id and requested.number = $2) and (p.slug = $3 or exists (
	select from project_aliases a where a.organization_id = p.organization_id and a.project_id = p.id and a.slug = $3))`
