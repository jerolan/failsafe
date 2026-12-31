package issues

import (
	"encoding/hex"
	"encoding/json"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/jerolan/failsafe/internal/httpapi"
)

type logArgs []any

func (a *logArgs) bind(value any) string {
	*a = append(*a, value)
	return "$" + strconv.Itoa(len(*a))
}

func logLevelIndex(level string) int {
	level = strings.ToLower(level)
	if level == "warning" {
		level = "warn"
	}
	return slices.Index(logLevels, level)
}

var logTerm = regexp.MustCompile(`^(!?)(?:([a-zA-Z0-9_.-]+(?:\[\*\])?):)?(>=|<=|>|<)?("[^"\\]*"|\[[^\[\]"\\]+\]|[^[:space:]():!<>="\[\]\\]+)(?:[[:space:]]|$)`)
var logNumber = regexp.MustCompile(`^-?(0|[1-9][0-9]*)(\.[0-9]+)?$`)
var logLiteral = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

func (a *logArgs) search(query string) (string, error) {
	invalid := httpapi.Invalid("query", `Unsupported search. Use words, "quoted text", message:*text*, !key:value, key:[a,b], labels[*]:red or amount:>=10. Array membership accepts one value. Separate filters with spaces.`)
	if len(query) > 2048 || strings.ContainsRune(query, 0) {
		return "", invalid
	}
	var sql strings.Builder
	for query = strings.TrimSpace(query); query != ""; {
		m := logTerm.FindStringSubmatch(query)
		if m == nil || len(*a) > 100 {
			return "", invalid
		}
		query = strings.TrimSpace(query[len(m[0]):])
		key, op, raw := m[2], m[3], m[4]
		values := []string{raw}
		if raw[0] == '[' {
			if key == "" || op != "" {
				return "", invalid
			}
			values = strings.Split(raw[1:len(raw)-1], ",")
		}
		var alternatives []string
		for _, value := range values {
			value = strings.TrimSpace(value)
			if value == "" || len(*a) > 100 {
				return "", invalid
			}
			v := strings.Trim(value, `"`)
			field := map[string]string{"message": "body", "service": "service", "environment": "environment", "host": "host"}[key]
			var predicate string
			switch {
			case key == "":
				if op != "" || value == "OR" || value == "AND" || value == "NOT" || strings.Contains(value, "*") && value == v {
					return "", invalid
				}
				predicate = "body like " + a.bind("%"+logLiteral.Replace(v)+"%")
			case key == "has" || key == "is" || key == "project" || key == "timestamp":
				return "", invalid
			case key == "severity" || key == "level" || key == "trace" || key == "span_id":
				if op != "" {
					return "", invalid
				}
				switch key {
				case "severity", "level":
					i := logLevelIndex(v)
					if i < 0 {
						return "", httpapi.Invalid("query", "Choose trace, debug, info, warn, error or fatal for severity or level")
					}
					predicate = "(severity-1)/4=" + a.bind(i)
				case "trace":
					v = strings.ReplaceAll(v, "-", "")
					if _, err := hex.DecodeString(v); err != nil || len(v) != 32 {
						return "", httpapi.Invalid("query", "Choose a 32-digit hexadecimal trace ID")
					}
					predicate = "trace=" + a.bind(v) + "::text::uuid"
				case "span_id":
					if _, err := hex.DecodeString(v); err != nil || len(v) != 16 {
						return "", httpapi.Invalid("query", "Choose a 16-digit hexadecimal span ID")
					}
					predicate = "span=" + a.bind(strings.ToLower(v))
				}
			case strings.HasSuffix(key, "[*]"):
				switch strings.TrimSuffix(key, "[*]") {
				case "severity", "level", "trace", "span_id":
					return "", invalid
				}
				if op != "" || raw[0] == '[' {
					return "", invalid
				}
				x := "attributes->" + a.bind(strings.TrimSuffix(key, "[*]")) + "::text->'value'"
				pattern := a.bind(strings.ReplaceAll(logLiteral.Replace(v), "*", "%"))
				predicate = "exists(select from jsonb_array_elements_text(case when jsonb_typeof(" + x + ")='array' then " + x + " end) element where element like " + pattern + ")"
			case op != "":
				if field != "" || !logNumber.MatchString(value) {
					return "", invalid
				}
				x := "attributes->" + a.bind(key) + "::text->'value'"
				predicate = "case when jsonb_typeof(" + x + ")='number' then (" + x + ")::numeric " + op + " " + a.bind(v) + "::text::numeric end"
			case strings.Contains(v, "*"):
				if field == "" {
					x := "attributes->" + a.bind(key) + "::text"
					field = "case when jsonb_typeof(" + x + "->'value')='string' then " + x + "->>'value' end"
				}
				predicate = field + " like " + a.bind(strings.ReplaceAll(logLiteral.Replace(v), "*", "%"))
			case field != "":
				predicate = field + "=" + a.bind(v)
			default:
				var scalar any = v
				if logNumber.MatchString(value) || value == "true" || value == "false" {
					scalar = json.RawMessage(value)
				}
				data, _ := json.Marshal(map[string]any{key: map[string]any{"value": scalar}})
				predicate = "attributes @> " + a.bind(data) + "::jsonb"
			}
			alternatives = append(alternatives, predicate)
		}
		sql.WriteString(" and (" + strings.Join(alternatives, " or ") + ")")
		if m[1] != "" {
			sql.WriteString(" is not true")
		}
	}
	return sql.String(), nil
}
