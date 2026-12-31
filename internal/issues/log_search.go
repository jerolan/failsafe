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

// Resolve Sentry's public log aliases before choosing an operator. Only
// explicitly reserved names bypass ordinary user attributes.
func logSearchKey(raw string) (string, error) {
	key, array := strings.CutSuffix(raw, "[*]")
	unsupported := func() (string, error) {
		return "", httpapi.Invalid("query", "Unsupported search field: "+raw)
	}
	switch key {
	case "level", "severity_text", "log.severity_text":
		key = "severity"
	case "log.severity_number":
		key = "severity_number"
	case "log.body":
		key = "message"
	case "message", "severity", "severity_number", "trace", "span_id", "service", "environment", "host":
		// Scalar columns on the log row.
	case "browser.name", "browser.version", "message.template", "trace.parent_span_id", "sdk.name", "sdk.version", "origin":
		key = "sentry." + key
	case "replay.id", "replay_id":
		key = "sentry.replay_id"
	case "has", "is", "id", "timestamp", "timestamp_precise", "observed_timestamp", "payload_size",
		"organization.id", "project", "project.id", "project_id", "project.name", "project.slug",
		"sentry.item_type", "sentry.organization_id", "release", "release.stage", "release.version", "release.package", "release.build":
		return unsupported()
	default:
		if !strings.HasPrefix(key, "message.parameter.") {
			return raw, nil
		}
		return "sentry." + raw, nil
	}
	if array {
		return unsupported()
	}
	return key, nil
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
		key, err := logSearchKey(m[2])
		if err != nil {
			return "", err
		}
		// Sentry string fields such as sdk.version can look numeric.
		stringAlias := key != m[2] && strings.HasPrefix(key, "sentry.") && !strings.HasPrefix(m[2], "message.parameter.")
		op, raw := m[3], m[4]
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
			case key == "severity_number":
				n, err := strconv.ParseInt(value, 10, 32)
				if err != nil {
					return "", httpapi.Invalid("query", "Unsupported search: severity_number requires an integer")
				}
				comparison := op
				if comparison == "" {
					comparison = "="
				}
				predicate = "severity::integer" + comparison + a.bind(int32(n))
			case key == "severity" || key == "trace" || key == "span_id":
				if op != "" {
					return "", invalid
				}
				switch key {
				case "severity":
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
				if op != "" || raw[0] == '[' {
					return "", invalid
				}
				x := "attributes->" + a.bind(strings.TrimSuffix(key, "[*]")) + "::text->'value'"
				pattern := a.bind(strings.ReplaceAll(logLiteral.Replace(v), "*", "%"))
				predicate = "exists(select from jsonb_array_elements_text(case when jsonb_typeof(" + x + ")='array' then " + x + " end) element where element like " + pattern + ")"
			case op != "":
				if field != "" || stringAlias || !logNumber.MatchString(value) {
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
				if !stringAlias && (logNumber.MatchString(value) || value == "true" || value == "false") {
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
