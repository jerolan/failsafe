package uptime

import (
	"encoding/json"
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/robfig/cron/v3"
)

type CronConfig struct {
	Schedule struct {
		Type string `json:"type"`
		Value json.RawMessage `json:"value"`
		Unit string `json:"unit,omitempty"`
	} `json:"schedule"`
	Zone string `json:"timezone"`
	Margin int `json:"checkin_margin"`
	Runtime int `json:"max_runtime"`
	Failures int `json:"failure_issue_threshold"`
	Recovery int `json:"recovery_threshold"`
}

func (c *CronConfig) valid() bool {
	if c.Schedule.Type == "crontab" { c.Schedule.Unit = "" }
	if c.Zone == "" { c.Zone = "UTC" }
	if c.Margin == 0 { c.Margin = 1 }
	if c.Runtime == 0 { c.Runtime = 30 }
	if c.Failures == 0 { c.Failures = 1 }
	if c.Recovery == 0 { c.Recovery = 1 }
	c.Margin = min(c.Margin, 40320)
	c.Runtime = min(c.Runtime, 10080)
	return c.Margin > 0 && c.Runtime > 0 && c.Failures > 0 && c.Failures <= 720 && c.Recovery > 0 && c.Recovery <= 720 && !c.next(time.Now()).IsZero()
}

func (c CronConfig) next(after time.Time) time.Time {
	if len(c.Zone) > 100 || c.Zone == "Local" || len(c.Schedule.Value) > 512 { return time.Time{} }
	zone, err := time.LoadLocation(c.Zone)
	if err != nil { return time.Time{} }
	at := after.In(zone).Truncate(time.Minute)
	s := c.Schedule
	if s.Type == "interval" {
		var n int
		if json.Unmarshal(s.Value, &n) != nil || n < 1 || n > 1000000 { return time.Time{} }
		switch s.Unit {
		case "minute": return at.Add(time.Duration(n)*time.Minute)
		case "hour": return at.Add(time.Duration(n)*time.Hour)
		case "week", "day":
			if s.Unit == "week" { n *= 7 }
			if n <= 36500 { return at.AddDate(0,0,n) }
		case "month", "year":
			if s.Unit == "year" { n *= 12 }
			// Recurrences skip invalid dates rather than rolling into the next month.
			for i := n; i <= 1200; i += n {
				if next := at.AddDate(0,i,0); next.Day() == at.Day() { return next }
			}
		}
		return time.Time{}
	}
	var expr string
	if s.Type != "crontab" || json.Unmarshal(s.Value, &expr) != nil || strings.ContainsAny(expr,"=?\x00") { return time.Time{} }
	expr = strings.TrimSpace(expr)
	if expanded := map[string]string{"@annually":"0 0 1 1 *", "@hourly":"0 * * * *", "@daily":"0 0 * * *", "@weekly":"0 0 * * 0", "@monthly":"0 0 1 * *", "@yearly":"0 0 1 1 *"}[expr]; expanded != "" { expr = expanded }
	fields := strings.Fields(expr)
	if len(fields) != 5 { return time.Time{} }
	if fields[4] == "7" { fields[4] = "0" }
	plan, err := cron.ParseStandard(strings.Join(fields," "))
	if err != nil { return time.Time{} }
	if strings.HasPrefix(fields[0],"*") || strings.HasPrefix(fields[1],"*") { return plan.Next(at) }
	// Fixed local clocks run once during a fold. A skipped time runs at
	// the first real minute after the gap. Compute the civil date in UTC.
	wall := func(t time.Time) time.Time { return time.Date(t.Year(),t.Month(),t.Day(),t.Hour(),t.Minute(),0,0,time.UTC) }
	ref := wall(at)
	if prev := at.Add(-time.Hour); prev.Hour() == at.Hour() { ref = ref.Truncate(time.Hour).Add(59*time.Minute) }
	want := plan.Next(ref)
	if want.IsZero() { return time.Time{} }
	candidate := time.Date(want.Year(),want.Month(),want.Day(),want.Hour(),want.Minute(),0,0,zone)
	if wall(candidate) != want {
		candidate = candidate.Add(-3*time.Hour)
		for range 360 {
			if !wall(candidate).Before(want) { return candidate }
			candidate = candidate.Add(time.Minute)
		}
		return time.Time{}
	}
	if earlier := candidate.Add(-time.Hour); wall(earlier) == want { return earlier }
	return candidate
}
