package daemon

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/local-repo-explorer/cockpit-mux/persistence"
	_ "modernc.org/sqlite"
)

func agentTopology(t *testing.T, operations *Operations, id uint64) TopologyResponse {
	t.Helper()
	var topology TopologyResponse
	decodeResponse(t, requestOperation(t, operations, id, methodSessionTopology, struct{}{}), &topology)
	return topology
}

func topologyPanes(topology TopologyResponse) map[string]TopologyPane {
	panes := map[string]TopologyPane{}
	for _, session := range topology.Sessions {
		for _, window := range session.Windows {
			for _, pane := range window.Panes {
				panes[pane.PaneID] = pane
			}
		}
	}
	return panes
}

func createAgent(t *testing.T, operations *Operations, id uint64, input CreateAgentPaneRequest) CreateAgentPaneResponse {
	t.Helper()
	var response CreateAgentPaneResponse
	decodeResponse(t, requestOperation(t, operations, id, methodPaneCreateAgent, input), &response)
	return response
}

func handleError(operations *Operations, id uint64, method string, value any, t *testing.T) error {
	t.Helper()
	_, err := operations.Handle(context.Background(), operationRequest(t, id, method, value))
	return err
}

// MAP2 and MAP17 (daemon half): an agent pane in a new window and as a split of a terminal pane, in a project that
// has no logical session yet; both appear with kind, key and host reference, and no pty is started.
func TestAgentPaneIsCreatedInANewWindowAndAsASplitWithoutAPty(t *testing.T) {
	operations := NewOperations()
	starts := 0
	operations.starter = func(command string, args ...string) (*Pane, error) {
		starts++
		return StartPane(command, args...)
	}
	alone := createAgent(t, operations, 1, CreateAgentPaneRequest{Key: "agent:a", HostRef: "host-a"})
	if alone.LogicalSessionID == "" || alone.WindowID == "" || alone.PaneID == "" {
		t.Fatalf("agent pane in a project with no session = %#v", alone)
	}
	var root CreateSessionResponse
	decodeResponse(t, requestOperation(t, operations, 2, methodWindowNew, NewWindowRequest{
		SessionID: alone.LogicalSessionID, Command: "/bin/sh", Args: []string{"-c", "sleep 30"}, Key: "term",
	}), &root)
	if starts != 1 {
		t.Fatalf("pty starts = %d, want exactly the one terminal window", starts)
	}
	split := createAgent(t, operations, 3, CreateAgentPaneRequest{PaneID: root.PaneID, Key: "agent:b", HostRef: "host-b", Direction: "vertical", Ratio: 0.3})
	window := createAgent(t, operations, 4, CreateAgentPaneRequest{SessionID: alone.LogicalSessionID, Key: "agent:c", HostRef: "host-c"})
	if starts != 1 {
		t.Fatalf("pty starts after agent panes = %d, want 1", starts)
	}
	if split.LogicalSessionID != alone.LogicalSessionID || window.LogicalSessionID != alone.LogicalSessionID {
		t.Fatalf("agent panes landed in other logical sessions: %#v %#v", split, window)
	}

	topology := agentTopology(t, operations, 5)
	panes := topologyPanes(topology)
	want := map[string]struct{ kind, key, host string }{
		alone.PaneID:  {"agent", "agent:a", "host-a"},
		root.PaneID:   {"terminal", "term", ""},
		split.PaneID:  {"agent", "agent:b", "host-b"},
		window.PaneID: {"agent", "agent:c", "host-c"},
	}
	for id, expected := range want {
		pane, ok := panes[id]
		if !ok || pane.Kind != expected.kind || pane.Key != expected.key || pane.HostRef != expected.host {
			t.Fatalf("topology pane %s = %#v, want %+v", id, pane, expected)
		}
		if expected.kind == "agent" && (pane.Exited || pane.Cols != 80 || pane.Rows != 24) {
			t.Fatalf("agent pane %s = %#v, want live with the placeholder geometry", id, pane)
		}
	}
	logical := topology.Sessions[0]
	if len(logical.Windows) != 3 {
		t.Fatalf("windows = %#v, want 3 (agent, terminal+split, agent)", logical.Windows)
	}
	var mixed TopologyWindow
	for _, candidate := range logical.Windows {
		if len(candidate.Panes) == 2 {
			mixed = candidate
		}
	}
	if mixed.Layout == nil || mixed.Layout.Direction != "vertical" || mixed.Layout.Ratio != 0.3 || mixed.Layout.First.PaneID != root.PaneID || mixed.Layout.Second.PaneID != split.PaneID || mixed.ActivePaneID != split.PaneID {
		t.Fatalf("mixed window = %#v, want root | agent split, agent active", mixed)
	}
	if logical.ActiveWindowID != window.WindowID {
		t.Fatalf("active window = %q, want the newest %q", logical.ActiveWindowID, window.WindowID)
	}
	for _, session := range operations.sessions {
		if session.isAgent() && (session.pane != nil || session.attachment != nil) {
			t.Fatalf("agent pane %s holds a pty or attachment", session.paneID)
		}
	}
	// session.list reports the same kind and reference.
	var listed ListSessionsResponse
	decodeResponse(t, requestOperation(t, operations, 6, methodSessionList, struct{}{}), &listed)
	for _, item := range listed.Sessions {
		if expected := want[item.PaneID]; item.Kind != expected.kind || item.HostRef != expected.host || (expected.kind == "agent" && item.Exited) {
			t.Fatalf("session.list item %#v, want %+v", item, expected)
		}
	}
	requestOperation(t, operations, 7, methodSessionDestroy, DestroySessionRequest{SessionID: root.SessionID})
}

