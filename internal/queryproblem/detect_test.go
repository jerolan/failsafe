package queryproblem

import (
	"reflect"
	"slices"
	"strconv"
	"testing"
	"time"
)

const ms = time.Millisecond

func sequence(keys string) []Span {
	spans := []Span{{ID: "root", Op: "request"}}
	for i, key := range keys {
		start := time.Duration(i) * 20 * ms
		s := Span{ID: strconv.Itoa(i), Parent: "root", Start: start, End: start + 10*ms,
			Op: "db", Description: "SELECT " + string(key), Hash: string(key)}
		if key >= 'a' {
			s.Op = string(key)
		}
		spans = append(spans, s)
	}
	return spans
}

func TestSlow(t *testing.T) {
	s := sequence("AAAABCD")
	for i := range s[1:] {
		s[i+1].End += 990 * ms
	}
	s[1].End--
	s[3].End++
	s[4].Op = "db.sql"
	s[5].Description = "sEleCt b"
	s[6].Description += "..."
	s[7].Op = "http"
	got := Detect("root", s)
	if len(got) != 3 {
		t.Fatalf("slow: %+v", got)
	}
	for i, id := range []string{"1", "3", "4"} {
		want := Finding{Kind: Slow, Query: id, Parent: "root", Spans: []string{id}, Count: 1, Time: time.Second}
		if !reflect.DeepEqual(got[i], want) {
			t.Fatalf("got %+v, want %+v", got[i], want)
		}
	}
}

func TestRepeated(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func([]Span)
		want int
	}{
		{"inclusive", func([]Span) {}, 1},
		{"short", func(s []Span) { s[6].End-- }, 0},
		{"overlap", func(s []Span) { s[6].Start = s[5].Start; s[6].End = s[5].End }, 0},
		{"four", func(s []Span) { s[6].Op = "http"; s[5].End += 10*ms }, 0},
		{"same source", func(s []Span) { s[1].Hash = "B" }, 0},
		{"other parent", func(s []Span) { s[3].Parent = "0" }, 0},
		{"different hash", func(s []Span) { s[3].Hash = "C" }, 0},
		{"different text", func(s []Span) { s[3].Description += "x" }, 0},
		{"missing hash", func(s []Span) { for i := range s { s[i].Hash = "" } }, 0},
		{"truncated source", func(s []Span) { s[1].Description += "..." }, 1},
		{"pool source", func(s []Span) { s[1].Description = "pg-pool.connect" }, 0},
		{"redis", func(s []Span) { s[3].System = "REDIS" }, 0},
		{"redis op", func(s []Span) { s[3].Op = "db.redis.get" }, 0},
		{"cursor", func(s []Span) { s[3].Op = "db.cursor.fetch" }, 0},
		{"connection", func(s []Span) { s[3].Op = "db.connection.open" }, 0},
		{"non db", func(s []Span) { s[3].Op = "render" }, 0},
		{"cached source", func(s []Span) { s[1].Cached = true }, 0},
		{"duplicate", func(s []Span) { s[3].ID = s[2].ID }, 0},
		{"reversed", func(s []Span) { s[3].End = 0 }, 0},
		{"missing parent", func(s []Span) { s[0].ID = "other" }, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := sequence("ABBBBB")
			tc.edit(s)
			got := Detect("root", s)
			want := Finding{Kind: NPlusOne, Parent: "root", Source: "0", Query: "1", Spans: []string{"1", "2", "3", "4", "5"}, Count: 5, Time: 50*ms}
			if len(got) != tc.want || tc.want == 1 && !reflect.DeepEqual(got[0], want) {
				t.Fatalf("got %+v", got)
			}
		})
	}
}

func TestDescriptions(t *testing.T) {
	for _, text := range []string{"", "SELECT ...", "pg-pool.connect", "find", "find {}"} {
		s := sequence("ABBBBB")
		for i := 2; i < len(s); i++ {
			s[i].Description = text
			if len(text) >= 4 && text[:4] == "find" {
				s[i].System = "mongodb"
			}
		}
		if got := Detect("root", s); (len(got) == 1) != (text == "find {}") {
			t.Fatalf("%q: %+v", text, got)
		}
	}
}

func TestRestart(t *testing.T) {
	s := sequence("pABBCBBBCCCCCh")
	s[5].Cached = true
	for i := 2; i <= 13; i++ {
		s[i].Parent = "0"
	}
	s[14].Start = 65*ms // A sibling interrupts the run in chronological order only.
	slices.Reverse(s)
	got := Detect("root", s)
	if len(got) != 2 || got[0].Parent != "0" || got[0].Count != 5 || got[0].Time != 50*ms || got[1].Source != "7" || got[1].Query != "8" {
		t.Fatalf("got %+v", got)
	}
}

func TestPattern(t *testing.T) {
	for _, tc := range []struct {
		keys string
		width int
	}{
		{"AxAxAxA", 2}, {"ABABAB", 2}, {"AxAx", 0}, {"AAAAAA", 0}, {"xyxyxy", 0},
		{"AabcdefgAabcdefgAabcdefg", 8}, {"AabcdefghAabcdefghAabcdefgh", 0},
	} {
		s := sequence(tc.keys)
		for i := 1; i < len(s); i++ {
			s[i].End += 10*ms
		}
		got := Detect("root", s)
		if tc.width == 0 && len(got) != 0 || tc.width > 0 && (len(got) != 1 || got[0].Kind != NPlusOne || got[0].Count != 3 || len(got[0].Spans) != tc.width*3 || got[0].Query != "0" || got[0].Parent != "root" || got[0].Time != time.Duration(tc.width)*60*ms) {
			t.Fatalf("%s: %+v", tc.keys, got)
		}
	}
}

