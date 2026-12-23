package persistence

import (
	"bytes"
	"database/sql"
	"path/filepath"
	"testing"
)

func seedPane(t *testing.T, store *Store, id string) {
	t.Helper()
	if err := store.UpsertSession(SessionRecord{ID: "s-" + id, Name: id, ProjectID: "p", Kind: "local", Status: "live"}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertWindow(WindowRecord{ID: "w-" + id, SessionID: "s-" + id, Name: "w", LayoutJSON: "{}"}); err != nil {
		t.Fatal(err)
	}
	if err := store.UpsertPane(PaneRecord{ID: id, WindowID: "w-" + id, SessionID: "s-" + id, Command: "sh", Cols: 80, Rows: 24}); err != nil {
		t.Fatal(err)
	}
}

func TestPaneResumeRoundTripReplaceAndRemove(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "mux.db"), 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	seedPane(t, store, "pane")
	if err := store.SetPaneResume("pane", []byte(`{"v":1}`)); err != nil {
		t.Fatal(err)
	}
	if err := store.SetPaneResume("pane", []byte(`{"v":2}`)); err != nil {
		t.Fatal(err)
	}
	got, err := store.PaneResumes()
	if err != nil || !bytes.Equal(got["pane"], []byte(`{"v":2}`)) || len(got) != 1 {
		t.Fatalf("resumes = %v, %v", got, err)
	}
	// An upsert of the pane row (a topology update) keeps its resume spec.
	seedPane(t, store, "pane")
	if got, _ := store.PaneResumes(); !bytes.Equal(got["pane"], []byte(`{"v":2}`)) {
		t.Fatalf("spec lost on pane upsert: %v", got)
	}
	if err := store.SetPaneResume("pane", nil); err != nil {
		t.Fatal(err)
	}
	if got, _ := store.PaneResumes(); len(got) != 0 {
		t.Fatalf("empty spec must remove: %v", got)
	}
}

func TestPaneResumeIsBoundedAndNeedsAPane(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "mux.db"), 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	seedPane(t, store, "pane")
	if err := store.SetPaneResume("pane", make([]byte, MaxResumeSpec+1)); err == nil {
		t.Fatal("an oversized spec must be refused")
	}
	if err := store.SetPaneResume("", []byte("x")); err == nil {
		t.Fatal("an empty pane id must be refused")
	}
	if err := store.SetPaneResume("missing", []byte("x")); err == nil {
		t.Fatal("a spec for no pane must be refused (foreign key)")
	}
}

func TestPaneResumeGoesWithItsPane(t *testing.T) {
	store, err := Open(filepath.Join(t.TempDir(), "mux.db"), 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	seedPane(t, store, "a")
	seedPane(t, store, "b")
	for _, id := range []string{"a", "b"} {
		if err := store.SetPaneResume(id, []byte(id)); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.DestroyPane("a"); err != nil {
		t.Fatal(err)
	}
	got, _ := store.PaneResumes()
	if len(got) != 1 || !bytes.Equal(got["b"], []byte("b")) {
		t.Fatalf("destroying a pane must remove only its spec: %v", got)
	}
	if err := store.DestroySession("s-b"); err != nil {
		t.Fatal(err)
	}
	if got, _ := store.PaneResumes(); len(got) != 0 {
		t.Fatalf("destroying a session must remove its specs: %v", got)
	}
}

// A database already at the current schema version (created by an earlier daemon) takes the fast path,
// which must still create the side table, without raising the version.
func TestPaneResumeTableIsCreatedForADatabaseAtTheCurrentVersion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "mux.db")
	first, err := Open(path, 1024)
	if err != nil {
		t.Fatal(err)
	}
	first.Close()
	raw, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(`DROP TABLE pane_resume`); err != nil {
		t.Fatal(err)
	}
	raw.Close()

	store, err := Open(path, 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	seedPane(t, store, "pane")
	if err := store.SetPaneResume("pane", []byte("x")); err != nil {
		t.Fatalf("the fast path must create the table: %v", err)
	}
	var version int
	if err := store.database.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil || version != 6 {
		t.Fatalf("user_version = %d, %v; want 6 unchanged", version, err)
	}
}
