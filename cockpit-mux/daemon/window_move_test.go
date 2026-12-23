//go:build libghostty

package daemon

// window.move (step 4, package P4.6; spike B). Run:
//   go test -tags libghostty ./daemon -run 'TestWindowMove' -v

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/local-repo-explorer/cockpit-mux/persistence"
	"github.com/local-repo-explorer/cockpit-mux/protocol"
	"golang.org/x/sys/unix"
)

const echoLoop = "while IFS= read -r line; do printf 'echo:%s\\n' \"$line\"; done"

func scoped(t *testing.T, operations *Operations, project string, id uint64, method string, value any) ([]byte, error) {
	t.Helper()
	return operations.Handle(context.Background(), scopedOperationRequest(t, project, id, method, value))
}

func mustScoped(t *testing.T, operations *Operations, project string, id uint64, method string, value any) []byte {
	t.Helper()
	data, err := scoped(t, operations, project, id, method, value)
	if err != nil {
		t.Fatalf("%s %s: %v", project, method, err)
	}
	return data
}

func scopedTopology(t *testing.T, operations *Operations, project string) TopologyResponse {
	t.Helper()
	var topology TopologyResponse
	decodeResponse(t, mustScoped(t, operations, project, 900, methodSessionTopology, struct{}{}), &topology)
	return topology
}

// windowsOf returns logical session -> window order for one project's topology.
func windowsOf(topology TopologyResponse) map[string][]string {
	out := map[string][]string{}
	for _, session := range topology.Sessions {
		out[session.SessionID] = append([]string(nil), session.WindowOrder...)
	}
	return out
}

func hasWindow(topology TopologyResponse, windowID string) bool {
	for _, session := range topology.Sessions {
		if slices.Contains(session.WindowOrder, windowID) {
			return true
		}
	}
	return false
}

type moveFixture struct {
	operations *Operations
	home       Home
	legacy     CreateSessionResponse // project-z: the host's first session (session-1)
	rootA      CreateSessionResponse // project-a root pane (its runtime id == its logical id)
	tabA       CreateSessionResponse // project-a second tab: the window that moves
	rootB      CreateSessionResponse // project-b root pane
	windowA    string
}

func newMoveFixture(t *testing.T, persistent bool) *moveFixture {
	t.Helper()
	f := &moveFixture{}
	if persistent {
		home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
		if err != nil {
			t.Fatal(err)
		}
		f.home = home
		f.operations = NewPersistentOperations(home)
	} else {
		f.operations = NewOperations()
	}
	decodeResponse(t, mustScoped(t, f.operations, "project-z", 1, methodSessionCreate, CreateSessionRequest{Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "z-root"}), &f.legacy)
	decodeResponse(t, mustScoped(t, f.operations, "project-a", 2, methodSessionCreate, CreateSessionRequest{Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "a-root"}), &f.rootA)
	decodeResponse(t, mustScoped(t, f.operations, "project-a", 3, methodWindowNew, NewWindowRequest{SessionID: f.rootA.SessionID, Command: "/bin/sh", Args: []string{"-c", echoLoop}, Key: "a-tab"}), &f.tabA)
	decodeResponse(t, mustScoped(t, f.operations, "project-b", 4, methodSessionCreate, CreateSessionRequest{Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "b-root"}), &f.rootB)
	f.operations.mu.Lock()
	f.windowA = f.operations.panes[f.tabA.PaneID].windowID
	f.operations.mu.Unlock()
	t.Cleanup(func() { _ = f.operations.Close() })
	return f
}

func (f *moveFixture) move(t *testing.T, project, windowID, target string) (MoveWindowResponse, error) {
	t.Helper()
	data, err := scoped(t, f.operations, project, 50, methodWindowMove, MoveWindowRequest{WindowID: windowID, TargetProjectID: target})
	if err != nil {
		return MoveWindowResponse{}, err
	}
	var response MoveWindowResponse
	decodeResponse(t, data, &response)
	return response, nil
}

