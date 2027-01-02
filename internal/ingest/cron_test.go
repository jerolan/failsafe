package ingest

import (
	"net/url"
	"testing"
)

func FuzzCheckInQuery(f *testing.F) {
	f.Add("status=ok&duration=1.25&environment=staging")
	f.Add("status=in_progress&check_in_id=abc")
	f.Fuzz(func(t *testing.T, input string) {
		values,err := url.ParseQuery(input)
		if err != nil { return }
		msg,err := queryCheckIn(values)
		if err == nil && (msg.Status != values.Get("status") || msg.Config != nil || msg.Slug != "") {
			t.Fatal("query changed check-in identity or supplied a configuration")
		}
	})
}
