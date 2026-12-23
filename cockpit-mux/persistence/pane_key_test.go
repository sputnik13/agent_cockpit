package persistence

import (
	"path/filepath"
	"testing"
)

func seedKeyedPane(t *testing.T, store *Store, session, window, pane, key string) {
	t.Helper()
	if err := store.UpsertSession(SessionRecord{ID: session, Name: key, ProjectID: "p", Kind: "local", Status: "live"}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertWindow(WindowRecord{ID: window, SessionID: session, Name: window, LayoutJSON: "{}"}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertPane(PaneRecord{ID: pane, WindowID: window, SessionID: session, Command: "sh", Cols: 80, Rows: 24, Key: key}); err != nil {
		t.Fatal(err)
	}
	keyframe := Keyframe{EngineVersion: "vt-1", Boundary: "grounded", Snapshot: []byte("s"), Metadata: []byte{}}
	if err := store.SavePaneKeyframe(pane, keyframe); err != nil {
		t.Fatal(err)
	}
}

func catalogKeys(t *testing.T, store *Store) map[string]string {
	t.Helper()
	panes, err := store.CatalogPanes()
	if err != nil {
		t.Fatal(err)
	}
	keys := make(map[string]string)
	for _, pane := range panes {
		keys[pane.PaneID] = pane.Key
	}
	return keys
}

// Two windows of one logical session each recover their own key (the session
// row's name is overwritten by every window created after the first).
func TestCatalogPanesRecoversEachPanesOwnKey(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "mux.db"), 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	seedKeyedPane(t, store, "session-1", "window-1", "pane-1", "root")
	seedKeyedPane(t, store, "session-1", "window-2", "pane-2", "second")
	keys := catalogKeys(t, store)
	if keys["pane-1"] != "root" || keys["pane-2"] != "second" {
		t.Fatalf("recovered keys = %v, want pane-1=root pane-2=second", keys)
	}
}

// A catalog written before panes carried a key is migrated in place, and its
// rows fall back to the session name rather than losing their key.
func TestPaneKeyColumnIsAddedToAnOlderCatalogWithFallback(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mux.db")
	store, err := Open(path, 1024)
	if err != nil {
		t.Fatal(err)
	}
	seedKeyedPane(t, store, "session-1", "window-1", "pane-1", "legacy")
	if _, err := store.database.Exec(`ALTER TABLE panes DROP COLUMN key`); err != nil {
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
	if keys := catalogKeys(t, store); keys["pane-1"] != "legacy" {
		t.Fatalf("legacy row key = %q, want the session-name fallback %q", keys["pane-1"], "legacy")
	}
	seedKeyedPane(t, store, "session-1", "window-2", "pane-2", "second")
	// A row written after the migration keeps its own key whatever the session row says.
	if keys := catalogKeys(t, store); keys["pane-2"] != "second" {
		t.Fatalf("keys after migration = %v, want pane-2=second", keys)
	}
}
