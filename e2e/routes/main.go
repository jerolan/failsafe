// Command routes prints the actual API patterns, including routes built in loops.
package main

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/jerolan/failsafe/internal/alerts"
	"github.com/jerolan/failsafe/internal/identity"
	"github.com/jerolan/failsafe/internal/issues"
	"github.com/jerolan/failsafe/internal/projects"
	"github.com/jerolan/failsafe/internal/releases"
	"github.com/jerolan/failsafe/internal/server"
	"github.com/jerolan/failsafe/internal/sourcemaps"
)

type routes struct{}

func (routes) Handle(pattern string, _ http.Handler) {
	// Public routes register both slash spellings of the same operation.
	fmt.Println(strings.TrimSuffix(strings.TrimSuffix(pattern, "{$}"), "/"))
}

func main() {
	o := server.Options{
		Identity: &identity.Service{}, Projects: &projects.Service{}, Issues: &issues.Service{},
		Releases: &releases.Service{}, Alerts: &alerts.Service{}, SourceMaps: &sourcemaps.Service{},
	}
	o.RegisterAPI(routes{}, routes{}, routes{})
}
