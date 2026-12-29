package events

import (
	"strings"
	"testing"
	"unicode/utf8"

	"github.com/jerolan/failsafe/internal/privacy"
)

func FuzzSpanContainer(f *testing.F) {
	f.Add(`{"items":[{"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","span_id":"bbbbbbbbbbbbbbbb","start_timestamp":1,"end_timestamp":2,"name":"task","status":"ok"}]}`)
	f.Fuzz(func(t *testing.T, data string) {
		for _, s := range ReadSpans([]byte(data), privacy.Settings{}, 1) {
			if s.Duration < 0 || len(s.SpanID) != 8 || s.TraceID == [16]byte{} {
				t.Fatal("invalid span")
			}
		}
	})
}

func FuzzSpanDescription(f *testing.F) {
	f.Add("db", "select * from users where id in (12,34)")
	f.Add("http.client", "GET https://user:password@example.com/order?id=12")
	f.Fuzz(func(t *testing.T, op, text string) {
		var span Span
		span.Op = strings.ToValidUTF8(op, "")
		span.setGroup(text, "", "", privacy.Settings{})
		s := span.Description
		literal := "secret_marker" + strings.ReplaceAll(text, "'", "''")
		query := querySpan("postgresql", "SELECT id FROM users WHERE name='"+literal+"'")
		if strings.Contains(query.Description, "secret_marker") || string(query.Group) != string(querySpan("postgresql", "SELECT id FROM users WHERE name=?").Group) {
			t.Fatal("a literal escaped or changed the group")
		}
		if strings.ContainsRune(s, 0) || !utf8.ValidString(s) || utf8.RuneCountInString(s) > 200 {
			t.Fatal("invalid description")
		}
	})
}

func TestContainerWorkLimit(t *testing.T) {
	if !withinSpanBudget([]byte(`{"items":["`+strings.Repeat(",", 3000000)+`"]}`)) {
		t.Fatal("punctuation inside a string counted as values")
	}
	if withinSpanBudget([]byte(`{"items":[`+strings.Repeat("1,", 3000000)+`2]}`)) {
		t.Fatal("accepted more than three million values")
	}
}

func TestScrubSpanDescriptions(t *testing.T) {
	for _, tc := range []struct{ op, text, want string }{
		{"db", "select email from users where id in (42, 981)", "SELECT email FROM users WHERE id IN (?)"},
		{"db.sql", "SELECT email FROM users WHERE id IN ('a''b')", "SELECT email FROM users WHERE id IN (?)"},
		{"db", "SELECT $$private$$", "SELECT ?"},
		{"db", "SELECT 'unclosed", "*"},
		{"http.client", "GET https://me:secret@api.shop.example/orders?token=secret", "GET https://*.shop.example"},
		{"http.client", "GET https://203.0.113.7/path", "GET https://*.*.*.*"},
		{"resource.img", "https://example.com/tenant/me/profile.png?token=secret", "https://example.com/*/*.png"},
		{"resource.script", "/assets/app.abcdef123.js", "/assets/app.*.js"},
		{"db.redis", "GET account:private", "GET *"},
		{"cache", "not-a-command private", "*"},
	} {
		if got := spanDescription(tc.op, tc.text, "", privacy.Settings{}); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.op, got, tc.want)
		}
	}
}

func querySpan(system, text string) Span {
	var s Span
	s.Op = "db.sql.query"
	s.setGroup(text, system, "", privacy.Settings{})
	return s
}

