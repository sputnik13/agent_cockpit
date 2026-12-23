//go:build libghostty

package daemon

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/local-repo-explorer/cockpit-mux/persistence"
	"golang.org/x/sys/unix"
)

const (
	agentDeathWriterEnv = "COCKPIT_MUX_TEST_AGENT_DEATH_WRITER"
	agentDeathHomeEnv   = "COCKPIT_MUX_TEST_AGENT_DEATH_HOME"
	agentDeathReadyEnv  = "COCKPIT_MUX_TEST_AGENT_DEATH_READY"
	agentDeathModeEnv   = "COCKPIT_MUX_TEST_AGENT_DEATH_MODE"
)

// recoveredShape is what a topology must keep across a daemon death: window order, active window and pane, layout
// and each pane's key, kind and host reference.
type recoveredShape struct {
	WindowOrder  []string
	ActiveWindow string
	Windows      map[string]recoveredWindow
	Panes        map[string][3]string
}

type recoveredWindow struct {
	ActivePane string
	Zoomed     string
	Layout     *TopologyLayoutNode
}

func shapeOf(topology TopologyResponse) recoveredShape {
	shape := recoveredShape{Windows: map[string]recoveredWindow{}, Panes: map[string][3]string{}}
	for _, session := range topology.Sessions {
		shape.WindowOrder = session.WindowOrder
		shape.ActiveWindow = session.ActiveWindowID
		for _, window := range session.Windows {
			shape.Windows[window.WindowID] = recoveredWindow{ActivePane: window.ActivePaneID, Zoomed: window.ZoomedPaneID, Layout: window.Layout}
			for _, pane := range window.Panes {
				shape.Panes[pane.PaneID] = [3]string{pane.Key, pane.Kind, pane.HostRef}
			}
		}
	}
	return shape
}