// Points 1-4: stable identity, PTY liveness with continuous output sequences, and the project boundary.
func TestWindowMoveKeepsIdentityLivenessAndBoundary(t *testing.T) {
	f := newMoveFixture(t, true)
	ops := f.operations

	var attach AttachSessionResponse
	decodeResponse(t, mustScoped(t, ops, "project-a", 10, methodSessionAttach, AttachSessionRequest{SessionID: f.tabA.SessionID, ClientID: "client-a", ClientKind: "cockpit", Cols: 80, Rows: 24}), &attach)
	mustScoped(t, ops, "project-a", 11, methodPaneWrite, WritePaneRequest{PaneID: f.tabA.PaneID, ClientID: "client-a", Data: []byte("before\n")})
	before := awaitScopedOutput(t, ops, "project-a", f.tabA.PaneID, attach.ResumeSequence, "echo:before")
	lastSeq := before[len(before)-1].Sequence
	ops.mu.Lock()
	pid := ops.panes[f.tabA.PaneID].pane.cmd.Process.Pid
	ops.mu.Unlock()

	moved, err := f.move(t, "project-a", f.windowA, "project-b")
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("move response: window=%s logical=%s created=%v source.rev=%d target.rev=%d", moved.WindowID, moved.LogicalSessionID, moved.CreatedSession, moved.Source.Revision, moved.Target.Revision)
	// 1. identity: window id, pane id, runtime session id and key unchanged; logical session is the target's active one.
	if moved.WindowID != f.windowA || moved.LogicalSessionID != f.rootB.SessionID || moved.CreatedSession {
		t.Fatalf("move landed in %#v, want window %s in %s", moved, f.windowA, f.rootB.SessionID)
	}
	pane := topologyPanes(moved.Target)[f.tabA.PaneID]
	if pane.SessionID != f.tabA.SessionID || pane.Key != "a-tab" || pane.Exited {
		t.Fatalf("moved pane in target topology = %#v", pane)
	}
	if hasWindow(moved.Source, f.windowA) || !hasWindow(moved.Target, f.windowA) {
		t.Fatalf("source %v target %v", windowsOf(moved.Source), windowsOf(moved.Target))
	}
	if moved.Target.Revision != moved.Source.Revision+1 || moved.Target.Epoch != moved.Source.Epoch {
		t.Fatalf("revisions source=%d target=%d, want consecutive in one epoch", moved.Source.Revision, moved.Target.Revision)
	}
	if got := windowsOf(moved.Target)[f.rootB.SessionID]; len(got) != 2 || got[1] != f.windowA {
		t.Fatalf("target window order = %v, want the moved window appended", got)
	}
	for _, session := range moved.Target.Sessions {
		if session.SessionID == f.rootB.SessionID && session.ActiveWindowID != f.windowA {
			t.Fatalf("target active window = %s, want the moved window", session.ActiveWindowID)
		}
	}
	if moved.Target.ActiveSessionID != f.rootB.SessionID {
		t.Fatalf("target active session = %s", moved.Target.ActiveSessionID)
	}

	// 3. liveness: same process, same attachment; output continues at lastSeq+1 under the target project.
	ops.mu.Lock()
	livePid := ops.panes[f.tabA.PaneID].pane.cmd.Process.Pid
	owner := ops.panes[f.tabA.PaneID].clientID
	ops.mu.Unlock()
	if livePid != pid || unix.Kill(pid, 0) != nil {
		t.Fatalf("pty process changed or died: %d -> %d", pid, livePid)
	}
	// The source client's attachment ends with the move (re-stamped: no owner until the target attaches).
	if owner != "" {
		t.Fatalf("attachment owner after move = %q, want none", owner)
	}
	// 4. boundary: the source namespace is refused, the target namespace works.
	if _, err := scoped(t, ops, "project-a", 12, methodPaneWrite, WritePaneRequest{PaneID: f.tabA.PaneID, Data: []byte("x\n")}); !errors.Is(err, ErrProjectScope) {
		t.Fatalf("source write after move = %v, want ErrProjectScope", err)
	}
	if _, err := scoped(t, ops, "project-a", 13, methodPaneOutput, ReadPaneOutputRequest{PaneID: f.tabA.PaneID, FromSequence: lastSeq + 1}); !errors.Is(err, ErrProjectScope) {
		t.Fatalf("source output after move = %v, want ErrProjectScope", err)
	}
	if _, err := scoped(t, ops, "project-a", 14, methodSessionAttach, AttachSessionRequest{SessionID: f.tabA.SessionID, Cols: 80, Rows: 24}); !errors.Is(err, ErrProjectScope) {
		t.Fatalf("source attach after move = %v, want ErrProjectScope", err)
	}
	mustScoped(t, ops, "project-b", 15, methodPaneWrite, WritePaneRequest{PaneID: f.tabA.PaneID, ClientID: "client-b", Data: []byte("after\n")})
	after := awaitScopedOutput(t, ops, "project-b", f.tabA.PaneID, lastSeq+1, "echo:after")
	if after[0].Sequence != lastSeq+1 {
		t.Fatalf("first output after the move has sequence %d, want %d (gap or replay)", after[0].Sequence, lastSeq+1)
	}
	for i := 1; i < len(after); i++ {
		if after[i].Sequence != after[i-1].Sequence+1 {
			t.Fatalf("sequence gap %d -> %d", after[i-1].Sequence, after[i].Sequence)
		}
	}
	// A fresh attach under the target (as the target's manager would) seeds with the pre-move content.
	var reattach AttachSessionResponse
	decodeResponse(t, mustScoped(t, ops, "project-b", 16, methodSessionAttach, AttachSessionRequest{SessionID: f.tabA.SessionID, ClientID: "client-b", ClientKind: "cockpit", Cols: 80, Rows: 24}), &reattach)
	if reattach.Stole || !bytes.Contains(reattach.Seed, []byte("echo:before")) || !bytes.Contains(reattach.Seed, []byte("echo:after")) {
		t.Fatalf("target attach stole=%v seed=%q", reattach.Stole, reattach.Seed)
	}

	// session.list follows the project boundary.
	var listA, listB ListSessionsResponse
	decodeResponse(t, mustScoped(t, ops, "project-a", 17, methodSessionList, struct{}{}), &listA)
	decodeResponse(t, mustScoped(t, ops, "project-b", 18, methodSessionList, struct{}{}), &listB)
	for _, item := range listA.Sessions {
		if item.PaneID == f.tabA.PaneID {
			t.Fatalf("source list still has the moved pane: %#v", item)
		}
	}
	found := false
	for _, item := range listB.Sessions {
		if item.PaneID == f.tabA.PaneID {
			found = item.ProjectID == "project-b" && item.LogicalSessionID == f.rootB.SessionID && item.WindowID == f.windowA
		}
	}
	if !found {
		t.Fatalf("target list = %#v", listB.Sessions)
	}
	// window.new addressed by the moved pane's runtime id now creates in the TARGET's logical session.
	var created CreateSessionResponse
	decodeResponse(t, mustScoped(t, ops, "project-b", 19, methodWindowNew, NewWindowRequest{SessionID: f.tabA.SessionID, Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "b-tab-2"}), &created)
	if !hasWindow(scopedTopology(t, ops, "project-b"), ops.panes[created.PaneID].windowID) {
		t.Fatal("window.new next to the moved tab did not land in the target")
	}
}

