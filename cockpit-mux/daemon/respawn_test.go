//go:build libghostty

package daemon

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/local-repo-explorer/cockpit-mux/persistence"
)

// A pane recovered after a daemon death is read-only. pane.respawn starts a process in its place and the pane keeps
// its recorded screen, its identity and its resume spec.
func TestRespawnStartsAProcessInARecoveredPaneAndKeepsItsScreenAndSpec(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	payload := []byte("\x1b[1;1Hbefore-the-crash")
	ready := filepath.Join(home.Path, "writer-ready")
	writer := exec.Command(os.Args[0], "-test.run=^TestDaemonDeathRecoveryWriter$")
	writer.Env = append(os.Environ(), daemonDeathWriterEnv+"=1", daemonDeathHomeEnv+"="+home.Path,
		daemonDeathReadyEnv+"="+ready, daemonDeathPayloadEnv+"="+string(payload)+"\x1b[?1049h\x1b[2;1Halternate")
	if err := writer.Run(); err == nil {
		t.Fatal("daemon-death writer exited without SIGKILL")
	}
	if _, err := os.Stat(ready); err != nil {
		t.Fatalf("writer did not commit before SIGKILL: %v", err)
	}
	spec := []byte(`{"harness":"claude","resume":"abc"}`)
	store, err := persistence.Open(filepath.Join(home.Path, "state.db"), persistence.DefaultTailCap*4)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.SetPaneResume("pane-1", spec); err != nil {
		t.Fatal(err)
	}
	store.Close()

	recovered := NewPersistentOperations(home)
	item := onlyRecoveredCatalogItem(t, recovered)
	var topology TopologyResponse
	decodeResponse(t, requestOperation(t, recovered, 1, methodSessionTopology, struct{}{}), &topology)
	pane := topology.Sessions[0].Windows[0].Panes[0]
	if !pane.Exited || !bytes.Equal(pane.ResumeSpec, spec) {
		t.Fatalf("recovered pane = exited %v spec %q, want exited with the stored spec", pane.Exited, pane.ResumeSpec)
	}

	if _, err := recovered.respawn(RespawnPaneRequest{PaneID: pane.PaneID}); !errors.Is(err, ErrCommandRequired) {
		t.Fatalf("respawn without a command = %v, want ErrCommandRequired", err)
	}
	if _, err := recovered.respawn(RespawnPaneRequest{PaneID: "nope", Command: "/bin/sh"}); !errors.Is(err, ErrPaneNotFound) {
		t.Fatalf("respawn of an unknown pane = %v, want ErrPaneNotFound", err)
	}
	if _, err := recovered.respawn(RespawnPaneRequest{
		PaneID: pane.PaneID, Command: "/bin/sh", Args: []string{"-c", "printf after-respawn; sleep 30"},
	}); err != nil {
		t.Fatalf("respawn: %v", err)
	}
	if output := readSessionUntil(t, recovered, item.SessionID, []byte("after-respawn")); !bytes.Contains(output, []byte("after-respawn")) {
		t.Fatalf("respawned output = %q", output)
	}

	decodeResponse(t, requestOperation(t, recovered, 2, methodSessionTopology, struct{}{}), &topology)
	live := topology.Sessions[0].Windows[0].Panes[0]
	if live.Exited || live.PaneID != pane.PaneID || live.Key != pane.Key || !bytes.Equal(live.ResumeSpec, spec) {
		t.Fatalf("respawned pane = %+v, want the same pane, live, with its spec", live)
	}
	// A pane that is live now is not recovered any more.
	if _, err := recovered.respawn(RespawnPaneRequest{PaneID: pane.PaneID, Command: "/bin/sh"}); !errors.Is(err, ErrPaneNotRecovered) {
		t.Fatalf("second respawn = %v, want ErrPaneNotRecovered", err)
	}

	var attach AttachSessionResponse
	decodeResponse(t, requestOperation(t, recovered, 3, methodSessionAttach, AttachSessionRequest{SessionID: item.SessionID, Cols: 100, Rows: 32}), &attach)
	consumer, err := NewShadow(100, 32)
	if err != nil {
		t.Fatal(err)
	}
	defer consumer.Close()
	consumer.Feed(attach.Seed)
	expected, err := NewShadow(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer expected.Close()
	expected.Feed(append(append([]byte{}, payload...), "\x1b[?1049h\x1b[2;1Halternate"...))
	expected.Feed([]byte("after-respawn"))
	if err := expected.Resize(100, 32); err != nil {
		t.Fatal(err)
	}
	assertSameShadowSeed(t, consumer, expected, "recorded screen plus respawned output")
	requestOperation(t, recovered, 4, methodSessionDestroy, DestroySessionRequest{SessionID: item.SessionID})
}
