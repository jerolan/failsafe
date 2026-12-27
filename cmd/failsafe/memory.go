package main

import (
	"math"
	"os"
	"runtime/debug"
	"strconv"
	"strings"
)

// respectMemoryLimit makes the garbage collector work more often near the
// limit of the container, because Go does not know this limit. A large source
// map could otherwise stop the server. GOMEMLIMIT has priority.
func respectMemoryLimit() {
	if os.Getenv("GOMEMLIMIT") != "" {
		return
	}
	data, err := os.ReadFile("/sys/fs/cgroup/memory.max")
	if err != nil {
		return // The platform has no limit for containers.
	}
	if limit, err := strconv.ParseInt(strings.TrimSpace(string(data)), 10, 64); err == nil && limit < math.MaxInt64/10 {
		debug.SetMemoryLimit(limit / 10 * 8)
	}
}