// TestAgentPaneDaemonDeathWriter is the writer process of the SIGKILL tests; it does nothing unless launched by one.
// It builds two windows, the first a terminal pane split with an agent pane, the second one agent pane; in the
// "last-shell" mode the terminal shell exits before the kill.
func TestAgentPaneDaemonDeathWriter(t *testing.T) {
	if os.Getenv(agentDeathWriterEnv) != "1" {
		return
	}
	home, err := OpenHome(os.Getenv(agentDeathHomeEnv))
	if err != nil {
		t.Fatal(err)
	}
	operations := NewPersistentOperations(home)
	shell := "printf ready; sleep 30"
	if os.Getenv(agentDeathModeEnv) == "last-shell" {
		shell = "printf ready; sleep 1"
	}
	var root CreateSessionResponse
	decodeResponse(t, requestOperation(t, operations, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", shell}, Key: "term",
	}), &root)
	readSessionUntil(t, operations, root.SessionID, []byte("ready"))
	split := createAgent(t, operations, 2, CreateAgentPaneRequest{PaneID: root.PaneID, Key: "agent:one", HostRef: "host-one", Direction: "vertical", Ratio: 0.35})
	second := createAgent(t, operations, 3, CreateAgentPaneRequest{SessionID: split.LogicalSessionID, Key: "agent:two", HostRef: "host-two"})
	requestOperation(t, operations, 4, methodPaneSelect, SelectPaneRequest{SessionID: split.LogicalSessionID, WindowID: split.WindowID, PaneID: root.PaneID})
	requestOperation(t, operations, 5, methodWindowSelect, SelectWindowRequest{SessionID: split.LogicalSessionID, WindowID: second.WindowID})
	if os.Getenv(agentDeathModeEnv) == "attach" {
		// A client (re)attaches the terminal pane and resizes it after the last interaction, as the app does after
		// every reconnect: neither may change the saved window layout, active pane or active window.
		requestOperation(t, operations, 7, methodSessionAttach, AttachSessionRequest{SessionID: root.SessionID, ClientID: "cockpit-test", ClientKind: "cockpit", Cols: 90, Rows: 30})
		requestOperation(t, operations, 8, methodPaneResize, ResizePaneRequest{PaneID: root.PaneID, ClientID: "cockpit-test", Cols: 100, Rows: 32})
	}
	if os.Getenv(agentDeathModeEnv) == "last-shell" {
		deadline := time.Now().Add(20 * time.Second)
		for {
			operations.mu.Lock()
			exited := operations.sessions[root.SessionID].pane == nil
			operations.mu.Unlock()
			if exited {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("shell did not exit")
			}
			time.Sleep(20 * time.Millisecond)
		}
		time.Sleep(200 * time.Millisecond)
	} else {
		operations.mu.Lock()
		attachment, ok := operations.sessions[root.SessionID].attachment.(*shadowAttachment)
		operations.mu.Unlock()
		if !ok {
			t.Fatal("writer did not create a native attachment")
		}
		if err := attachment.recorder.Flush(); err != nil {
			t.Fatal(err)
		}
	}
	expected, err := json.Marshal(shapeOf(agentTopology(t, operations, 6)))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(os.Getenv(agentDeathReadyEnv), expected, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := syscall.Kill(os.Getpid(), syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	// The signal is asynchronous: never return (and exit 0) before it lands.
	select {}
}

func runAgentDeathWriter(t *testing.T, home Home, mode string) recoveredShape {
	t.Helper()
	ready := filepath.Join(home.Path, "writer-ready")
	command := exec.Command(os.Args[0], "-test.run=^TestAgentPaneDaemonDeathWriter$")
	command.Env = append(os.Environ(), agentDeathWriterEnv+"=1", agentDeathHomeEnv+"="+home.Path, agentDeathReadyEnv+"="+ready, agentDeathModeEnv+"="+mode)
	if err := command.Run(); err == nil {
		t.Fatal("agent-pane writer exited without SIGKILL")
	} else if _, ok := err.(*exec.ExitError); !ok {
		t.Fatalf("run agent-pane writer: %v", err)
	}
	data, err := os.ReadFile(ready)
	if err != nil {
		t.Fatalf("agent-pane writer did not reach its kill point: %v", err)
	}
	var expected recoveredShape
	if err := json.Unmarshal(data, &expected); err != nil {
		t.Fatal(err)
	}
	return expected
}

// MAP3: after SIGKILL with two windows (one mixed split) the reloaded topology has the same windows, layout, active
// pane and per-pane keys, kinds and host references; the agent panes recover without a keyframe or a diagnostic.
func TestAgentPanesSurviveDaemonSIGKILLWithTheirTopology(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	expected := runAgentDeathWriter(t, home, "live")
	if len(expected.Panes) != 3 || len(expected.WindowOrder) != 2 {
		t.Fatalf("writer topology = %#v", expected)
	}

	recovered := NewPersistentOperations(home)
	defer recovered.Close()
	got := shapeOf(agentTopology(t, recovered, 1))
	if !reflect.DeepEqual(got, expected) {
		gotJSON, _ := json.Marshal(got)
		wantJSON, _ := json.Marshal(expected)
		t.Fatalf("recovered topology\n got %s\nwant %s", gotJSON, wantJSON)
	}
	for _, session := range recovered.sessions {
		if session.isAgent() && (session.pane != nil || session.attachment != nil || session.recoveryDiagnostic != "") {
			t.Fatalf("recovered agent pane %s = pane %v attachment %v diagnostic %q, want none", session.paneID, session.pane, session.attachment, session.recoveryDiagnostic)
		}
	}
	for id, pane := range topologyPanes(agentTopology(t, recovered, 2)) {
		if pane.Kind == "agent" && pane.Exited {
			t.Fatalf("recovered agent pane %s reported exited", id)
		}
	}
	// A pane created after recovery does not reuse a recovered identity.
	fresh := createAgent(t, recovered, 3, CreateAgentPaneRequest{Key: "agent:three", HostRef: "host-three"})
	if _, reused := expected.Panes[fresh.PaneID]; reused {
		t.Fatalf("new agent pane reused recovered id %s", fresh.PaneID)
	}
}

// MAP3/MAP10: an attach and a resize after the last interaction (the app reattaches every pane after a reconnect)
// keep the saved layout, active pane and active window, so a later SIGKILL restores the same ones.
func TestAttachAndResizeKeepTheSavedTopologyAcrossSIGKILL(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	expected := runAgentDeathWriter(t, home, "attach")
	recovered := NewPersistentOperations(home)
	defer recovered.Close()
	got := shapeOf(agentTopology(t, recovered, 1))
	if !reflect.DeepEqual(got, expected) {
		gotJSON, _ := json.Marshal(got)
		wantJSON, _ := json.Marshal(expected)
		t.Fatalf("recovered topology after attach+resize\n got %s\nwant %s", gotJSON, wantJSON)
	}
}

// MAP11: the last shell of a mixed session exits, then SIGKILL and reload: the agent panes and their layout remain.
func TestAgentPanesSurviveTheLastShellExitingThenSIGKILL(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	expected := runAgentDeathWriter(t, home, "last-shell")
	recovered := NewPersistentOperations(home)
	defer recovered.Close()
	got := shapeOf(agentTopology(t, recovered, 1))
	for id, pane := range expected.Panes {
		if pane[1] != "agent" {
			continue
		}
		if got.Panes[id] != pane {
			t.Fatalf("agent pane %s after reload = %v, want %v", id, got.Panes[id], pane)
		}
	}
	if !reflect.DeepEqual(got.WindowOrder, expected.WindowOrder) || got.ActiveWindow != expected.ActiveWindow {
		t.Fatalf("window order/active = %v %q, want %v %q", got.WindowOrder, got.ActiveWindow, expected.WindowOrder, expected.ActiveWindow)
	}
	for id, window := range got.Windows {
		if !reflect.DeepEqual(window, expected.Windows[id]) {
			wantJSON, _ := json.Marshal(expected.Windows[id])
			gotJSON, _ := json.Marshal(window)
			t.Fatalf("window %s after reload = %s, want %s", id, gotJSON, wantJSON)
		}
	}
}

// MAP1 (recovery): a catalog written before panes had a kind loads as terminal panes with the same keys, windows
// and layout.
func TestRecoveryReadsAPreKindCatalogAsTerminalPanes(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	writer := NewPersistentOperations(home)
	var root, second CreateSessionResponse
	decodeResponse(t, requestOperation(t, writer, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "printf one; sleep 30"}, Key: "root",
	}), &root)
	decodeResponse(t, requestOperation(t, writer, 2, methodPaneSplit, SplitPaneRequest{
		PaneID: root.PaneID, Command: "/bin/sh", Args: []string{"-c", "printf two; sleep 30"}, Key: "split", Direction: "vertical", Ratio: 0.4,
	}), &second)
	for _, id := range []string{root.SessionID, second.SessionID} {
		writer.mu.Lock()
		attachment := writer.sessions[id].attachment.(*shadowAttachment)
		writer.mu.Unlock()
		if err := attachment.recorder.Flush(); err != nil {
			t.Fatal(err)
		}
	}
	before := shapeOf(agentTopology(t, writer, 3))
	// Strip the columns: what a daemon of the previous schema wrote.
	path := filepath.Join(home.Path, "state.db")
	store, err := persistence.Open(path, persistence.DefaultTailCap*4)
	if err != nil {
		t.Fatal(err)
	}
	store.Close()
	dropKindColumns(t, path)

	recovered := NewPersistentOperations(home)
	defer recovered.Close()
	after := shapeOf(agentTopology(t, recovered, 4))
	for id, pane := range before.Panes {
		if after.Panes[id] != [3]string{pane[0], "terminal", ""} {
			t.Fatalf("pre-kind pane %s = %v, want key %q as a terminal pane", id, after.Panes[id], pane[0])
		}
	}
	if !reflect.DeepEqual(after.Windows, before.Windows) || !reflect.DeepEqual(after.WindowOrder, before.WindowOrder) {
		t.Fatalf("pre-kind layout changed: %#v vs %#v", after, before)
	}
}

