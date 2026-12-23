package persistence

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func schemaVersionOf(t *testing.T, store *Store) int {
	t.Helper()
	var version int
	if err := store.database.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
		t.Fatal(err)
	}
	return version
}

func seedAgentPane(t *testing.T, store *Store, session, window, pane, key, hostRef string) {
	t.Helper()
	if err := store.UpsertSession(SessionRecord{ID: session, Name: key, ProjectID: "p", Kind: "local", Status: "live"}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertWindow(WindowRecord{ID: window, SessionID: session, Name: window, LayoutJSON: "{}"}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertPane(PaneRecord{ID: pane, WindowID: window, SessionID: session, Cols: 80, Rows: 24, Key: key, Kind: KindAgent, HostRef: hostRef}); err != nil {
		t.Fatal(err)
	}
}

// MAP1 (catalog level): panes written before kinds existed read as terminal panes with the same key and window.
func TestPanesWrittenBeforeKindsReadAsTerminalPanes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mux.db")
	store, err := Open(path, 1024)
	if err != nil {
		t.Fatal(err)
	}
	seedKeyedPane(t, store, "session-1", "window-1", "pane-1", "legacy")
	if _, err := store.database.Exec(`ALTER TABLE panes DROP COLUMN kind`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.database.Exec(`ALTER TABLE panes DROP COLUMN host_ref`); err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = Open(path, 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	panes, err := store.CatalogPanes()
	if err != nil {
		t.Fatal(err)
	}
	if len(panes) != 1 || panes[0].PaneID != "pane-1" || panes[0].Key != "legacy" || panes[0].WindowID != "window-1" || panes[0].Kind != KindTerminal || panes[0].HostRef != "" {
		t.Fatalf("pre-kind pane = %#v, want a terminal pane with its key and window", panes)
	}
	if version := schemaVersionOf(t, store); version != SchemaVersion {
		t.Fatalf("schema version = %d, want %d: the columns alone must not raise it", version, SchemaVersion)
	}
}

// A catalog with no agent pane stays readable by an older daemon: the schema is not raised and an older handle opens it.
func TestCatalogWithoutAgentPanesStaysReadableByAnOlderDaemon(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mux.db")
	store, err := Open(path, 1024)
	if err != nil {
		t.Fatal(err)
	}
	seedKeyedPane(t, store, "session-1", "window-1", "pane-1", "root")
	if version := schemaVersionOf(t, store); version != SchemaVersion {
		t.Fatalf("schema version = %d, want %d", version, SchemaVersion)
	}
	store.Close()
	older, err := open(path, 1024, SchemaVersion)
	if err != nil {
		t.Fatalf("an older daemon must still open a catalog without agent panes: %v", err)
	}
	older.Close()
}

// MAP13: the first agent pane raises the schema, and an older daemon then refuses the home and leaves it unchanged.
func TestAgentPaneRaisesTheSchemaAndAnOlderDaemonRefusesTheHomeUnchanged(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mux.db")
	store, err := Open(path, 1024)
	if err != nil {
		t.Fatal(err)
	}
	seedKeyedPane(t, store, "session-1", "window-1", "pane-1", "root")
	seedAgentPane(t, store, "session-1", "window-2", "pane-2", "agent", "host-1")
	if version := schemaVersionOf(t, store); version != AgentSchemaVersion {
		t.Fatalf("schema version after the first agent pane = %d, want %d", version, AgentSchemaVersion)
	}
	if _, err := store.database.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		t.Fatal(err)
	}
	store.Close()
	before := catalogFileBytes(t, path)

	if older, err := open(path, 1024, SchemaVersion); err == nil {
		older.Close()
		t.Fatal("an older daemon opened a catalog holding an agent pane")
	} else if !strings.Contains(err.Error(), "newer than supported") {
		t.Fatalf("older daemon refusal = %v, want the newer-schema error", err)
	}
	if after := catalogFileBytes(t, path); string(after) != string(before) {
		t.Fatal("an older daemon's refused open changed the catalog files")
	}

	// A current daemon still reads it back, kind and reference verbatim, and a terminal pane next to it.
	current, err := Open(path, 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer current.Close()
	panes, err := current.CatalogPanes()
	if err != nil {
		t.Fatal(err)
	}
	byID := map[string]CatalogPane{}
	for _, pane := range panes {
		byID[pane.PaneID] = pane
	}
	if byID["pane-2"].Kind != KindAgent || byID["pane-2"].HostRef != "host-1" || byID["pane-2"].Key != "agent" {
		t.Fatalf("agent pane = %#v", byID["pane-2"])
	}
	if byID["pane-1"].Kind != KindTerminal || byID["pane-1"].HostRef != "" {
		t.Fatalf("terminal pane = %#v", byID["pane-1"])
	}
}

func catalogFileBytes(t *testing.T, path string) []byte {
	t.Helper()
	var all []byte
	for _, suffix := range []string{"", "-wal", "-shm"} {
		data, err := os.ReadFile(path + suffix)
		if err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		all = append(all, data...)
	}
	return all
}

// The schema is raised ahead of the rows: the session and window rows that precede an agent pane never exist at
// the old version.
func TestSchemaIsRaisedBeforeAnAgentPanesRowsAreWritten(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "mux.db"), 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.RaiseSchemaForAgentPanes(); err != nil {
		t.Fatal(err)
	}
	if err := store.RaiseSchemaForAgentPanes(); err != nil {
		t.Fatalf("raising twice must be idempotent: %v", err)
	}
	if version := schemaVersionOf(t, store); version != AgentSchemaVersion {
		t.Fatalf("schema version = %d, want %d", version, AgentSchemaVersion)
	}
}

func TestAgentPaneRecordIsValidated(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "mux.db"), 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	seedKeyedPane(t, store, "session-1", "window-1", "pane-1", "root")
	for name, record := range map[string]PaneRecord{
		"agent without a reference": {ID: "p", WindowID: "window-1", SessionID: "session-1", Kind: KindAgent},
		"terminal with a reference": {ID: "p", WindowID: "window-1", SessionID: "session-1", HostRef: "x"},
		"unknown kind":              {ID: "p", WindowID: "window-1", SessionID: "session-1", Kind: "other", HostRef: "x"},
		"over-long reference":       {ID: "p", WindowID: "window-1", SessionID: "session-1", Kind: KindAgent, HostRef: strings.Repeat("x", MaxHostRef+1)},
	} {
		if err := store.UpsertPane(record); err == nil {
			t.Fatalf("%s was accepted", name)
		}
	}
	if version := schemaVersionOf(t, store); version != SchemaVersion {
		t.Fatalf("a rejected agent pane raised the schema to %d", version)
	}
}

// Destroying the pane removes its window and session when nothing else is left, like a terminal pane.
func TestDestroyingAnAgentPaneRemovesItsEmptyWindowAndSession(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "mux.db"), 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	seedAgentPane(t, store, "session-1", "window-1", "pane-1", "agent", "host-1")
	if err := store.DestroyPane("pane-1"); err != nil {
		t.Fatal(err)
	}
	if panes, _ := store.CatalogPanes(); len(panes) != 0 {
		t.Fatalf("panes after destroy = %#v", panes)
	}
	if windows, _ := store.CatalogWindows(); len(windows) != 0 {
		t.Fatalf("windows after destroy = %#v", windows)
	}
}
