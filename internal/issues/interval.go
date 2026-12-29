package issues

import (
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/jerolan/failsafe/internal/httpapi"
)

// Resolve both relative endpoints against the same instant. An explicit start
// and end can be shared without moving the window on every page change.
func transactionInterval(q url.Values, now time.Time) (time.Time, time.Time, error) {
	end := now
	var err error
	if q.Has("end") {
		end, err = transactionTime(q.Get("end"), now)
		if err != nil {
			return time.Time{}, end, httpapi.Invalid("end", "Choose an end time")
		}
	}
	start := end.Add(-14 * 24 * time.Hour)
	if q.Has("start") {
		start, err = transactionTime(q.Get("start"), now)
		if err != nil || !start.Before(end) {
			return start, end, httpapi.Invalid("start", "Choose a start time before the end")
		}
	}
	return start, end, nil
}

func transactionTime(value string, now time.Time) (time.Time, error) {
	compact := strings.ReplaceAll(value, " ", "")
	if compact == "now" {
		return now, nil
	}
	if n, ok := strings.CutPrefix(compact, "now-"); ok && len(n) >= 2 {
		unit := map[byte]time.Duration{'m': time.Minute, 'h': time.Hour, 'd': 24 * time.Hour}[n[len(n)-1]]
		amount, err := strconv.ParseUint(n[:len(n)-1], 10, 32)
		if err == nil && unit != 0 && amount <= uint64((1<<63-1)/unit) {
			return now.Add(-time.Duration(amount) * unit), nil
		}
	}
	if day, err := time.Parse(time.DateOnly, value); err == nil {
		return day, nil
	}
	return time.Parse(time.RFC3339Nano, value)
}