// MAP1 (daemon half): panes the daemon created without an agent read as terminal panes.
func TestTerminalPanesReadAsTerminalKind(t *testing.T) {
	operations := NewOperations()
	var created CreateSessionResponse
	decodeResponse(t, requestOperation(t, operations, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "sleep 30"}, Key: "term",
	}), &created)
	pane := topologyPanes(agentTopology(t, operations, 2))[created.PaneID]
	if pane.Kind != "terminal" || pane.HostRef != "" || pane.Key != "term" {
		t.Fatalf("terminal pane = %#v", pane)
	}
	requestOperation(t, operations, 3, methodSessionDestroy, DestroySessionRequest{SessionID: created.SessionID})
}

// MAP5: select, zoom, ratio and close work on an agent pane and leave the layout consistent.
func TestAgentPaneSupportsSelectZoomRatioAndClose(t *testing.T) {
	operations := NewOperations()
	var root CreateSessionResponse
	decodeResponse(t, requestOperation(t, operations, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "sleep 30"}, Key: "term",
	}), &root)
	agent := createAgent(t, operations, 2, CreateAgentPaneRequest{PaneID: root.PaneID, Key: "agent", HostRef: "host"})
	second := createAgent(t, operations, 3, CreateAgentPaneRequest{SessionID: agent.LogicalSessionID, Key: "agent2", HostRef: "host2"})

	var topology TopologyResponse
	decodeResponse(t, requestOperation(t, operations, 4, methodPaneSelect, SelectPaneRequest{SessionID: agent.LogicalSessionID, WindowID: agent.WindowID, PaneID: agent.PaneID}), &topology)
	if got := topology.Sessions[0].ActiveWindowID; got != agent.WindowID {
		t.Fatalf("active window after selecting the agent pane = %q", got)
	}
	decodeResponse(t, requestOperation(t, operations, 5, methodPaneZoom, ZoomPaneRequest{SessionID: agent.LogicalSessionID, WindowID: agent.WindowID, PaneID: agent.PaneID}), &topology)
	if window := topology.Sessions[0].Windows[0]; window.ZoomedPaneID != agent.PaneID || window.ActivePaneID != agent.PaneID {
		t.Fatalf("zoom of the agent pane = %#v", window)
	}
	decodeResponse(t, requestOperation(t, operations, 6, methodPaneResizeSplit, ResizeSplitRequest{SessionID: agent.LogicalSessionID, WindowID: agent.WindowID, PaneID: agent.PaneID, Ratio: 0.7}), &topology)
	if layout := topology.Sessions[0].Windows[0].Layout; layout == nil || layout.Ratio != 0.7 {
		t.Fatalf("layout after the ratio change = %#v", layout)
	}

	// Closing the split's agent pane lets its terminal neighbour take the space.
	requestOperation(t, operations, 7, methodSessionDestroy, DestroySessionRequest{SessionID: agent.SessionID})
	topology = agentTopology(t, operations, 8)
	window := topology.Sessions[0].Windows[0]
	if len(window.Panes) != 1 || window.Layout == nil || window.Layout.PaneID != root.PaneID || window.ZoomedPaneID != "" {
		t.Fatalf("window after closing the agent pane = %#v", window)
	}
	// Closing a window's only agent pane removes the window; the session and its other window stay.
	decodeResponse(t, requestOperation(t, operations, 9, methodWindowDestroy, DestroyWindowRequest{SessionID: second.LogicalSessionID, WindowID: second.WindowID}), &topology)
	if len(topology.Sessions) != 1 || len(topology.Sessions[0].Windows) != 1 || topology.Sessions[0].Windows[0].Panes[0].PaneID != root.PaneID {
		t.Fatalf("topology after closing the agent window = %#v", topology)
	}
	requestOperation(t, operations, 10, methodSessionDestroy, DestroySessionRequest{SessionID: root.SessionID})
}

