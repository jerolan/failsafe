// Package queryproblem identifies expensive query sequences in one segment.
package queryproblem

import (
	"cmp"
	"slices"
	"strings"
	"time"
)

// Span times are offsets from one origin. Hash and Description are independent
// comparison keys. Cached combines the SDK's data and tag flags.
type Span struct {
	ID, Parent, Op, Hash, Description string
	System, MongoGroup string
	Cached bool
	Recorded Flags // Streamed spans use an opaque Description and the original classification.
	Start, End time.Duration
}

const (
	Slow = "slow"
	NPlusOne = "n+1"
)

// Query, Source, Parent and Spans are span IDs. Count counts complete
// repetitions; Spans includes context within a pattern but excludes Source.
type Finding struct {
	Kind string `json:"kind"`
	Query string `json:"query"`
	Source string `json:"source"`
	Parent string `json:"parent"`
	Spans []string `json:"spans"`
	Count int `json:"count"`
	Time time.Duration `json:"time"`
}

// Detect visits the segment root first, then disconnected trees. The first
// valid copy of an ID wins. Sorting costs O(n log n); space is O(n).
func Detect(root string, input []Span) []Finding {
	spans, byID := depthFirst(root, input)

	var findings []Finding
	slow := make(map[[2]string]bool)
	for _, s := range spans {
		text := strings.TrimSpace(s.Description)
		key := [2]string{s.Op, text}
		if strings.HasPrefix(s.Op, "db") && s.End-s.Start >= time.Second && s.Classify()&(isSelect|isTruncated) == isSelect && !slow[key] {
			slow[key] = true
			f := Finding{Kind: Slow, Query: s.ID, Spans: []string{s.ID}, Count: 1, Time: s.End-s.Start}
			if byID[s.Parent] != nil {
				f.Parent = s.Parent
			}
			findings = append(findings, f)
		}
	}
	findings = append(findings, repeated(root, spans)...)
	return append(findings, patterns(spans, byID)...)
}

func depthFirst(root string, input []Span) ([]*Span, map[string]*Span) {
	byID := make(map[string]*Span, len(input))
	pending := make([]int, 0, len(input))
	for i := range input {
		s := &input[i]
		if s.ID == "" || byID[s.ID] != nil || s.End < s.Start {
			continue
		}
		byID[s.ID] = s
		pending = append(pending, i)
	}
	// Sort once for both sibling order and disconnected components.
	slices.SortFunc(pending, func(i, j int) int {
		if input[i].Start != input[j].Start {
			return cmp.Compare(input[i].Start, input[j].Start)
		}
		return cmp.Compare(i, j)
	})
	children := make(map[string][]int)
	for _, i := range pending {
		p := input[i].Parent
		children[p] = append(children[p], i)
	}
	seen := make([]bool, len(input))
	spans := make([]*Span, 0, len(pending))
	var stack []int
	visit := func(first int) {
		stack = append(stack, first)
		for len(stack) > 0 {
			i := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			if seen[i] {
				continue
			}
			seen[i] = true
			spans = append(spans, &input[i])
			for _, child := range slices.Backward(children[input[i].ID]) {
				stack = append(stack, child)
			}
		}
	}
	for _, i := range pending {
		if input[i].ID == root {
			visit(i)
			break
		}
	}
	for _, i := range pending {
		if !seen[i] {
			visit(i)
		}
	}
	return spans, byID
}

// Flags is the byte stored with streamed DB comparison tokens. Keep bit
// positions stable across versions. Zero also describes an ordinary query.
type Flags byte

const (
	isCached Flags = 1 << iota
	isRedis
	isMongo
	invalidMongo
	isSelect
	isTruncated
	isConnection
	isPool
)

func (s Span) Classify() Flags {
	if s.Recorded != 0 { return s.Recorded }
	text := strings.TrimSpace(s.Description)
	var flags Flags
	if s.Cached { flags |= isCached }
	if strings.ToLower(s.System) == "redis" { flags |= isRedis }
	if strings.Contains(strings.ToLower(s.System), "mongo") && !strings.Contains(text, "{") { flags |= invalidMongo }
	if s.System == "mongodb" { flags |= isMongo }
	if len(text) >= 6 && strings.EqualFold(text[:6], "select") { flags |= isSelect }
	if strings.HasSuffix(text, "...") { flags |= isTruncated }
	if strings.Contains(text, "pg-pool.connect") { flags |= isPool }
	switch text {
	case "connect", "pg.connect", "pg-pool.connect", "prisma:engine:connection":
		flags |= isConnection
	}
	return flags
}

func (s *Span) redis() bool {
	return strings.HasPrefix(s.Op, "db.redis") || s.Classify()&isRedis != 0
}

func (s *Span) validQuery(source bool) bool {
	flags := s.Classify()
	return strings.TrimSpace(s.Description) != "" && flags&(isPool|invalidMongo) == 0 && (source || flags&isTruncated == 0)
}