// MAP12: mux.upgrade's handoff carries an agent pane: prepare, verify, adopt and activate keep the pane, its host
// reference and the layout, next to a live terminal pane whose descriptor is the only one transferred.
func TestHandoffCarriesAnAgentPane(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	parent := NewPersistentOperationsWithOptions(home, PersistentOptions{PersistScrollback: true})
	defer parent.Close()
	var root CreateSessionResponse
	decodeResponse(t, requestOperation(t, parent, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "while IFS= read -r line; do printf 'adopted:%s\\n' \"$line\"; done"}, Key: "term",
	}), &root)
	agent := createAgent(t, parent, 2, CreateAgentPaneRequest{PaneID: root.PaneID, Key: "agent:one", HostRef: "host-one", Direction: "vertical", Ratio: 0.4})
	window := createAgent(t, parent, 3, CreateAgentPaneRequest{SessionID: agent.LogicalSessionID, Key: "agent:two", HostRef: "host-two"})
	before := shapeOf(agentTopology(t, parent, 4))

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	prepared, err := parent.PrepareHandoff(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Release()
	if prepared.Manifest.Version != handoffAgentManifestVersion || len(prepared.Manifest.Panes) != 3 || len(prepared.Masters) != 1 {
		t.Fatalf("manifest version %d with %d panes and %d descriptors", prepared.Manifest.Version, len(prepared.Manifest.Panes), len(prepared.Masters))
	}
	if err := prepared.Manifest.validate(); err != nil {
		t.Fatal(err)
	}
	if err := VerifyHandoffManifest(prepared.Manifest); err != nil {
		t.Fatal(err)
	}
	// upgradeMux sends the listener first; the shifted manifest must still verify.
	shifted := prepared.Manifest
	shifted.Panes = append([]HandoffPane(nil), prepared.Manifest.Panes...)
	shifted.PlaceListenerFirst()
	if err := shifted.validate(); err != nil {
		t.Fatalf("manifest with the listener first: %v", err)
	}
	for _, pane := range shifted.Panes {
		if pane.isAgent() != (pane.MasterIndex == -1) {
			t.Fatalf("pane %s kind %q master index %d", pane.PaneID, pane.Kind, pane.MasterIndex)
		}
	}

	// The manifest crosses a real socket pair, as mux.upgrade sends it.
	left, right := handoffSocketPair(t)
	defer left.Close()
	defer right.Close()
	sent := make(chan error, 1)
	go func() { sent <- SendHandoff(left, prepared.Manifest, prepared.Masters) }()
	manifest, descriptors, err := ReceiveHandoff(right)
	if err != nil {
		t.Fatal(err)
	}
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
	for index, descriptor := range descriptors {
		duplicate, err := unix.Dup(int(descriptor.Fd()))
		if err != nil {
			t.Fatal(err)
		}
		descriptor.Close()
		descriptors[index] = os.NewFile(uintptr(duplicate), "handoff-master")
	}

	adopted := NewHandoffOperations(home, true)
	defer adopted.Close()
	if err := adopted.AdoptHandoff(manifest, descriptors); err != nil {
		t.Fatal(err)
	}
	if err := adopted.ActivateHandoffPersistence(); err != nil {
		t.Fatal(err)
	}
	after := shapeOf(agentTopology(t, adopted, 5))
	if !reflect.DeepEqual(after, before) {
		gotJSON, _ := json.Marshal(after)
		wantJSON, _ := json.Marshal(before)
		t.Fatalf("topology after the handoff\n got %s\nwant %s", gotJSON, wantJSON)
	}
	for _, id := range []string{agent.PaneID, window.PaneID} {
		pane := topologyPanes(agentTopology(t, adopted, 6))[id]
		if pane.Kind != "agent" || pane.Exited {
			t.Fatalf("adopted agent pane %s = %#v", id, pane)
		}
	}
	// The catalog still holds the agent panes after the adopter took over persistence.
	if version, panes := catalogSchema(t, home); version != persistence.AgentSchemaVersion || len(panes) < 2 {
		t.Fatalf("catalog after handoff: schema %d, panes %#v", version, panes)
	}
	// The terminal pane still works through the adopter, and an agent pane still refuses terminal operations.
	requestOperation(t, adopted, 7, methodPaneWrite, WritePaneRequest{PaneID: root.PaneID, Data: []byte("hello\n"), Kind: "input"})
	if output := readSessionUntil(t, adopted, root.SessionID, []byte("adopted:hello")); !strings.Contains(string(output), "adopted:hello") {
		t.Fatalf("adopted terminal output = %q", output)
	}
	if err := handleError(adopted, 8, methodSessionAttach, AttachSessionRequest{SessionID: agent.SessionID, Cols: 80, Rows: 24}, t); err == nil {
		t.Fatal("attach to an adopted agent pane was accepted")
	}
}