// MAP6: input broadcast to a window's panes never reaches an agent pane, and never fails because of one.
func TestInputBroadcastSkipsAnAgentPane(t *testing.T) {
	operations := NewOperations()
	var first, second CreateSessionResponse
	decodeResponse(t, requestOperation(t, operations, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "cat >/dev/null"}, Key: "one",
	}), &first)
	decodeResponse(t, requestOperation(t, operations, 2, methodPaneSplit, SplitPaneRequest{
		PaneID: first.PaneID, Command: "/bin/sh", Args: []string{"-c", "cat >/dev/null"}, Key: "two",
	}), &second)
	agent := createAgent(t, operations, 3, CreateAgentPaneRequest{PaneID: first.PaneID, Key: "agent", HostRef: "host"})
	for index, paneID := range []string{first.PaneID, second.PaneID, agent.PaneID} {
		requestOperation(t, operations, uint64(10+index), methodPaneBroadcast, SetPaneBroadcastRequest{PaneID: paneID, Enabled: true})
	}
	// Every peer is in one window; the agent pane has broadcast on and must still be skipped without error.
	operations.mu.Lock()
	for _, session := range operations.sessions {
		session.windowID = operations.sessions[first.SessionID].windowID
	}
	operations.mu.Unlock()
	requestOperation(t, operations, 20, methodPaneWrite, WritePaneRequest{PaneID: first.PaneID, Data: []byte("typed\r"), Kind: "input"})
	// The terminal peer in the window DID receive the broadcast (its cat echoes it), so skipping the agent pane
	// is not the broadcast silently doing nothing.
	if output := readSessionUntil(t, operations, second.SessionID, []byte("typed")); !strings.Contains(string(output), "typed") {
		t.Fatalf("terminal peer output = %q, want the broadcast", output)
	}
	if err := handleError(operations, 21, methodPaneWrite, WritePaneRequest{PaneID: agent.PaneID, Data: []byte("x"), Kind: "input"}, t); !errors.Is(err, ErrAgentPane) {
		t.Fatalf("write to an agent pane error = %v, want ErrAgentPane", err)
	}
	requestOperation(t, operations, 22, methodSessionDestroy, DestroySessionRequest{SessionID: first.SessionID})
	requestOperation(t, operations, 23, methodSessionDestroy, DestroySessionRequest{SessionID: second.SessionID})
}

// MAP18: respawn and attach on an agent pane are refused with a clear error; so are resize and write.
func TestAgentPaneRefusesRespawnAttachResizeAndWrite(t *testing.T) {
	operations := NewOperations()
	agent := createAgent(t, operations, 1, CreateAgentPaneRequest{Key: "agent", HostRef: "host"})
	for method, value := range map[string]any{
		methodPaneRespawn:   RespawnPaneRequest{PaneID: agent.PaneID, Command: "/bin/sh"},
		methodSessionAttach: AttachSessionRequest{SessionID: agent.SessionID, Cols: 80, Rows: 24},
		methodPaneResize:    ResizePaneRequest{PaneID: agent.PaneID, Cols: 100, Rows: 30},
		methodPaneWrite:     WritePaneRequest{PaneID: agent.PaneID, Data: []byte("x")},
	} {
		if err := handleError(operations, 2, method, value, t); !errors.Is(err, ErrAgentPane) {
			t.Fatalf("%s on an agent pane error = %v, want ErrAgentPane", method, err)
		}
	}
}