func awaitScopedOutput(t *testing.T, operations *Operations, project, paneID string, from uint64, needle string) []Output {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		var output ReadPaneOutputResponse
		decodeResponse(t, mustScoped(t, operations, project, 800, methodPaneOutput, ReadPaneOutputRequest{PaneID: paneID, FromSequence: from}), &output)
		var combined []byte
		for _, chunk := range output.Outputs {
			combined = append(combined, chunk.Data...)
		}
		if bytes.Contains(combined, []byte(needle)) {
			return output.Outputs
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %q", needle)
	return nil
}

// Refusals: legacy primary (point 6), root pane with siblings, wrong namespace, same project, unknown window.
func TestWindowMoveRefusals(t *testing.T) {
	f := newMoveFixture(t, true)
	legacyWindow := f.operations.panes[f.legacy.PaneID].windowID
	if _, err := f.move(t, "project-z", legacyWindow, "project-b"); !errors.Is(err, ErrMoveLegacyPrimary) {
		t.Fatalf("legacy primary move = %v", err)
	}
	rootWindow := f.operations.panes[f.rootA.PaneID].windowID
	if _, err := f.move(t, "project-a", rootWindow, "project-b"); !errors.Is(err, ErrMoveRootPane) {
		t.Fatalf("root pane with a sibling window = %v", err)
	}
	if _, err := f.move(t, "project-b", f.windowA, "project-c"); !errors.Is(err, ErrProjectScope) {
		t.Fatalf("move from a namespace that does not own the window = %v", err)
	}
	if _, err := f.move(t, "project-a", f.windowA, "project-a"); !errors.Is(err, ErrMoveTarget) {
		t.Fatalf("same-project move = %v", err)
	}
	for _, target := range []string{"", "standalone", "bad\x00id", strings.Repeat("p", maxMoveProjectID+1)} {
		if _, err := f.move(t, "project-a", f.windowA, target); !errors.Is(err, ErrMoveTarget) {
			t.Fatalf("move to %q = %v, want ErrMoveTarget", target, err)
		}
	}
	if _, err := f.move(t, "project-a", "window-999", "project-b"); !errors.Is(err, ErrSessionNotFound) {
		t.Fatalf("unknown window = %v", err)
	}
	// During a prepared handoff the move is refused like every other mutation.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	prepared, err := f.operations.PrepareHandoff(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.move(t, "project-a", f.windowA, "project-b"); !errors.Is(err, ErrHandoffInProgress) {
		t.Fatalf("move during handoff = %v", err)
	}
	prepared.Release()
	// Once the root's siblings have moved away, the root window may follow, and the source session is reaped.
	if _, err := f.move(t, "project-a", f.windowA, "project-b"); err != nil {
		t.Fatal(err)
	}
	moved, err := f.move(t, "project-a", rootWindow, "project-c")
	if err != nil {
		t.Fatal(err)
	}
	// The root window was the whole session: the session itself changes project and keeps its id (no id allocated).
	if !moved.CreatedSession || len(moved.Source.Sessions) != 0 || moved.Target.ActiveSessionID != moved.LogicalSessionID || moved.LogicalSessionID != f.rootA.SessionID {
		t.Fatalf("root move into an empty project: %#v", moved)
	}
	db := openCatalog(t, f.home)
	defer db.Close()
	var sessionProject string
	if err := db.QueryRow(`SELECT project_id FROM sessions WHERE id=?`, f.rootA.SessionID).Scan(&sessionProject); err != nil || sessionProject != "project-c" {
		t.Fatalf("re-projected source session row project %q err %v", sessionProject, err)
	}
	var active int
	if err := db.QueryRow(`SELECT COUNT(*) FROM active_logical_sessions WHERE project_id='project-a'`).Scan(&active); err != nil || active != 0 {
		t.Fatalf("source active-session row count %d err %v", active, err)
	}
	var activeC string
	if err := db.QueryRow(`SELECT session_id FROM active_logical_sessions WHERE project_id='project-c'`).Scan(&activeC); err != nil || activeC != moved.LogicalSessionID {
		t.Fatalf("target active-session row %q err %v", activeC, err)
	}
}