func TestPatternLimits(t *testing.T) {
	for _, tc := range []struct {
		total, db time.Duration
		want int
	}{{50*ms-1, 3*ms, 0}, {50*ms, 2500*time.Microsecond, 1}, {50*ms, 2500*time.Microsecond-1, 0}, {51*ms, 3*ms, 1}} {
		s := sequence("xAxAxA")
		for i := 1; i < len(s); i++ {
			s[i].Start, s[i].End = 0, tc.total
			if i%2 == 0 {
				s[i].End = tc.db
			}
		}
		if got := Detect("root", s); len(got) != tc.want || tc.want == 1 && got[0].Time != tc.total {
			t.Fatalf("%+v: %+v", tc, got)
		}
	}
}

func TestPatternParent(t *testing.T) {
	for _, depth := range []int{3, 4} {
		s := sequence("abAcabAcabAc")
		for i := 1; i < len(s); i++ {
			if (i-1)%4 != 0 && (depth == 4 || i%4 != 0) {
				s[i].Parent = s[i-1].ID
			}
		}
		if got := Detect("root", s); (len(got) == 1) != (depth == 3) {
			t.Fatalf("depth %d: %+v", depth, got)
		}
	}
}

func TestPatternContext(t *testing.T) {
	for _, text := range []string{"connect", "pg.connect", "pg-pool.connect", "prisma:engine:connection", "SELECT ...", ""} {
		s := sequence("AxAxAx")
		for i := 1; i < len(s); i += 2 {
			s[i].Description = text
		}
		if got := Detect("root", s); len(got) != 0 {
			t.Fatalf("%q: %+v", text, got)
		}
	}
}

func largeSegment() []Span {
	s := sequence("ABBBBB")
	for len(s) < 20000 {
		s = append(s, Span{ID: strconv.Itoa(len(s)), Op: "render", Parent: s[len(s)-1].ID})
	}
	s[0].Parent = s[len(s)-1].ID
	return s
}

func TestCycle(t *testing.T) {
	if got := Detect("root", largeSegment()); len(got) != 1 || got[0].Count != 5 {
		t.Fatalf("got %+v", got)
	}
}

func BenchmarkDetect(b *testing.B) {
	s := largeSegment()
	for b.Loop() {
		if len(Detect("root", s)) != 1 {
			b.Fatal("lost finding")
		}
	}
}

func FuzzDetect(f *testing.F) {
	f.Add([]byte{0, 1, 1, 1, 1, 1})
	f.Fuzz(func(t *testing.T, data []byte) {
		s := sequence("")
		for i, v := range data[:min(512, len(data))] {
			span := Span{ID: strconv.Itoa(i), Parent: "root", Op: "db", Hash: string(rune(v%3)), Description: "SELECT a", Start: time.Duration(i)*ms, End: time.Duration(i+10)*ms}
			if v > 100 {
				span.Parent = strconv.Itoa(int(v)-101)
			}
			s = append(s, span)
		}
		for _, p := range Detect("root", s) {
			if p.Time < 50*ms || p.Count < 3 || p.Time > time.Duration(len(s)+9)*ms || !slices.Contains(p.Spans, p.Query) {
				t.Fatalf("invalid finding %+v", p)
			}
		}
	})
}

func TestPatternKeys(t *testing.T) {
	for _, tc := range []struct {
		name string
		edit func([]Span)
		want int
	}{
		{"redis only", func(s []Span) {
			for _, i := range []int{1, 3, 5} { s[i].System = "redis" }
		}, 0},
		{"connection only", func(s []Span) {
			for _, i := range []int{1, 3, 5} { s[i].Op = "db.connection" }
		}, 0},
		{"connection context", func(s []Span) {
			for _, i := range []int{2, 4, 6} { s[i].Op = "db.connection" }
		}, 1},
		{"no common parent", func(s []Span) { s[0].ID = "absent" }, 0},
		{"db uses hash", func(s []Span) { s[3].Hash = "other" }, 0},
		{"db ignores text", func(s []Span) { s[3].Description = "SELECT other" }, 1},
		{"context ignores text", func(s []Span) { s[4].Description = "other" }, 1},
		{"default uses text", func(s []Span) {
			for _, i := range []int{2, 4, 6} { s[i].Op = "default" }
			s[4].Description = "other"
		}, 0},
		{"serialize cannot lead", func(s []Span) { s[1].Description = "prisma:engine:serialize" }, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := sequence("AxAxAx")
			tc.edit(s)
			if got := Detect("root", s); len(got) != tc.want {
				t.Fatalf("got %+v", got)
			}
		})
	}
}

func TestMongoCollection(t *testing.T) {
	s := sequence("ABBBBB")
	for i := 2; i < len(s); i++ {
		s[i].System, s[i].Description, s[i].MongoGroup = "mongodb", "find {}", "books"
	}
	s[5].MongoGroup = "authors"
	if got := Detect("root", s); len(got) != 0 {
		t.Fatalf("merged collections: %+v", got)
	}
}

func TestSlowRequiresSelect(t *testing.T) {
	s := sequence("AB")
	s[1].Description = "UPDATE teams SET name = ?"
	s[1].End = 2*time.Second
	s[2].End = s[2].Start + time.Second + 1
	if got := Detect("root", s); len(got) != 1 || got[0].Query != "1" || got[0].Time != time.Second+1 {
		t.Fatalf("got %+v", got)
	}
}