func TestORMGroups(t *testing.T) {
	for _, tc := range []struct{ orm, system, query, equivalent, table string }{
		{"Django", "postgresql", `SELECT "auth_user"."id" FROM "auth_user" WHERE "auth_user"."id" = %s`, `SELECT auth_user.id FROM auth_user WHERE auth_user.id = %(id)s`, "auth_user"},
		{"Rails", "postgresql", `/*application='secret'*/ SELECT "users".* FROM "users" WHERE "users"."id" = $1 LIMIT $2`, `SELECT users.* FROM users WHERE users.id = 123 LIMIT 1`, "users"},
		{"Prisma", "postgresql", `SELECT "public"."Account"."id" FROM "public"."Account" WHERE "id" IN ($1::uuid,$2::uuid)`, `SELECT public.Account.id FROM public.Account WHERE id IN ('secret')`, "Account"},
		{"Hibernate", "", `select u1_0.id,u1_0.email from "users" u1_0 where u1_0.email=?`, `select u1_0.id,u1_0.email from users u1_0 where u1_0.email='secret' -- secret`, "users"},
		{"SQLAlchemy", "postgresql", `SELECT users.id AS users_id FROM users WHERE users.id = :id`, `SELECT users.id AS users_id FROM users WHERE users.id = %(id_1)s`, "users"},
		{"Sequelize", "mysql", "SELECT `User`.`id` FROM `users` AS `User` WHERE `User`.`name` = 'secret'", `SELECT User.id FROM users AS User WHERE User.name = "secret" # secret`, "users"},
		{"mysql2", "mysql", "INSERT INTO `orders` (`id`,`note`) VALUES (?,?),(?,?)", `INSERT INTO orders (id,note) VALUES (24,"secret")`, "orders"},
		{"SQL Server", "mssql", `SELECT [id] FROM [dbo].[orders] WHERE [id]=@p1`, `SELECT id FROM dbo.orders WHERE id=42`, "orders"},
		{"arrays", "postgresql", `SELECT id FROM items WHERE labels @> {secret,hello}`, `SELECT id FROM items WHERE labels @> '{secret}'::text[]`, "items"},
		{"operators", "postgresql", `SELECT a->'secret'->>'secret'||b FROM items WHERE a @> '{secret}'::jsonb AND b ~ 'secret' AND c & 1 | 2 = 3`, `SELECT a->?->>?||b FROM items WHERE a @> ? AND b ~ ? AND c & ? | ? = ?`, "items"},
	} {
		t.Run(tc.orm, func(t *testing.T) {
			a, b := querySpan(tc.system, tc.query), querySpan(tc.system, tc.equivalent)
			other := querySpan(tc.system, strings.ReplaceAll(tc.query, tc.table, "audit_log"))
			if !strings.Contains(a.Description, tc.table) || strings.Contains(a.Description+b.Description, "secret") || string(a.Group) != string(b.Group) || string(a.Group) == string(other.Group) {
				t.Fatalf("%q vs %q vs %q", a.Description, b.Description, other.Description)
			}
		})
	}
	prefix := "SELECT " + strings.Repeat("customer.name,", 40) + "customer.id FROM customer WHERE "
	a, b := querySpan("", prefix+"active=true"), querySpan("", prefix+"disabled=false")
	if string(a.Group) == string(b.Group) || !strings.Contains(a.Description, "FROM customer") {
		t.Fatalf("long projection: %q vs %q", a.Description, b.Description)
	}
	if querySpan("", `SAVEPOINT "secret"`).Description != "SAVEPOINT ?" {
		t.Error("savepoint name was not removed")
	}
}

func TestMySQLQuotesAcrossFormats(t *testing.T) {
	payload := []byte(`{"transaction":"SELECT id FROM orders WHERE code = \"secret\"","start_timestamp":1,"timestamp":2,
		"contexts":{"trace":{"op":"db.sql","trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","span_id":"bbbbbbbbbbbbbbbb","data":{"db.system":"mysql"}}},
		"spans":[{"op":"db.sql","start_timestamp":1,"timestamp":2,"span_id":"cccccccccccccccc","data":{"db.system.name":"mysql"},"description":"SELECT id FROM orders WHERE code = \"secret\""}]}`)
	tx, spans, ok := ReadTransaction(payload, privacy.Settings{})
	if !ok || len(spans) != 2 || tx.Name != "SELECT id FROM orders WHERE code = ?" {
		t.Fatal("transaction did not scrub MySQL strings")
	}
	stream := []byte(`{"items":[{"trace_id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","span_id":"dddddddddddddddd","name":"lookup","status":"ok","start_timestamp":1,"end_timestamp":2,
		"attributes":{"db.system":{"type":"string","value":"mysql"},"db.query.text":{"type":"string","value":"SELECT id FROM orders WHERE code = \"other\""}}}]}`)
	items := ReadSpans(stream, privacy.Settings{}, 1)
	if len(items) != 1 || items[0].Description != tx.Name || spans[1].Description != tx.Name || string(items[0].Group) != string(spans[1].Group) {
		t.Fatal("MySQL grouping depends on wire format")
	}
}

func TestJSONOperatorsPreservePredicates(t *testing.T) {
	for _, op := range []string{"#>", "#>>", "#-"} {
		prefix := "SELECT data FROM records WHERE data " + op + " '{private}' = 'secret' AND "
		a := querySpan("postgresql", prefix+"tenant = 1")
		b := querySpan("postgresql", prefix+"owner = 2")
		if a.Description != "SELECT data FROM records WHERE data "+op+" ? = ? AND tenant = ?" || string(a.Group) == string(b.Group) {
			t.Fatalf("%q vs %q", a.Description, b.Description)
		}
		for _, system := range []string{"mysql", "mariadb"} {
			if got := querySpan(system, "SELECT id FROM records "+op+" private").Description; got != "SELECT id FROM records" {
				t.Fatalf("%s comment: %q", system, got)
			}
		}
	}
}
