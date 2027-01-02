package uptime

import (
	"encoding/json"
	"testing"
	"time"
)

func TestCronCalendar(t *testing.T) {
	for _, tc := range []struct{ schedule, start, want string }{
		{`{"type":"interval","value":1,"unit":"month"}`, "2028-01-31T15:00Z", "2028-03-31T14:00Z"},
		{`{"type":"interval","value":1,"unit":"year"}`, "2028-02-29T15:00Z", "2032-02-29T15:00Z"},
		{`{"type":"interval","value":1,"unit":"hour"}`, "2027-11-07T05:30Z", "2027-11-07T06:30Z"},
		{`{"type":"crontab","value":"30 1 * * *"}`, "2027-11-07T05:30Z", "2027-11-08T06:30Z"},
		{`{"type":"crontab","value":"30 2 * * *"}`, "2027-03-13T07:30Z", "2027-03-14T07:00Z"},
	} {
		var c CronConfig
		c.Zone = "America/New_York"
		if err := json.Unmarshal([]byte(tc.schedule), &c.Schedule); err != nil { t.Fatal(err) }
		const layout = "2006-01-02T15:04Z"
		start, _ := time.Parse(layout, tc.start)
		if got := c.next(start).UTC().Format(layout); got != tc.want { t.Errorf("%s: %s, want %s", tc.schedule, got, tc.want) }
	}
}

func FuzzCron(f *testing.F) {
	f.Add(`{"monitor_slug":"sync","status":"ok","monitor_config":{"schedule":{"type":"crontab","value":"*/5 * * * *"}}}`)
	f.Fuzz(func(t *testing.T, data string) {
		var msg CheckIn
		if json.Unmarshal([]byte(data), &msg) == nil && msg.valid() && msg.Config != nil {
			start := time.Unix(1800000000, 0)
			if next := msg.Config.next(start); !next.IsZero() && !next.After(start) { t.Fatal(next) }
		}
	})
}

func TestCronValidation(t *testing.T) {
	for _,expr := range []string{"* * * *", "0 0 31 2 *", "0 0 * * * *", "@reboot", "*/0 * * * *", "TZ=UTC * * * *"} {
		var c CronConfig
		c.Schedule.Type = "crontab"
		c.Schedule.Value, _ = json.Marshal(expr)
		if c.valid() { t.Errorf("accepted %s",expr) }
	}
	var msg CheckIn
	if err := json.Unmarshal([]byte(`{"monitor_slug":" Résumé  Export ","status":"ok","monitor_config":{"schedule":{"type":"crontab","value":"@annually"},"checkin_margin":50000,"max_runtime":50000}}`),&msg); err != nil { t.Fatal(err) }
	if !msg.valid() || msg.Slug!="resume-export" || msg.Environment!="production" || msg.Config.Margin!=40320 || msg.Config.Runtime!=10080 { t.Fatal("wrong normalization or limits") }
	msg.Config.Zone = "Nowhere/Unknown"
	if msg.valid() { t.Fatal("accepted unknown zone") }
}
