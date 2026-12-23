package daemon

import (
	"bytes"
	"path/filepath"
	"testing"

	"github.com/local-repo-explorer/cockpit-mux/persistence"
)

func topologySpecs(t *testing.T, operations *Operations, id uint64) map[string][]byte {
	t.Helper()
	var topology TopologyResponse
	decodeResponse(t, requestOperation(t, operations, id, methodSessionTopology, struct{}{}), &topology)
	specs := map[string][]byte{}
	for _, session := range topology.Sessions {
		for _, window := range session.Windows {
			for _, pane := range window.Panes {
				specs[pane.Key] = pane.ResumeSpec
			}
		}
	}
	return specs
}

func TestResumeSpecIsStoredAndReturnedOpaquelyAtAllThreeCreationSites(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	operations := NewPersistentOperations(home)
	sleep := []string{"-c", "sleep 30"}
	var root, split, window CreateSessionResponse
	decodeResponse(t, requestOperation(t, operations, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: sleep, Key: "root", ResumeSpec: []byte(`{"a":1}`),
	}), &root)
	decodeResponse(t, requestOperation(t, operations, 2, methodPaneSplit, SplitPaneRequest{
		PaneID: root.PaneID, Command: "/bin/sh", Args: sleep, Key: "split", ResumeSpec: []byte("not json: \x00\xff opaque"),
	}), &split)
	decodeResponse(t, requestOperation(t, operations, 3, methodWindowNew, NewWindowRequest{
		SessionID: root.SessionID, Command: "/bin/sh", Args: sleep, Key: "window", ResumeSpec: []byte(`{"c":3}`),
	}), &window)
	requestOperation(t, operations, 4, methodWindowNew, NewWindowRequest{
		SessionID: root.SessionID, Command: "/bin/sh", Args: sleep, Key: "plain",
	})

	got := topologySpecs(t, operations, 5)
	if !bytes.Equal(got["root"], []byte(`{"a":1}`)) || !bytes.Equal(got["split"], []byte("not json: \x00\xff opaque")) ||
		!bytes.Equal(got["window"], []byte(`{"c":3}`)) || len(got["plain"]) != 0 {
		t.Fatalf("resume specs in topology = %q", got)
	}

	store, err := persistence.Open(filepath.Join(home.Path, "state.db"), 1024)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	stored, err := store.PaneResumes()
	if err != nil || len(stored) != 3 || !bytes.Equal(stored[root.PaneID], []byte(`{"a":1}`)) {
		t.Fatalf("persisted specs = %q, %v", stored, err)
	}

	requestOperation(t, operations, 6, methodSessionDestroy, DestroySessionRequest{SessionID: window.SessionID})
	stored, _ = store.PaneResumes()
	if _, kept := stored[window.PaneID]; kept {
		t.Fatalf("a destroyed pane must lose its spec: %q", stored)
	}
	if _, kept := stored[root.PaneID]; !kept {
		t.Fatalf("destroying one pane must keep the others' specs: %q", stored)
	}
}

func TestOversizedResumeSpecCreatesNoPane(t *testing.T) {
	operations := NewOperations()
	huge := make([]byte, persistence.MaxResumeSpec+1)
	if _, err := operations.create(CreateSessionRequest{Command: "/bin/sh", Args: []string{"-c", "sleep 30"}, Key: "big", ResumeSpec: huge}, ""); err == nil {
		t.Fatal("an oversized resume spec must be refused")
	}
	if len(operations.panes) != 0 {
		t.Fatalf("a refused create left %d panes", len(operations.panes))
	}
}