// A manifest without an agent pane keeps the previous version, so an upgrade to or from an older daemon still works;
// one with an agent pane is refused by a daemon that only knows the previous version.
func TestHandoffManifestVersionDependsOnAgentPanes(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	parent := NewPersistentOperationsWithOptions(home, PersistentOptions{PersistScrollback: true})
	defer parent.Close()
	var root CreateSessionResponse
	decodeResponse(t, requestOperation(t, parent, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "sleep 30"}, Key: "term",
	}), &root)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	prepared, err := parent.PrepareHandoff(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if prepared.Manifest.Version != handoffManifestVersion {
		t.Fatalf("terminal-only manifest version = %d, want %d", prepared.Manifest.Version, handoffManifestVersion)
	}
	prepared.Release()
	createAgent(t, parent, 2, CreateAgentPaneRequest{PaneID: root.PaneID, Key: "agent", HostRef: "host"})
	prepared, err = parent.PrepareHandoff(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Release()
	older := prepared.Manifest
	older.Version = handoffManifestVersion
	if err := older.validate(); err == nil {
		t.Fatal("an agent pane in a previous-version manifest was accepted")
	}
}

// flushRecorders makes every live terminal pane's content durable, as a clean running daemon would have.
func flushRecorders(t *testing.T, operations *Operations) {
	t.Helper()
	operations.mu.Lock()
	defer operations.mu.Unlock()
	for _, session := range operations.sessions {
		if attachment, ok := session.attachment.(*shadowAttachment); ok {
			if err := attachment.recorder.Flush(); err != nil {
				t.Fatal(err)
			}
		}
	}
}

func killDaemonStyle(operations *Operations) {
	// A daemon death leaves the catalog as written; stop the shells without the graceful reap.
	operations.mu.Lock()
	defer operations.mu.Unlock()
	for _, session := range operations.sessions {
		if session.pane != nil {
			_ = session.pane.Terminate()
			session.pane = nil
		}
	}
	operations.persistencePath = ""
}

// A retried session.destroy{logical id} after the recovered terminal pane was destroyed must not remove a live
// agent pane of the same logical session: only the app-first close may.
func TestRetriedLogicalDestroyDoesNotRemoveARecoveredAgentPane(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	writer := NewPersistentOperations(home)
	var root CreateSessionResponse
	decodeResponse(t, requestOperation(t, writer, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "printf ready; sleep 30"}, Key: "term",
	}), &root)
	readSessionUntil(t, writer, root.SessionID, []byte("ready"))
	agent := createAgent(t, writer, 2, CreateAgentPaneRequest{PaneID: root.PaneID, Key: "agent", HostRef: "host-1", Direction: "vertical", Ratio: 0.4})
	flushRecorders(t, writer)
	killDaemonStyle(writer)

	recovered := NewPersistentOperations(home)
	defer recovered.Close()
	requestOperation(t, recovered, 3, methodSessionDestroy, DestroySessionRequest{SessionID: "recovered-" + root.PaneID})
	_ = handleError(recovered, 4, methodSessionDestroy, DestroySessionRequest{SessionID: root.SessionID}, t)
	if pane, ok := topologyPanes(agentTopology(t, recovered, 5))[agent.PaneID]; !ok || pane.Kind != "agent" {
		t.Fatalf("agent pane after the retried logical destroy = %#v (present %v)", pane, ok)
	}
}

