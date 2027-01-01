package issues

import (
	"encoding/base64"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"unicode/utf8"
)

func FuzzLogParams(f *testing.F) {
	for _, raw := range []string{"", "query=one&query=two", "x=%00", "x=%ff", "x=%", strings.Repeat("k", 65), "x=" + strings.Repeat("a", 2049), strings.Repeat("&", 16385)} {
		f.Add(raw)
	}
	f.Fuzz(func(t *testing.T, raw string) {
		q, err := logParams(&http.Request{URL: &url.URL{RawQuery: raw}})
		if err != nil {
			return
		}
		if len(raw) > 16384 {
			t.Fatal("oversized log request")
		}
		for key, values := range q {
			if len(key) > 64 || !utf8.ValidString(key) || strings.ContainsRune(key, 0) {
				t.Fatal("invalid filter name")
			}
			for _, value := range values {
				if len(value) > 2048 || !utf8.ValidString(value) || strings.ContainsRune(value, 0) {
					t.Fatal("invalid filter value")
				}
			}
		}
	})
}

func FuzzLogRange(f *testing.F) {
	f.Add("1970-01-01", "1970-01-01T00:00:00.000000001Z")
	f.Add("now-7d", "now")
	f.Add("1969-12-31", "2262-04-12")
	f.Fuzz(func(t *testing.T, start, end string) {
		pos, err := logRange(url.Values{"start": {start}, "end": {end}}, "")
		if err == nil && (pos.Start < 0 || pos.Start >= pos.End || pos.Until != pos.End || pos.NS != math.MaxInt64 || pos.ID != math.MaxInt64) {
			t.Fatalf("invalid initial range: %+v", pos)
		}
	})
}

func FuzzLogDetail(f *testing.F) {
	f.Add(int64(1), int64(1), "bad")
	f.Add(int64(math.MaxInt64-1), int64(math.MaxInt64), "00000000-0000-0001-0000-000000000001")
	f.Fuzz(func(t *testing.T, ns, id int64, detail string) {
		if ns > 0 && ns < math.MaxInt64 && id > 0 {
			row := logRow{Time: strconv.FormatInt(ns, 10), ID: id}
			pos, err := logRange(nil, row.uuid())
			if err != nil || pos != (logPosition{ns, ns + 1, ns + 1, ns + 1, id}) {
				t.Fatalf("lost detail position: %+v, %v", pos, err)
			}
		}
		if detail != "" {
			pos, err := logRange(nil, detail)
			if err == nil && (pos.Start <= 0 || pos.ID <= 0 || pos.End <= pos.Start || pos.End != pos.NS || pos.End != pos.Until) {
				t.Fatalf("invalid detail range: %+v", pos)
			}
		}
	})
}

func FuzzLogCursor(f *testing.F) {
	f.Add(`{"Start":0,"End":2,"Until":3,"NS":2,"ID":1}`)
	f.Add(`{"Start":2,"End":1,"Until":3,"NS":2,"ID":1}`)
	f.Add(`{"Start":0,"End":1,"Until":1,"NS":9223372036854775807,"ID":9223372036854775807}`)
	f.Add("%")
	f.Fuzz(func(t *testing.T, data string) {
		for _, cursor := range []string{data, base64.RawURLEncoding.EncodeToString([]byte(data))} {
			pos, err := logRange(url.Values{"cursor": {cursor}}, "")
			if err != nil {
				continue
			}
			if pos.Start < 0 || pos.Start >= pos.End || pos.End > pos.Until || pos.ID <= 0 || pos.NS <= 0 {
				t.Fatalf("invalid cursor: %+v", pos)
			}
			next, err := logRange(url.Values{"cursor": {pos.encode()}}, "")
			if err != nil || next != pos {
				t.Fatalf("cursor moved from %+v to %+v: %v", pos, next, err)
			}
		}
	})
}