// MAP14 (daemon half): a window holding only an agent pane is never reported exited.
func TestWindowWithOnlyAnAgentPaneIsNotExited(t *testing.T) {
	operations := NewOperations()
	agent := createAgent(t, operations, 1, CreateAgentPaneRequest{Key: "agent", HostRef: "host"})
	topology := agentTopology(t, operations, 2)
	pane := topologyPanes(topology)[agent.PaneID]
	if pane.Exited || len(topology.Sessions[0].Windows) != 1 {
		t.Fatalf("agent-only window = %#v", topology)
	}
	var output ReadPaneOutputResponse
	decodeResponse(t, requestOperation(t, operations, 3, methodPaneOutput, ReadPaneOutputRequest{PaneID: agent.PaneID}), &output)
	if output.Exited {
		t.Fatal("pane.output reported an agent pane exited")
	}
}

func TestAgentPaneRequestIsValidatedAndProjectScoped(t *testing.T) {
	operations := NewOperations()
	if err := handleError(operations, 1, methodPaneCreateAgent, CreateAgentPaneRequest{Key: "agent"}, t); !errors.Is(err, ErrInvalidAgentPane) {
		t.Fatalf("agent pane without a host reference error = %v", err)
	}
	if err := handleError(operations, 2, methodPaneCreateAgent, CreateAgentPaneRequest{PaneID: "pane-1", SessionID: "session-1", HostRef: "h"}, t); !errors.Is(err, ErrInvalidAgentPane) {
		t.Fatalf("agent pane with two targets error = %v", err)
	}
	if err := handleError(operations, 3, methodPaneCreateAgent, CreateAgentPaneRequest{PaneID: "pane-9", HostRef: "h"}, t); !errors.Is(err, ErrPaneNotFound) {
		t.Fatalf("agent pane split of a missing pane error = %v", err)
	}
	own, err := operations.Handle(context.Background(), scopedOperationRequest(t, "project-a", 4, methodPaneCreateAgent, CreateAgentPaneRequest{Key: "a", HostRef: "h"}))
	if err != nil {
		t.Fatal(err)
	}
	var created CreateAgentPaneResponse
	decodeResponse(t, own, &created)
	if _, err := operations.Handle(context.Background(), scopedOperationRequest(t, "project-b", 5, methodPaneCreateAgent, CreateAgentPaneRequest{PaneID: created.PaneID, HostRef: "h"})); !errors.Is(err, ErrProjectScope) {
		t.Fatalf("split of another project's pane error = %v, want ErrProjectScope", err)
	}
	// A project with no session of its own gets its own logical session, not project-a's.
	other, err := operations.Handle(context.Background(), scopedOperationRequest(t, "project-b", 6, methodPaneCreateAgent, CreateAgentPaneRequest{Key: "b", HostRef: "h"}))
	if err != nil {
		t.Fatal(err)
	}
	var otherCreated CreateAgentPaneResponse
	decodeResponse(t, other, &otherCreated)
	if otherCreated.LogicalSessionID == created.LogicalSessionID {
		t.Fatal("two projects share a logical session")
	}
	// A second agent pane in a project with a session joins it as a new window.
	again, err := operations.Handle(context.Background(), scopedOperationRequest(t, "project-a", 7, methodPaneCreateAgent, CreateAgentPaneRequest{Key: "a2", HostRef: "h2"}))
	if err != nil {
		t.Fatal(err)
	}
	var second CreateAgentPaneResponse
	decodeResponse(t, again, &second)
	if second.LogicalSessionID != created.LogicalSessionID || second.WindowID == created.WindowID {
		t.Fatalf("second agent pane = %#v, want a new window of %q", second, created.LogicalSessionID)
	}
}

// An operation the daemon does not know is still answered with the unknown-operation error the app relies on.
func TestUnknownOperationIsStillRefusedAsUnknown(t *testing.T) {
	operations := NewOperations()
	for _, method := range []string{"window.moveTo", "pane.move", "pane.createAgentX"} {
		if err := handleError(operations, 1, method, struct{}{}, t); !errors.Is(err, ErrUnknownOperation) {
			t.Fatalf("%s error = %v, want ErrUnknownOperation", method, err)
		}
	}
}

func catalogSchema(t *testing.T, home Home) (version int, panes []persistence.CatalogPane) {
	t.Helper()
	store, err := persistence.Open(filepath.Join(home.Path, "state.db"), persistence.DefaultTailCap*4)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	panes, err = store.CatalogPanes()
	if err != nil {
		t.Fatal(err)
	}
	// The version is read through a second handle: an older daemon's rule is "user_version > 6".
	return catalogUserVersion(t, filepath.Join(home.Path, "state.db")), panes
}