// A recovered project with no saved selection places a no-target agent pane in the topology's own active logical
// session, not in a second one.
func TestNoTargetAgentPaneUsesTheTopologyActiveSessionAfterRecovery(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	writer := NewPersistentOperations(home)
	var root CreateSessionResponse
	decodeResponse(t, requestOperation(t, writer, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "printf ready; sleep 30"}, Key: "term",
	}), &root)
	readSessionUntil(t, writer, root.SessionID, []byte("ready"))
	first := createAgent(t, writer, 2, CreateAgentPaneRequest{PaneID: root.PaneID, Key: "agent:one", HostRef: "host-1"})
	flushRecorders(t, writer)
	killDaemonStyle(writer)

	recovered := NewPersistentOperations(home)
	defer recovered.Close()
	recovered.mu.Lock()
	recovered.activeLogicalByProject = map[string]string{}
	recovered.mu.Unlock()
	second := createAgent(t, recovered, 3, CreateAgentPaneRequest{Key: "agent:two", HostRef: "host-2"})
	if second.LogicalSessionID != first.LogicalSessionID {
		t.Fatalf("no-target agent pane went to logical session %q, want the recovered %q", second.LogicalSessionID, first.LogicalSessionID)
	}
	if topology := agentTopology(t, recovered, 4); len(topology.Sessions) != 1 {
		t.Fatalf("logical sessions after the no-target create = %d, want 1", len(topology.Sessions))
	}
}

