package issues

import (
	"math"
	"strings"
)

const digits = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// ShortID qualifies a project counter with the current slug.
func ShortID(slug string, n int64) string {
	var buf [13]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = digits[n%32]
		n /= 32
	}
	return strings.ToUpper(slug) + "-" + string(buf[i:])
}

func parseNumber(text string) (string, int64) {
	text = strings.TrimPrefix(strings.ToLower(strings.TrimSpace(text)), "issue:")
	i := strings.LastIndexAny(text, "-_")
	if i <= 0 || strings.ContainsAny(text, " \x00") {
		return "", 0
	}
	var n int64
	for _, ch := range strings.ToUpper(text[i+1:]) {
		d := int64(strings.IndexRune(digits, ch))
		if d < 0 || n > (math.MaxInt64-d)/32 {
			return "", 0
		}
		n = n*32 + d
	}
	return text[:i], n
}

const byNumber = `and i.id = (select coalesce(requested.redirected_to, requested.issue_id)
	from issue_numbers requested where requested.project_id = p.id and requested.number = $2) and (p.slug = $3 or exists (
	select from project_aliases a where a.organization_id = p.organization_id and a.project_id = p.id and a.slug = $3))`