// The first agent pane written raises the schema; a daemon that only holds terminal panes does not.
func TestPersistentAgentPaneRaisesTheSchemaOnlyWhenWritten(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	operations := NewPersistentOperations(home)
	var root CreateSessionResponse
	decodeResponse(t, requestOperation(t, operations, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "sleep 30"}, Key: "term",
	}), &root)
	if version, _ := catalogSchema(t, home); version != persistence.SchemaVersion {
		t.Fatalf("schema with only a terminal pane = %d, want %d", version, persistence.SchemaVersion)
	}
	agent := createAgent(t, operations, 2, CreateAgentPaneRequest{PaneID: root.PaneID, Key: "agent", HostRef: "host-1"})
	version, panes := catalogSchema(t, home)
	if version != persistence.AgentSchemaVersion {
		t.Fatalf("schema with an agent pane = %d, want %d", version, persistence.AgentSchemaVersion)
	}
	found := false
	for _, pane := range panes {
		if pane.PaneID == agent.PaneID {
			found = pane.Kind == "agent" && pane.HostRef == "host-1" && pane.Key == "agent"
		}
	}
	if !found {
		t.Fatalf("catalog panes = %#v, want the agent pane with its reference", panes)
	}
	requestOperation(t, operations, 3, methodSessionDestroy, DestroySessionRequest{SessionID: root.SessionID})
}

// MAP11 (liveness rule): the last shell of a mixed session exits and the session, its agent pane and its layout
// stay in the catalog.
func TestExitOfTheLastShellKeepsAMixedSession(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	operations := NewPersistentOperations(home)
	defer operations.Close()
	var mixed CreateSessionResponse
	decodeResponse(t, requestOperation(t, operations, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "sleep 0.3"}, Key: "mixed",
	}), &mixed)
	agent := createAgent(t, operations, 2, CreateAgentPaneRequest{PaneID: mixed.PaneID, Key: "agent", HostRef: "host-1"})
	deadline := time.Now().Add(10 * time.Second)
	for {
		operations.mu.Lock()
		exited := operations.sessions[mixed.SessionID].pane == nil
		operations.mu.Unlock()
		if exited {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("shells did not exit")
		}
		time.Sleep(20 * time.Millisecond)
	}
	time.Sleep(100 * time.Millisecond)
	_, panes := catalogSchema(t, home)
	ids := map[string]bool{}
	for _, pane := range panes {
		ids[pane.PaneID] = true
	}
	if !ids[agent.PaneID] {
		t.Fatalf("catalog after the last shell exited = %#v, want the agent pane kept", panes)
	}
	topology := agentTopology(t, operations, 9)
	pane := topologyPanes(topology)[agent.PaneID]
	if pane.Exited || pane.HostRef != "host-1" {
		t.Fatalf("agent pane after its session's last shell exited = %#v", pane)
	}
}

func catalogUserVersion(t *testing.T, path string) int {
	t.Helper()
	database, err := sql.Open("sqlite", "file:"+path+"?mode=ro")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	var version int
	if err := database.QueryRow(`PRAGMA user_version`).Scan(&version); err != nil {
		t.Fatal(err)
	}
	return version
}