// Graceful Close keeps a session that holds an agent pane: its agent pane's window stays and the terminal-only
// window's panes are reaped.
func TestGracefulCloseKeepsOnlyTheAgentPanesWindow(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	operations := NewPersistentOperations(home)
	var root CreateSessionResponse
	decodeResponse(t, requestOperation(t, operations, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "printf ready; sleep 30"}, Key: "term",
	}), &root)
	readSessionUntil(t, operations, root.SessionID, []byte("ready"))
	agent := createAgent(t, operations, 2, CreateAgentPaneRequest{PaneID: root.PaneID, Key: "agent", HostRef: "host-1", Direction: "vertical", Ratio: 0.4})
	var terminalWindow CreateSessionResponse
	decodeResponse(t, requestOperation(t, operations, 3, methodWindowNew, NewWindowRequest{
		SessionID: root.SessionID, Command: "/bin/sh", Args: []string{"-c", "sleep 30"}, Key: "term-only",
	}), &terminalWindow)
	if err := operations.Close(); err != nil {
		t.Fatal(err)
	}

	recovered := NewPersistentOperations(home)
	defer recovered.Close()
	topology := agentTopology(t, recovered, 4)
	panes := topologyPanes(topology)
	if len(panes) != 1 || panes[agent.PaneID].Kind != "agent" {
		t.Fatalf("panes after a graceful close = %#v, want only the agent pane", panes)
	}
	windows := 0
	for _, session := range topology.Sessions {
		windows += len(session.Windows)
	}
	if windows != 1 {
		t.Fatalf("windows after a graceful close = %d, want 1", windows)
	}
}

// A catalog holding two agent panes for one host reference (a failed create whose cleanup also failed) recovers one:
// the oldest, and the duplicate is gone from the catalog.
func TestRecoveryDedupesAgentPanesByHostReference(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	writer := NewPersistentOperations(home)
	first := createAgent(t, writer, 1, CreateAgentPaneRequest{Key: "agent", HostRef: "host-1"})
	killDaemonStyle(writer)
	store, err := persistence.Open(filepath.Join(home.Path, "state.db"), persistence.DefaultTailCap*4)
	if err != nil {
		t.Fatal(err)
	}
	for _, err := range []error{
		store.UpsertWindow(persistence.WindowRecord{ID: "window-90", SessionID: first.LogicalSessionID, Name: "window-90", Index: 1, LayoutJSON: "{}"}),
		store.UpsertPane(persistence.PaneRecord{ID: "pane-90", WindowID: "window-90", SessionID: first.LogicalSessionID, Cols: 80, Rows: 24, Key: "agent", Kind: persistence.KindAgent, HostRef: "host-1"}),
	} {
		if err != nil {
			t.Fatal(err)
		}
	}
	store.Close()
	recovered := NewPersistentOperations(home)
	defer recovered.Close()
	panes := topologyPanes(agentTopology(t, recovered, 2))
	if _, ok := panes[first.PaneID]; !ok || len(panes) != 1 {
		t.Fatalf("recovered panes = %v, want only %s", panes, first.PaneID)
	}
	if _, rows := catalogSchema(t, home); len(rows) != 1 || rows[0].PaneID != first.PaneID {
		t.Fatalf("catalog panes after recovery = %v", rows)
	}
}
