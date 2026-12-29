package events

import (
	"regexp"
	"strings"
)

var (
	sqlStart = regexp.MustCompile(`(?i)^\s*(select|update|insert|delete|with|replace|merge|call|create|alter|drop|truncate|begin|commit|rollback|explain|show|set|savepoint|release|/\*.*\*/\s*select)\b`)
	sqlWord = regexp.MustCompile(`(?i)^[a-z_][a-z_0-9$]*`)
	sqlValue = regexp.MustCompile(`(?i)^(?:\$\d+|@\w+|:\w+|%(?:\(\w+\))?s|0x[\da-f]+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|\?)`)
	sqlOperator = regexp.MustCompile(`^(?:#>>|#>|#-|->>|->|@>|<@|\|\||&&|!~\*?|~\*|<>|!=|<=|>=|::|[-+*/%=<>(),.;~&|^!\[\]{}])`)
	dollarQuote = regexp.MustCompile(`^\$(?:[a-zA-Z_]\w*)?\$`)
	valueCast = regexp.MustCompile(`(?i)\? :: [a-z_]\w*(?: \[ \])?`)
	valueLists = regexp.MustCompile(`\b(IN|VALUES) \( \?(?: , \?)* \)(?: , \( \?(?: , \?)* \))*`)
)

// Consume a whole quoted token before looking for comments or operators.
// Doubling the terminator escapes it, including SQL Server's closing bracket.
func quotedSQL(text string, end byte, escapes bool) (string, string, bool) {
	for i := 1; i < len(text); i++ {
		if escapes && text[i] == '\\' {
			i++
			continue
		}
		if text[i] == end {
			if i+1 < len(text) && text[i+1] == end {
				i++
				continue
			}
			return text[1:i], text[i+1:], true
		}
	}
	return "", "", false
}

func sqlDescription(text, system string) string {
	mysql := strings.EqualFold(system, "mysql") || strings.EqualFold(system, "mariadb")
	var tokens strings.Builder
	var arrayDepth int
	previous := ""
	for {
		text = strings.TrimLeft(text, " \t\r\n\f")
		if text == "" {
			break
		}
		var token string
		switch {
		case strings.HasPrefix(text, "--") || text[0] == '#' && (mysql || !sqlOperator.MatchString(text)):
			_, text, _ = strings.Cut(text, "\n")
			continue
		case strings.HasPrefix(text, "/*"):
			var ok bool
			_, text, ok = strings.Cut(text[2:], "*/")
			if !ok {
				return "*"
			}
			continue
		case text[0] == '{':
			arrayDepth++
			text = text[1:]
			continue
		case text[0] == '}':
			if arrayDepth == 0 {
				return "*"
			}
			arrayDepth--
			token, text = "?", text[1:]
		case text[0] == '$' && dollarQuote.MatchString(text):
			quote := dollarQuote.FindString(text)
			var ok bool
			_, text, ok = strings.Cut(text[len(quote):], quote)
			if !ok {
				return "*"
			}
			token = "?"
		case text[0] == '\'' || text[0] == '"' || text[0] == '`' || text[0] == '[' && previous != "ARRAY" && !strings.HasPrefix(text, "[]"):
			end := text[0]
			if end == '[' {
				end = ']'
			}
			var ok bool
			token, text, ok = quotedSQL(text, end, mysql)
			if !ok {
				return "*"
			}
			if end == '\'' || mysql && end == '"' {
				token = "?"
			}
		case len(text) > 1 && strings.ContainsAny(text[:1], "eEbBnNxX") && text[1] == '\'':
			var ok bool
			_, text, ok = quotedSQL(text[1:], '\'', mysql || text[0] == 'e' || text[0] == 'E')
			if !ok {
				return "*"
			}
			token = "?"
		case sqlWord.MatchString(text):
			token = sqlWord.FindString(text)
			text = text[len(token):]
			upper := strings.ToUpper(token)
			switch upper {
			case "NULL", "TRUE", "FALSE":
				token = "?"
			case "FROM", "WHERE", "IN", "AND", "OR", "INTO", "VALUES", "JOIN", "ON", "LIMIT", "OFFSET", "AS", "BY", "ORDER", "GROUP", "ARRAY", "TO":
				token = upper
			default:
				if sqlStart.MatchString(token) {
					token = upper
				}
			}
		case sqlValue.MatchString(text):
			text = text[len(sqlValue.FindString(text)):]
			token = "?"
		case sqlOperator.MatchString(text):
			token = sqlOperator.FindString(text)
			text = text[len(token):]
		default:
			return "*"
		}
		if arrayDepth != 0 {
			continue
		}
		if previous == "SAVEPOINT" {
			token = "?"
		}
		if tokens.Len() == 0 && !sqlStart.MatchString(token) {
			return "*"
		}
		if tokens.Len() != 0 {
			tokens.WriteByte(' ')
		}
		tokens.WriteString(token)
		previous = token
	}
	if tokens.Len() == 0 || arrayDepth != 0 {
		return "*"
	}
	query := strings.TrimSuffix(tokens.String(), " ;")
	query = strings.ReplaceAll(query, " . ", ".")
	query = valueCast.ReplaceAllString(query, "?")
	return valueLists.ReplaceAllString(query, "$1 (?)")
}