// dropKindColumns rewrites a catalog as the previous schema wrote it: no kind or host_ref column.
func dropKindColumns(t *testing.T, path string) {
	t.Helper()
	database, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	for _, statement := range []string{`ALTER TABLE panes DROP COLUMN kind`, `ALTER TABLE panes DROP COLUMN host_ref`} {
		if _, err := database.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
}

// rollbackState is everything a failed pane.createAgent must leave exactly as it found it: the full topology, the
// daemon's own selection and topology state, and the catalog's sessions (with pin; not the name, which every create rewrites), active-session rows, windows
// (with layout) and panes.
type rollbackState struct {
	Topology      TopologyResponse
	Session       *managedSession
	Active        map[string]string
	TopologyState int
	Sessions      int
	Panes         int
	Rows          [4][]string
}

func catalogRows(t *testing.T, home Home) (rows [4][]string) {
	t.Helper()
	database, err := sql.Open("sqlite", "file:"+filepath.Join(home.Path, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	for index, query := range []string{
		`SELECT id || '|' || project_id || '|' || status || '|' || pinned FROM sessions ORDER BY id`,
		`SELECT project_id || '|' || session_id FROM active_logical_sessions ORDER BY project_id`,
		`SELECT id || '|' || session_id || '|' || idx || '|' || layout_json FROM windows ORDER BY id`,
		`SELECT id || '|' || window_id || '|' || session_id || '|' || kind || '|' || host_ref FROM panes ORDER BY id`,
	} {
		result, err := database.Query(query)
		if err != nil {
			t.Fatal(err)
		}
		for result.Next() {
			var row string
			if err := result.Scan(&row); err != nil {
				t.Fatal(err)
			}
			rows[index] = append(rows[index], row)
		}
		if err := result.Err(); err != nil {
			t.Fatal(err)
		}
		result.Close()
	}
	return rows
}

func captureRollbackState(t *testing.T, operations *Operations, home Home, id uint64) rollbackState {
	t.Helper()
	topology := agentTopology(t, operations, id)
	topology.Revision = 0
	operations.mu.Lock()
	defer operations.mu.Unlock()
	active := map[string]string{}
	for project, logical := range operations.activeLogicalByProject {
		active[project] = logical
	}
	return rollbackState{
		Topology: topology, Session: operations.session, Active: active, TopologyState: len(operations.topologyState),
		Sessions: len(operations.sessions), Panes: len(operations.panes), Rows: catalogRows(t, home),
	}
}

func failAgentCreateAt(operations *Operations, step string) error {
	failed := errors.New("injected " + step)
	operations.agentCreateFault = func(at string) error {
		if at == step {
			return failed
		}
		return nil
	}
	return failed
}

// A failed persist step after the pane is placed rolls everything back, at every step, for a split and a new window:
// the topology, the daemon's selection and the catalog's active-session row and pin are what they were, so a retry
// creates exactly one pane and a restart sees the original active session and pin.
func TestAgentPaneCreateRollsBackOnAPartialFailure(t *testing.T) {
	type scenario struct {
		target   func(a CreateSessionResponse) CreateAgentPaneRequest
		noActive bool
	}
	split := func(a CreateSessionResponse) CreateAgentPaneRequest {
		return CreateAgentPaneRequest{PaneID: a.PaneID, Key: "agent", HostRef: "host-1"}
	}
	window := func(a CreateSessionResponse) CreateAgentPaneRequest {
		return CreateAgentPaneRequest{SessionID: a.SessionID, Key: "agent", HostRef: "host-1"}
	}
	// noActive: the project has no saved active session (a recovered catalog without a selection).
	for name, one := range map[string]scenario{
		"split": {split, false}, "window": {window, false}, "split/no-active": {split, true}, "window/no-active": {window, true},
	} {
		target := one.target
		home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
		if err != nil {
			t.Fatal(err)
		}
		operations := NewPersistentOperations(home)
		start := func(id uint64, key string) CreateSessionResponse {
			var response CreateSessionResponse
			decodeResponse(t, requestOperation(t, operations, id, methodSessionCreate, CreateSessionRequest{
				Command: "/bin/sh", Args: []string{"-c", "sleep 30"}, Key: key,
			}), &response)
			return response
		}
		targetA, targetB := start(1, "a"), start(2, "b")
		requestOperation(t, operations, 3, methodSessionPin, PinSessionRequest{SessionID: targetA.SessionID, Pinned: true})
		// A gets a second pane and a second window; selecting its first window and first pane, then B's window,
		// persists every layout row and leaves A's selection somewhere a new pane would move it from.
		requestOperation(t, operations, 20, methodPaneSplit, SplitPaneRequest{PaneID: targetA.PaneID, Command: "/bin/sh", Args: []string{"-c", "sleep 30"}, Key: "a2"})
		requestOperation(t, operations, 21, methodWindowNew, NewWindowRequest{SessionID: targetA.SessionID, Command: "/bin/sh", Args: []string{"-c", "sleep 30"}, Key: "a3"})
		logicalOf := func(sessionID string) TopologySession {
			for _, logical := range agentTopology(t, operations, 22).Sessions {
				if logical.SessionID == sessionID {
					return logical
				}
			}
			t.Fatalf("session %s not in the topology", sessionID)
			return TopologySession{}
		}
		// The second pane of the first window and the second window are neither a first-child fallback nor the
		// newest, so only a real restore brings them back.
		first := logicalOf(targetA.SessionID).Windows[0]
		requestOperation(t, operations, 23, methodPaneSelect, SelectPaneRequest{SessionID: targetA.SessionID, WindowID: first.WindowID, PaneID: first.Panes[1].PaneID})
		requestOperation(t, operations, 24, methodWindowSelect, SelectWindowRequest{SessionID: targetA.SessionID, WindowID: logicalOf(targetA.SessionID).WindowOrder[1]})
		requestOperation(t, operations, 25, methodWindowSelect, SelectWindowRequest{SessionID: targetB.SessionID, WindowID: logicalOf(targetB.SessionID).WindowOrder[0]})
		if one.noActive {
			store, err := persistence.Open(filepath.Join(home.Path, "state.db"), persistence.DefaultTailCap*4)
			if err != nil {
				t.Fatal(err)
			}
			if err := store.ClearActiveLogicalSession("standalone"); err != nil {
				t.Fatal(err)
			}
			store.Close()
			operations.mu.Lock()
			delete(operations.activeLogicalByProject, "standalone")
			operations.mu.Unlock()
		}
		before := captureRollbackState(t, operations, home, 7)
		if !one.noActive && before.Active["standalone"] != targetB.SessionID || !strings.HasSuffix(before.Rows[0][0], "|1") {
			t.Fatalf("%s: setup active = %v, sessions = %v", name, before.Active, before.Rows[0])
		}
		for _, step := range []string{"topology", "active", "saved", "interaction", "pin"} {
			failed := failAgentCreateAt(operations, step)
			if err := handleError(operations, 8, methodPaneCreateAgent, target(targetA), t); !errors.Is(err, failed) {
				t.Fatalf("%s/%s: error = %v, want the injected failure", name, step, err)
			}
			operations.agentCreateFault = nil
			if after := captureRollbackState(t, operations, home, 9); !reflect.DeepEqual(after, before) {
				t.Fatalf("%s/%s: state changed by the failed create\nbefore %#v\nafter  %#v", name, step, before, after)
			}
		}
		created := createAgent(t, operations, 10, target(targetA))
		agents := 0
		for _, pane := range topologyPanes(agentTopology(t, operations, 11)) {
			if pane.Kind == "agent" {
				agents++
			}
		}
		if agents != 1 || created.PaneID == "" {
			t.Fatalf("%s: agent panes after the retry = %d", name, agents)
		}
		operations.Close()
	}
}

// With no target and no session in the project, a failure leaves no session, window, pane, topology state or active
// row behind, in memory or in the catalog.
func TestAgentPaneCreateWithNoTargetRollsBackToAnEmptyProject(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	operations := NewPersistentOperations(home)
	defer operations.Close()
	before := captureRollbackState(t, operations, home, 1)
	for _, step := range []string{"topology", "active", "saved"} {
		failed := failAgentCreateAt(operations, step)
		if err := handleError(operations, 2, methodPaneCreateAgent, CreateAgentPaneRequest{Key: "agent", HostRef: "host-2"}, t); !errors.Is(err, failed) {
			t.Fatalf("%s: error = %v, want the injected failure", step, err)
		}
		operations.agentCreateFault = nil
		if after := captureRollbackState(t, operations, home, 3); !reflect.DeepEqual(after, before) {
			t.Fatalf("%s: state changed by the failed create\nbefore %#v\nafter  %#v", step, before, after)
		}
	}
	created := createAgent(t, operations, 4, CreateAgentPaneRequest{Key: "agent", HostRef: "host-2"})
	if created.PaneID == "" || len(topologyPanes(agentTopology(t, operations, 5))) != 1 {
		t.Fatalf("retry after the rolled-back failures = %#v", created)
	}
}

func shapeOfPanes(topology TopologyResponse) []string {
	var ids []string
	for id := range topologyPanes(topology) {
		ids = append(ids, id)
	}
	return ids
}

// Reconcile must be idempotent: a second agent pane for a host reference already placed in the project is refused.
func TestAgentPaneRejectsADuplicateHostReferenceInAProject(t *testing.T) {
	operations := NewOperations()
	request := func(project string, id uint64, input CreateAgentPaneRequest) error {
		_, err := operations.Handle(context.Background(), scopedOperationRequest(t, project, id, methodPaneCreateAgent, input))
		return err
	}
	if err := request("project-a", 1, CreateAgentPaneRequest{Key: "a", HostRef: "host-1"}); err != nil {
		t.Fatal(err)
	}
	if err := request("project-a", 2, CreateAgentPaneRequest{Key: "b", HostRef: "host-1"}); !errors.Is(err, ErrAgentHostExists) {
		t.Fatalf("duplicate host reference error = %v, want ErrAgentHostExists", err)
	}
	if err := request("project-a", 3, CreateAgentPaneRequest{Key: "c", HostRef: "host-2"}); err != nil {
		t.Fatalf("a different host reference: %v", err)
	}
	if err := request("project-b", 4, CreateAgentPaneRequest{Key: "d", HostRef: "host-1"}); err != nil {
		t.Fatalf("the same host reference in another project: %v", err)
	}
}

// The schema is raised before any row of an agent pane is written: a pane row the store rejects still leaves the
// catalog raised, and the raise precedes the session row.
func TestSchemaIsRaisedBeforeAnAgentPaneRowsAreWrittenByTheDaemon(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	operations := NewPersistentOperations(home)
	defer operations.Close()
	path := filepath.Join(home.Path, "state.db")
	if version := catalogUserVersion(t, path); version != persistence.SchemaVersion {
		t.Fatalf("fresh catalog = %d", version)
	}
	// An over-long reference passes no request validation here and fails the pane row, the last of the writes.
	bad := &managedSession{
		id: "session-9", paneID: "pane-9", projectID: "standalone", logicalSessionID: "session-9", windowID: "window-9",
		kind: persistence.KindAgent, hostRef: strings.Repeat("x", persistence.MaxHostRef+1), cols: 80, rows: 24,
	}
	operations.mu.Lock()
	err = operations.persistTopologyLocked(bad)
	operations.mu.Unlock()
	if err == nil {
		t.Fatal("an invalid agent pane row was accepted")
	}
	if version := catalogUserVersion(t, path); version != persistence.AgentSchemaVersion {
		t.Fatalf("schema after the rejected row = %d, want %d (raised before the rows)", version, persistence.AgentSchemaVersion)
	}
}

// A rollback whose catalog cleanup fails reports it with the original error, so the caller knows a retry could find
// a leftover row.
func TestAgentPaneCreateSurfacesAFailedRollbackCleanup(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	operations := NewPersistentOperations(home)
	defer operations.Close()
	failed := errors.New("injected pin")
	database := filepath.Join(home.Path, "state.db")
	operations.agentCreateFault = func(at string) error {
		if at != "pin" {
			return nil
		}
		// Make the catalog unopenable for the cleanup that follows.
		if err := os.Rename(database, database+".moved"); err != nil {
			t.Error(err)
		}
		if err := os.Mkdir(database, 0o700); err != nil {
			t.Error(err)
		}
		return failed
	}
	var root CreateSessionResponse
	decodeResponse(t, requestOperation(t, operations, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "sleep 30"}, Key: "term",
	}), &root)
	err = handleError(operations, 2, methodPaneCreateAgent, CreateAgentPaneRequest{PaneID: root.PaneID, Key: "agent", HostRef: "host-1"}, t)
	if !errors.Is(err, failed) || !strings.Contains(err.Error(), "rollback") {
		t.Fatalf("error = %v, want the injected failure and the cleanup failure", err)
	}
}

// Recovery keeps the oldest agent pane of a (project, host reference) and drops later ones; terminal panes and other
// projects are untouched.
func TestDedupeAgentPanesKeepsTheOldestPerProjectAndHost(t *testing.T) {
	panes := []persistence.CatalogPane{
		{PaneID: "pane-10", ProjectID: "p", HostRef: "h", Kind: persistence.KindAgent},
		{PaneID: "pane-9", ProjectID: "p", HostRef: "h", Kind: persistence.KindAgent},
		{PaneID: "pane-11", ProjectID: "q", HostRef: "h", Kind: persistence.KindAgent},
		{PaneID: "pane-12", ProjectID: "p", HostRef: "other", Kind: persistence.KindAgent},
		{PaneID: "pane-13", ProjectID: "p", Kind: persistence.KindTerminal},
		{PaneID: "pane-14", ProjectID: "p", Kind: persistence.KindTerminal},
	}
	kept, dropped := dedupeAgentPanes(panes)
	if len(dropped) != 1 || dropped[0].PaneID != "pane-10" || len(kept) != 5 {
		t.Fatalf("kept %v, dropped %v", kept, dropped)
	}
}