func openCatalog(t *testing.T, home Home) *sql.DB {
	t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(home.Path, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	return db
}

type moveCatalogRow struct{ window, session, project string }

func moveCatalogRows(t *testing.T, home Home) []moveCatalogRow {
	t.Helper()
	db := openCatalog(t, home)
	defer db.Close()
	rows, err := db.Query(`SELECT panes.window_id, panes.session_id, sessions.project_id FROM panes JOIN windows ON windows.id=panes.window_id AND windows.session_id=panes.session_id JOIN sessions ON sessions.id=panes.session_id ORDER BY panes.id`)
	if err != nil {
		t.Fatal(err)
	}
	defer rows.Close()
	var out []moveCatalogRow
	for rows.Next() {
		var row moveCatalogRow
		if err := rows.Scan(&row.window, &row.session, &row.project); err != nil {
			t.Fatal(err)
		}
		out = append(out, row)
	}
	return out
}

// Point 2 and the crash half of point 5: a death between any two statements leaves the catalog and memory exactly
// as before (one transaction), and the cascade makes the statement order load-bearing.
func TestWindowMoveIsOneTransactionAndOrderMatters(t *testing.T) {
	f := newMoveFixture(t, true)
	before := moveCatalogRows(t, f.home)
	topoBefore := windowsOf(scopedTopology(t, f.operations, "project-a"))
	for _, step := range []string{"target", "window", "panes", "source"} {
		moveFault = func(at string) error {
			if at == step {
				return errors.New("daemon died at " + at)
			}
			return nil
		}
		if _, err := f.move(t, "project-a", f.windowA, "project-c"); err == nil || !strings.Contains(err.Error(), "daemon died") {
			t.Fatalf("fault at %s: %v", step, err)
		}
		if got := moveCatalogRows(t, f.home); !slices.Equal(got, before) {
			t.Fatalf("catalog after a fault at %s = %v, want %v", step, got, before)
		}
		if got := windowsOf(scopedTopology(t, f.operations, "project-a")); len(got) != len(topoBefore) || !slices.Equal(got[f.rootA.SessionID], topoBefore[f.rootA.SessionID]) {
			t.Fatalf("memory after a fault at %s = %v", step, got)
		}
		if len(scopedTopology(t, f.operations, "project-c").Sessions) != 0 {
			t.Fatalf("a failed move left a target session (fault at %s)", step)
		}
	}
	moveFault = nil
	if _, err := f.move(t, "project-a", f.windowA, "project-c"); err != nil {
		t.Fatal(err)
	}

	// Negative control: the naive order (drop the emptied source session, then re-parent) loses the window.
	home, err := OpenHome(filepath.Join(t.TempDir(), "naive"))
	if err != nil {
		t.Fatal(err)
	}
	naive := NewPersistentOperations(home)
	defer naive.Close()
	mustScoped(t, naive, "project-z", 1, methodSessionCreate, CreateSessionRequest{Command: "/bin/sh", Args: []string{"-c", "sleep 60"}})
	var lone CreateSessionResponse
	decodeResponse(t, mustScoped(t, naive, "project-a", 2, methodSessionCreate, CreateSessionRequest{Command: "/bin/sh", Args: []string{"-c", "printf naive; sleep 60"}}), &lone)
	readSessionUntil(t, naive, lone.SessionID, []byte("naive"))
	flushRecorders(t, naive)
	db := openCatalog(t, home)
	defer db.Close()
	if _, err := db.Exec(`PRAGMA foreign_keys=ON; DELETE FROM sessions WHERE id=?`, lone.SessionID); err != nil {
		t.Fatal(err)
	}
	var panes, keyframes int
	_ = db.QueryRow(`SELECT COUNT(*) FROM panes WHERE id=?`, lone.PaneID).Scan(&panes)
	_ = db.QueryRow(`SELECT COUNT(*) FROM session_keyframes WHERE pane_id=?`, lone.PaneID).Scan(&keyframes)
	t.Logf("naive order: panes=%d keyframes=%d left for the window after deleting its session first", panes, keyframes)
	if panes != 0 || keyframes != 0 {
		t.Fatal("expected the cascade to delete the window's panes and content")
	}
}

// Point 5: after a daemon death (SIGKILL style) the moved window recovers under the target with its content, its
// layout and its pane; the source no longer lists it. A death right after the commit (before the best-effort
// interaction write) is the same state on disk.
func TestWindowMoveRecoversUnderTargetAfterDaemonDeath(t *testing.T) {
	f := newMoveFixture(t, true)
	mustScoped(t, f.operations, "project-a", 20, methodPaneWrite, WritePaneRequest{PaneID: f.tabA.PaneID, Data: []byte("persisted\n")})
	readSessionUntil(t, f.operations, f.tabA.SessionID, []byte("echo:persisted"))
	// Split the moving window so its layout travels too.
	var split CreateSessionResponse
	decodeResponse(t, mustScoped(t, f.operations, "project-a", 21, methodPaneSplit, SplitPaneRequest{PaneID: f.tabA.PaneID, Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "a-split", Direction: "vertical", Ratio: 0.3}), &split)
	moved, err := f.move(t, "project-a", f.windowA, "project-b")
	if err != nil {
		t.Fatal(err)
	}
	var layoutBefore *TopologyLayoutNode
	for _, s := range moved.Target.Sessions {
		for _, w := range s.Windows {
			if w.WindowID == f.windowA {
				layoutBefore = w.Layout
			}
		}
	}
	flushRecorders(t, f.operations)
	killDaemonStyle(f.operations)

	recovered := NewPersistentOperations(f.home)
	defer recovered.Close()
	a, b := scopedTopology(t, recovered, "project-a"), scopedTopology(t, recovered, "project-b")
	t.Logf("recovered: project-a %v project-b %v", windowsOf(a), windowsOf(b))
	if hasWindow(a, f.windowA) || !slices.Contains(windowsOf(b)[f.rootB.SessionID], f.windowA) {
		t.Fatalf("recovered topology a=%v b=%v", windowsOf(a), windowsOf(b))
	}
	panes := topologyPanes(b)
	if _, ok := panes[f.tabA.PaneID]; !ok {
		t.Fatalf("moved pane not recovered under the target: %#v", panes)
	}
	if _, ok := panes[split.PaneID]; !ok {
		t.Fatalf("split pane not recovered under the target")
	}
	for _, s := range b.Sessions {
		for _, w := range s.Windows {
			if w.WindowID == f.windowA && !layoutEqual(w.Layout, layoutBefore) {
				t.Fatalf("layout after recovery %#v, before %#v", w.Layout, layoutBefore)
			}
		}
	}
	// The recovered (read-only) pane's content is there, addressed under the target only. Runtime ids are new
	// ("recovered-pane-N"): only window id, pane id and logical session id survive a daemon death.
	runtime := panes[f.tabA.PaneID].SessionID
	t.Logf("recovered runtime session id %s for pane %s (was %s)", runtime, f.tabA.PaneID, f.tabA.SessionID)
	var seed AttachSessionResponse
	decodeResponse(t, mustScoped(t, recovered, "project-b", 22, methodSessionAttach, AttachSessionRequest{SessionID: runtime, Cols: 80, Rows: 24}), &seed)
	if !bytes.Contains(seed.Seed, []byte("echo:persisted")) {
		t.Fatalf("recovered seed = %q", seed.Seed)
	}
	if _, err := scoped(t, recovered, "project-a", 23, methodSessionAttach, AttachSessionRequest{SessionID: runtime, Cols: 80, Rows: 24}); !errors.Is(err, ErrProjectScope) {
		t.Fatalf("source attach of the recovered moved pane = %v", err)
	}
	if b.ActiveSessionID != f.rootB.SessionID {
		t.Fatalf("recovered target active session %s", b.ActiveSessionID)
	}
}

func layoutEqual(a, b *TopologyLayoutNode) bool {
	if a == nil || b == nil {
		return a == b
	}
	return a.PaneID == b.PaneID && a.Direction == b.Direction && a.Ratio == b.Ratio && layoutEqual(a.First, b.First) && layoutEqual(a.Second, b.Second)
}

// Point 5 (handoff): a live handoff prepared after the move carries the target project; the adopter serves the
// moved pane under the target and keeps the process.
func TestWindowMoveCarriedByLiveHandoff(t *testing.T) {
	f := newMoveFixture(t, true)
	if _, err := f.move(t, "project-a", f.windowA, "project-b"); err != nil {
		t.Fatal(err)
	}
	beforeB := windowsOf(scopedTopology(t, f.operations, "project-b"))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	prepared, err := f.operations.PrepareHandoff(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Release()
	for _, pane := range prepared.Manifest.Panes {
		if pane.PaneID == f.tabA.PaneID && (pane.ProjectID != "project-b" || pane.LogicalSessionID != f.rootB.SessionID || pane.WindowID != f.windowA) {
			t.Fatalf("manifest pane = %#v", pane)
		}
	}
	if prepared.Manifest.ActiveLogicalByProject["project-b"] != f.rootB.SessionID {
		t.Fatalf("manifest active = %#v", prepared.Manifest.ActiveLogicalByProject)
	}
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
	adopted := NewHandoffOperations(f.home, true)
	defer adopted.Close()
	if err := adopted.AdoptHandoff(manifest, descriptors); err != nil {
		t.Fatal(err)
	}
	if err := adopted.ActivateHandoffPersistence(); err != nil {
		t.Fatal(err)
	}
	afterB := windowsOf(scopedTopology(t, adopted, "project-b"))
	if !slices.Equal(afterB[f.rootB.SessionID], beforeB[f.rootB.SessionID]) || hasWindow(scopedTopology(t, adopted, "project-a"), f.windowA) {
		t.Fatalf("adopted topology b=%v (was %v)", afterB, beforeB)
	}
	mustScoped(t, adopted, "project-b", 30, methodPaneWrite, WritePaneRequest{PaneID: f.tabA.PaneID, Data: []byte("adopted\n")})
	if out := readSessionUntil(t, adopted, f.tabA.SessionID, []byte("echo:adopted")); !bytes.Contains(out, []byte("echo:adopted")) {
		t.Fatal("adopted moved pane does not run")
	}
	// The adopter's catalog activation re-upserts each logical session with its panes' project: still the target.
	for _, row := range moveCatalogRows(t, f.home) {
		if row.window == f.windowA && (row.project != "project-b" || row.session != f.rootB.SessionID) {
			t.Fatalf("catalog after handoff activation: %#v", row)
		}
	}
}

// Point 6: the legacy record is untouched by a refused move, and an allowed move of another window never reaps it.
func TestWindowMoveLeavesLegacyRecordAlone(t *testing.T) {
	f := newMoveFixture(t, true)
	flushRecorders(t, f.operations)
	record := legacyRecord(t, f.home)
	if record == nil {
		t.Fatal("precondition: session-1 mirrors into the legacy record")
	}
	legacyWindow := f.operations.panes[f.legacy.PaneID].windowID
	if _, err := f.move(t, "project-z", legacyWindow, "project-a"); !errors.Is(err, ErrMoveLegacyPrimary) {
		t.Fatal(err)
	}
	if _, err := f.move(t, "project-a", f.windowA, "project-z"); err != nil {
		t.Fatal(err)
	}
	// Moving INTO logical session-1 is allowed: the pane is then a session-1 pane like any window.new there, and
	// its destroy reaps the legacy record as every session-1 destroy does.
	z := scopedTopology(t, f.operations, "project-z")
	if !slices.Contains(windowsOf(z)["session-1"], f.windowA) {
		t.Fatalf("moved into project-z: %v", windowsOf(z))
	}
	flushRecorders(t, f.operations)
	if legacyRecord(t, f.home) == nil {
		t.Fatal("a move reaped the legacy record")
	}
}

// Point 7: an agent pane keeps its key and host reference; the per-project host-reference uniqueness is enforced.
func TestWindowMoveAgentPane(t *testing.T) {
	f := newMoveFixture(t, true)
	var agent CreateAgentPaneResponse
	decodeResponse(t, mustScoped(t, f.operations, "project-a", 40, methodPaneCreateAgent, CreateAgentPaneRequest{SessionID: f.rootA.SessionID, Key: "agent:one", HostRef: "prof/one"}), &agent)
	mustScoped(t, f.operations, "project-b", 41, methodPaneCreateAgent, CreateAgentPaneRequest{SessionID: f.rootB.SessionID, Key: "agent:dup", HostRef: "prof/dup"})
	var dup CreateAgentPaneResponse
	decodeResponse(t, mustScoped(t, f.operations, "project-a", 42, methodPaneCreateAgent, CreateAgentPaneRequest{SessionID: f.rootA.SessionID, Key: "agent:dup", HostRef: "prof/dup"}), &dup)
	if _, err := f.move(t, "project-a", dup.WindowID, "project-b"); !errors.Is(err, ErrAgentHostExists) {
		t.Fatalf("host-reference collision = %v", err)
	}
	moved, err := f.move(t, "project-a", agent.WindowID, "project-b")
	if err != nil {
		t.Fatal(err)
	}
	pane := topologyPanes(moved.Target)[agent.PaneID]
	if pane.Kind != "agent" || pane.Key != "agent:one" || pane.HostRef != "prof/one" || pane.SessionID != agent.SessionID {
		t.Fatalf("moved agent pane = %#v", pane)
	}
	killDaemonStyle(f.operations)
	recovered := NewPersistentOperations(f.home)
	defer recovered.Close()
	if p, ok := topologyPanes(scopedTopology(t, recovered, "project-b"))[agent.PaneID]; !ok || p.HostRef != "prof/one" || p.Kind != "agent" {
		t.Fatalf("recovered agent pane under target = %#v", p)
	}
	if _, ok := topologyPanes(scopedTopology(t, recovered, "project-a"))[agent.PaneID]; ok {
		t.Fatal("recovered agent pane still under the source")
	}
}

// Point 8 (old daemon): a daemon without window.move answers the unknown-operation error the app already maps for
// pane.createAgent (`/unknown mux operation/`), and nothing changes.
func TestWindowMoveUnknownOnOlderDaemonShape(t *testing.T) {
	f := newMoveFixture(t, false)
	before := windowsOf(scopedTopology(t, f.operations, "project-a"))
	_, err := scoped(t, f.operations, "project-a", 60, "window.move.v0-absent", MoveWindowRequest{WindowID: f.windowA, TargetProjectID: "project-b"})
	if !errors.Is(err, ErrUnknownOperation) || !strings.Contains(err.Error(), "unknown mux operation") {
		t.Fatalf("unknown method error = %v", err)
	}
	if after := windowsOf(scopedTopology(t, f.operations, "project-a")); len(after) != len(before) {
		t.Fatal("an unknown operation changed state")
	}
}

// Point 8 (catalog skew): after a move the catalog is still schema 6 when it holds no agent pane, so a daemon of
// the previous build opens it (spike B ran that build's reader against such a home).
func TestWindowMoveCatalogNeedsNoSchemaChange(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	operations := NewPersistentOperations(home)
	mustScoped(t, operations, "project-z", 1, methodSessionCreate, CreateSessionRequest{Command: "/bin/sh", Args: []string{"-c", "sleep 60"}})
	var root, tab CreateSessionResponse
	decodeResponse(t, mustScoped(t, operations, "project-a", 2, methodSessionCreate, CreateSessionRequest{Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "a-root"}), &root)
	decodeResponse(t, mustScoped(t, operations, "project-a", 3, methodWindowNew, NewWindowRequest{SessionID: root.SessionID, Command: "/bin/sh", Args: []string{"-c", "printf skew-content; sleep 60"}, Key: "a-tab"}), &tab)
	readSessionUntil(t, operations, tab.SessionID, []byte("skew-content"))
	window := operations.panes[tab.PaneID].windowID
	if _, err := scoped(t, operations, "project-a", 4, methodWindowMove, MoveWindowRequest{WindowID: window, TargetProjectID: "project-b"}); err != nil {
		t.Fatal(err)
	}
	flushRecorders(t, operations)
	killDaemonStyle(operations)
	if version := catalogUserVersion(t, filepath.Join(home.Path, "state.db")); version != persistence.SchemaVersion {
		t.Fatalf("schema after a move = %d, want %d", version, persistence.SchemaVersion)
	}
	t.Logf("skew home %s: moved window %s pane %s to project-b (new logical session)", home.Path, window, tab.PaneID)
}

// Point 9: one bridge per host. One socket carries both projects' requests (each stamped with its project, as
// HostMuxView does). The move reply carries both projects' topology at consecutive revisions; later polls on the
// same channel agree, and the window is in exactly one strip at every revision observed.
func TestWindowMoveOverOneSharedBridge(t *testing.T) {
	f := newMoveFixture(t, true)
	home, stop := startTestServer(t, f.operations.Handle)
	defer stop()
	bridge := dialFixtureClient(t, home)
	defer bridge.Close()
	next := uint64(100)
	send := func(project, method string, value any) protocol.Response {
		next++
		request := scopedOperationRequest(t, project, next, method, value)
		if err := protocol.Write(bridge, request); err != nil {
			t.Fatal(err)
		}
		var response protocol.Response
		readOperationResponse(t, bridge, &response)
		if response.ID != next {
			t.Fatalf("response id %d for request %d", response.ID, next)
		}
		return response
	}
	// The source's manager is attached on the bridge with its client id.
	if r := send("project-a", methodSessionAttach, AttachSessionRequest{SessionID: f.tabA.SessionID, ClientID: "mgr-a", ClientKind: "cockpit", Cols: 80, Rows: 24}); r.Error != "" {
		t.Fatal(r.Error)
	}
	var seen []string
	observe := func(label string, a, b TopologyResponse) {
		inA, inB := hasWindow(a, f.windowA), hasWindow(b, f.windowA)
		seen = append(seen, label)
		if inA == inB {
			t.Fatalf("%s: window in source=%v target=%v (revisions a=%d b=%d)", label, inA, inB, a.Revision, b.Revision)
		}
	}
	var a0, b0 TopologyResponse
	decodeResponse(t, send("project-a", methodSessionTopology, struct{}{}).Data, &a0)
	decodeResponse(t, send("project-b", methodSessionTopology, struct{}{}).Data, &b0)
	observe("before", a0, b0)
	r := send("project-a", methodWindowMove, MoveWindowRequest{WindowID: f.windowA, TargetProjectID: "project-b"})
	if r.Error != "" {
		t.Fatal(r.Error)
	}
	var moved MoveWindowResponse
	decodeResponse(t, r.Data, &moved)
	observe("move reply", moved.Source, moved.Target)
	var a1, b1 TopologyResponse
	decodeResponse(t, send("project-b", methodSessionTopology, struct{}{}).Data, &b1)
	decodeResponse(t, send("project-a", methodSessionTopology, struct{}{}).Data, &a1)
	observe("polls after", a1, b1)
	t.Logf("revisions: before a=%d b=%d; move reply source=%d target=%d; polls b=%d a=%d", a0.Revision, b0.Revision, moved.Source.Revision, moved.Target.Revision, b1.Revision, a1.Revision)
	// A renderer that applied ONLY the stale source snapshot a0 and the fresh target b1 would show it twice: the
	// app must apply the move reply to both projects' stores (or re-read both) before rendering.
	if hasWindow(a0, f.windowA) && hasWindow(b1, f.windowA) {
		t.Logf("hazard confirmed: a stale source snapshot (rev %d) plus a fresh target (rev %d) shows the window twice", a0.Revision, b1.Revision)
	}
	// The target's manager attaches on the SAME connection: no session.stolen event (same connection), owner moves.
	if r := send("project-b", methodSessionAttach, AttachSessionRequest{SessionID: f.tabA.SessionID, ClientID: "mgr-b", ClientKind: "cockpit", Cols: 80, Rows: 24}); r.Error != "" {
		t.Fatal(r.Error)
	}
	// Server.owners still records the attach under project-b now; a bridge drop detaches under project-b.
	bridge.Close()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		f.operations.mu.Lock()
		owner := f.operations.panes[f.tabA.PaneID].clientID
		f.operations.mu.Unlock()
		if owner == "" {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("bridge drop did not detach the moved pane's owner")
}

// The move ends the source client's attachment (re-stamped owner): the target client's first attach over ANOTHER
// connection is not a steal, so the source connection (every other pane of the source project on it) is neither told
// "stolen" nor closed, and its later drop does not detach the target.
func TestWindowMoveEndsTheSourceAttachment(t *testing.T) {
	f := newMoveFixture(t, true)
	home, stop := startTestServer(t, f.operations.Handle)
	defer stop()
	source := dialFixtureClient(t, home)
	defer source.Close()
	write := func(connection *net.UnixConn, project string, id uint64, method string, value any) protocol.Response {
		t.Helper()
		if err := protocol.Write(connection, scopedOperationRequest(t, project, id, method, value)); err != nil {
			t.Fatal(err)
		}
		var response protocol.Response
		readOperationResponse(t, connection, &response)
		if response.ID != id {
			t.Fatalf("%s: read frame %#v, want the response to request %d", method, response, id)
		}
		return response
	}
	if r := write(source, "project-a", 1, methodSessionAttach, AttachSessionRequest{SessionID: f.tabA.SessionID, ClientID: "mgr-a", ClientKind: "cockpit", Cols: 80, Rows: 24}); r.Error != "" {
		t.Fatal(r.Error)
	}
	if r := write(source, "project-a", 2, methodWindowMove, MoveWindowRequest{WindowID: f.windowA, TargetProjectID: "project-b"}); r.Error != "" {
		t.Fatal(r.Error)
	}
	target := dialFixtureClient(t, home)
	defer target.Close()
	var attached AttachSessionResponse
	decodeResponse(t, write(target, "project-b", 3, methodSessionAttach, AttachSessionRequest{SessionID: f.tabA.SessionID, ClientID: "mgr-b", ClientKind: "cockpit", Cols: 80, Rows: 24}).Data, &attached)
	if attached.Stole {
		t.Fatal("the target's first attach after the move was a steal")
	}
	// The source connection is still served: its next frame is the answer to its next request, not "stolen".
	if r := write(source, "project-a", 4, methodSessionList, struct{}{}); r.Error != "" {
		t.Fatal(r.Error)
	}
	source.Close()
	time.Sleep(200 * time.Millisecond)
	f.operations.mu.Lock()
	owner := f.operations.panes[f.tabA.PaneID].clientID
	f.operations.mu.Unlock()
	if owner != "mgr-b" {
		t.Fatalf("owner after the source connection dropped = %q, want the target's", owner)
	}
	if r := write(target, "project-b", 5, methodPaneWrite, WritePaneRequest{PaneID: f.tabA.PaneID, ClientID: "mgr-b", Data: []byte("x\n")}); r.Error != "" {
		t.Fatal(r.Error)
	}
}