func repeated(root string, spans []*Span) []Finding {
	var result []Finding
	var source *Span
	var run []*Span
	parents := make(map[string]bool)
	finish := func() {
		if len(run) >= 5 && source.validQuery(true) && run[0].validQuery(false) {
			if elapsed := union(run); elapsed >= 50*time.Millisecond {
				result = append(result, Finding{Kind: NPlusOne, Source: source.ID, Parent: source.Parent,
					Query: run[0].ID, Count: len(run), Time: elapsed, Spans: ids(run)})
			}
		}
		source, run = nil, run[:0]
	}
	for _, s := range spans {
		if s.ID == root {
			parents[root] = true
		}
		if s.Op == "" {
			continue
		}
		if !strings.HasPrefix(s.Op, "db") || strings.HasPrefix(s.Op, "db.connection") || strings.HasPrefix(s.Op, "db.cursor") || s.redis() {
			finish()
			if s.Parent != "" {
				parents[s.ID] = true
			}
			continue
		}
		if s.Classify()&isCached != 0 {
			continue
		}
		if len(run) > 0 {
			last := run[len(run)-1]
			if s.Parent != last.Parent || s.Hash != last.Hash || s.Description != last.Description ||
				(s.Classify()&isMongo != 0 && s.MongoGroup != last.MongoGroup) {
				finish()
				source = last // The boundary query can explain the next run.
			}
		}
		if source != nil && source.Parent == s.Parent && s.Hash != "" && s.Hash != source.Hash && s.Description != "" {
			run = append(run, s)
		} else if parents[s.Parent] {
			source = s
		} else {
			source = nil
		}
	}
	finish()
	return result
}

func ids(spans []*Span) []string {
	out := make([]string, len(spans))
	for i, s := range spans {
		out[i] = s.ID
	}
	return out
}

func union(spans []*Span) time.Duration {
	ordered := slices.Clone(spans)
	slices.SortFunc(ordered, func(a, b *Span) int { return cmp.Compare(a.Start, b.Start) })
	var total time.Duration
	end := ordered[0].Start
	for _, s := range ordered {
		if s.End > end {
			total += s.End - max(end, s.Start)
			end = s.End
		}
	}
	return total
}

func equivalent(a, b *Span) bool {
	switch {
	case a.Op == "" || a.Op != b.Op:
		return false
	case a.Op == "default":
		return a.Description == b.Description
	case strings.HasPrefix(a.Op, "db"):
		return a.Hash == b.Hash
	default:
		return true
	}
}

func (s *Span) dbTime() bool {
	if !strings.HasPrefix(s.Op, "db") || strings.HasPrefix(s.Op, "db.connection") {
		return false
	}
	return s.Classify()&isConnection == 0
}

func patternQuery(pattern []*Span) *Span {
	var query *Span
	different := false
	for _, s := range pattern {
		different = different || !equivalent(pattern[0], s)
		text := strings.TrimSpace(s.Description)
		if query == nil && s.dbTime() && !s.redis() && text != "" && s.Classify()&isTruncated == 0 {
			query = s
		}
	}
	if !different {
		return nil
	}
	return query
}

// Look back at most eight places, longest candidate first. After a break
// keep one pattern of history and the mismatching span for the next search.
func patterns(spans []*Span, byID map[string]*Span) []Finding {
	var result []Finding
	floor := 0
	for i := 2; i < len(spans); i++ {
		for start := max(floor, i-8); start <= i-2; start++ {
			first := spans[start]
			if !equivalent(first, spans[i]) || first.Description == "prisma:client:serialize" || first.Description == "prisma:engine:serialize" {
				continue
			}
			query := patternQuery(spans[start:i])
			if query == nil {
				// Every shorter candidate is a suffix with the same first key.
				break
			}
			width := i-start
			for i < len(spans) && equivalent(spans[i-width], spans[i]) {
				i++
			}
			floor = i-width
			count := (i-start)/width
			if count >= 3 {
				run := spans[start:start+count*width]
				if parent := commonParent(run, byID); parent != "" {
					elapsed := union(run)
					var db []*Span
					for _, s := range run {
						if s.dbTime() {
							db = append(db, s)
						}
					}
					if elapsed >= 50*time.Millisecond && union(db) >= (elapsed+19)/20 {
						result = append(result, Finding{Kind: NPlusOne, Parent: parent, Query: query.ID,
							Count: count, Spans: ids(run), Time: elapsed})
					}
				}
			}
			break
		}
	}
	return result
}

func commonParent(run []*Span, byID map[string]*Span) string {
	candidate := run[0]
	for range 3 {
		candidate = byID[candidate.Parent]
		if candidate == nil {
			break
		}
		found := false
		for _, s := range run {
			for range 3 {
				s = byID[s.Parent]
				if s == nil || s == candidate {
					break
				}
			}
			found = s == candidate
			if !found {
				break
			}
		}
		if found {
			return candidate.ID
		}
	}
	return ""
}
