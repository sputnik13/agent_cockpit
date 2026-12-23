package daemon

import (
	"strconv"
	"strings"

	"github.com/local-repo-explorer/cockpit-mux/persistence"
)

// paneIDOlder reports whether a was allocated before b: pane ids are "pane-<n>", compared by n, and anything
// else falls back to string order.
func paneIDOlder(a, b string) bool {
	na, errA := strconv.Atoi(strings.TrimPrefix(a, "pane-"))
	nb, errB := strconv.Atoi(strings.TrimPrefix(b, "pane-"))
	if errA == nil && errB == nil && na != nb {
		return na < nb
	}
	return a < b
}

// dedupeAgentPanes keeps one agent pane per (project, host reference), the oldest, and returns the rest as
// dropped. A failed create whose catalog cleanup also failed can leave such a duplicate; terminal panes are untouched.
func dedupeAgentPanes(panes []persistence.CatalogPane) (kept, dropped []persistence.CatalogPane) {
	type owner struct{ project, hostRef string }
	oldest := map[owner]string{}
	for _, pane := range panes {
		if pane.Kind != persistence.KindAgent {
			continue
		}
		key := owner{pane.ProjectID, pane.HostRef}
		if current, ok := oldest[key]; !ok || paneIDOlder(pane.PaneID, current) {
			oldest[key] = pane.PaneID
		}
	}
	for _, pane := range panes {
		if pane.Kind == persistence.KindAgent && oldest[owner{pane.ProjectID, pane.HostRef}] != pane.PaneID {
			dropped = append(dropped, pane)
			continue
		}
		kept = append(kept, pane)
	}
	return kept, dropped
}
