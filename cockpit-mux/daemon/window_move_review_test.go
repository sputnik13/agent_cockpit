//go:build libghostty

package daemon

// window.move review cases (P4.6): identifiers a move gives a new destination session, private (Run) panes,
// exited sessions, the order a merge moves a project's windows in, and the bookkeeping each move must leave.
//   go test -tags libghostty ./daemon -run 'TestWindowMove' -v

import (
	"context"
	"errors"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/local-repo-explorer/cockpit-mux/persistence"
	"golang.org/x/sys/unix"
)

// liveHandoff hands f's daemon to a fresh Operations over a socket pair, as a live upgrade does.
func liveHandoff(t *testing.T, f *moveFixture) *Operations {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	prepared, err := f.operations.PrepareHandoff(ctx)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(prepared.Release)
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
	t.Cleanup(func() { _ = adopted.Close() })
	if err := adopted.AdoptHandoff(manifest, descriptors); err != nil {
		t.Fatal(err)
	}
	if err := adopted.ActivateHandoffPersistence(); err != nil {
		t.Fatal(err)
	}
	return adopted
}

func moveWith(t *testing.T, operations *Operations, project, windowID, target string, private ...string) (MoveWindowResponse, error) {
	t.Helper()
	data, err := scoped(t, operations, project, 60, methodWindowMove, MoveWindowRequest{WindowID: windowID, TargetProjectID: target, PrivateKeys: private})
	if err != nil {
		return MoveWindowResponse{}, err
	}
	var response MoveWindowResponse
	decodeResponse(t, data, &response)
	return response, nil
}

func sleeper(key string) CreateSessionRequest {
	return CreateSessionRequest{Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: key}
}

// A window split off a session into a project with none takes the runtime id of its own pane as the new logical
// id: no identifier is allocated, so neither a live handoff nor a restart can give the next create the same id.
func TestWindowMoveNewSessionTakesAMovedPaneIdAcrossHandoffAndRestart(t *testing.T) {
	for _, path := range []string{"handoff", "restart"} {
		t.Run(path, func(t *testing.T) {
			f := newMoveFixture(t, true)
			moved, err := f.move(t, "project-a", f.windowA, "project-c")
			if err != nil {
				t.Fatal(err)
			}
			if !moved.CreatedSession || moved.LogicalSessionID != f.tabA.SessionID || !slices.Contains(moved.MovedSessionIDs, moved.LogicalSessionID) {
				t.Fatalf("new destination session %s (moved %v), want the moved pane's own id %s", moved.LogicalSessionID, moved.MovedSessionIDs, f.tabA.SessionID)
			}
			var next *Operations
			if path == "handoff" {
				next = liveHandoff(t, f)
			} else {
				flushRecorders(t, f.operations)
				killDaemonStyle(f.operations)
				next = NewPersistentOperations(f.home)
				t.Cleanup(func() { _ = next.Close() })
			}
			var created CreateSessionResponse
			decodeResponse(t, mustScoped(t, next, "project-d", 70, methodSessionCreate, sleeper("d-root")), &created)
			if created.SessionID == moved.LogicalSessionID {
				t.Fatalf("project-d's new session took project-c's logical id %s", created.SessionID)
			}
			// project-c still owns its session: a new tab in it is accepted and lands in project-c.
			var tab CreateSessionResponse
			decodeResponse(t, mustScoped(t, next, "project-c", 71, methodWindowNew, NewWindowRequest{SessionID: moved.LogicalSessionID, Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "c-tab"}), &tab)
			if c := scopedTopology(t, next, "project-c"); len(c.Sessions) != 1 || len(c.Sessions[0].WindowOrder) != 2 {
				t.Fatalf("project-c after a new tab: %v", windowsOf(c))
			}
			if d := scopedTopology(t, next, "project-d"); hasWindow(d, f.windowA) {
				t.Fatalf("project-d lists project-c's moved window: %v", windowsOf(d))
			}
			for _, row := range moveCatalogRows(t, f.home) {
				if row.window == f.windowA && row.project != "project-c" {
					t.Fatalf("moved window's catalog row is under %s", row.project)
				}
			}
		})
	}
}

// A live handoff reseeds identifiers from logical ids too: a logical session whose highest pane closed keeps an
// id no pane carries, and the next create must not be given it.
func TestWindowMoveHandoffReseedsFromLogicalIds(t *testing.T) {
	f := newMoveFixture(t, true)
	// project-a's tab (session-3) joins project-b's session (session-4), then project-b's root window closes:
	// logical session-4 now holds only pane session-3.
	if _, err := f.move(t, "project-a", f.windowA, "project-b"); err != nil {
		t.Fatal(err)
	}
	rootWindowB := f.operations.panes[f.rootB.PaneID].windowID
	mustScoped(t, f.operations, "project-b", 61, methodWindowDestroy, DestroyWindowRequest{SessionID: f.rootB.SessionID, WindowID: rootWindowB})
	adopted := liveHandoff(t, f)
	var created CreateSessionResponse
	decodeResponse(t, mustScoped(t, adopted, "project-d", 70, methodSessionCreate, sleeper("d-root")), &created)
	if created.SessionID == f.rootB.SessionID {
		t.Fatalf("a create after the handoff took project-b's logical id %s", created.SessionID)
	}
	if b := scopedTopology(t, adopted, "project-b"); len(b.Sessions) != 1 || b.Sessions[0].SessionID != f.rootB.SessionID {
		t.Fatalf("project-b after the handoff: %v", windowsOf(b))
	}
}

// main's delete-with-move and merge: the root window is refused while a sibling remains, and moves once it is the
// whole session (it joins the target's session), so moving the root window last empties the project.
func TestWindowMoveRootWindowLastEmptiesTheProject(t *testing.T) {
	f := newMoveFixture(t, true)
	rootWindow := f.operations.panes[f.rootA.PaneID].windowID
	if _, err := f.move(t, "project-a", rootWindow, "project-b"); !errors.Is(err, ErrMoveRootPane) {
		t.Fatalf("root window first = %v", err)
	}
	if _, err := f.move(t, "project-a", f.windowA, "project-b"); err != nil {
		t.Fatal(err)
	}
	moved, err := f.move(t, "project-a", rootWindow, "project-b")
	if err != nil {
		t.Fatalf("root window last = %v", err)
	}
	if len(moved.Source.Sessions) != 0 || moved.LogicalSessionID != f.rootB.SessionID {
		t.Fatalf("after the root window: source %v target %v", windowsOf(moved.Source), windowsOf(moved.Target))
	}
	if got := windowsOf(moved.Target)[f.rootB.SessionID]; len(got) != 3 || got[1] != f.windowA || got[2] != rootWindow {
		t.Fatalf("target window order %v", got)
	}
	// The window index is appended in the catalog too (the order a restart rebuilds).
	db := openCatalog(t, f.home)
	defer db.Close()
	var index int
	if err := db.QueryRow(`SELECT idx FROM windows WHERE id=?`, rootWindow).Scan(&index); err != nil || index != 2 {
		t.Fatalf("root window catalog idx %d err %v, want 2", index, err)
	}
}

// The Run panel's tty: a window holding a private key never moves, and a session holding only private panes is
// never the destination (the move joins the workspace session and makes it active).
func TestWindowMovePrivateKeys(t *testing.T) {
	f := newMoveFixture(t, true)
	var runA, runB CreateSessionResponse
	decodeResponse(t, mustScoped(t, f.operations, "project-a", 90, methodSessionCreate, sleeper("run")), &runA)
	decodeResponse(t, mustScoped(t, f.operations, "project-b", 91, methodSessionCreate, sleeper("run")), &runB)
	if b := scopedTopology(t, f.operations, "project-b"); b.ActiveSessionID != runB.SessionID {
		t.Fatalf("setup: project-b's active session %s, want its Run session", b.ActiveSessionID)
	}
	runWindow := f.operations.panes[runA.PaneID].windowID
	if _, err := moveWith(t, f.operations, "project-a", runWindow, "project-b", "run"); !errors.Is(err, ErrMovePrivate) {
		t.Fatalf("move of the Run window = %v", err)
	}
	moved, err := moveWith(t, f.operations, "project-a", f.windowA, "project-b", "run")
	if err != nil {
		t.Fatal(err)
	}
	if moved.LogicalSessionID != f.rootB.SessionID || moved.Target.ActiveSessionID != f.rootB.SessionID {
		t.Fatalf("landed in %s (active %s), want the workspace session %s", moved.LogicalSessionID, moved.Target.ActiveSessionID, f.rootB.SessionID)
	}
	// A project with only a Run session gets a new workspace session.
	var runC CreateSessionResponse
	decodeResponse(t, mustScoped(t, f.operations, "project-c", 92, methodSessionCreate, sleeper("run")), &runC)
	rootWindow := f.operations.panes[f.rootA.PaneID].windowID
	moved, err = moveWith(t, f.operations, "project-a", rootWindow, "project-c", "run")
	if err != nil {
		t.Fatal(err)
	}
	if !moved.CreatedSession || moved.LogicalSessionID == runC.SessionID || moved.Target.ActiveSessionID != moved.LogicalSessionID {
		t.Fatalf("into a Run-only project: %#v", moved)
	}
}

func awaitExited(t *testing.T, operations *Operations, sessionID string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		operations.mu.Lock()
		session := operations.sessions[sessionID]
		exited := session != nil && session.pane == nil
		operations.mu.Unlock()
		if exited {
			time.Sleep(50 * time.Millisecond)
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("session %s did not exit", sessionID)
}

// A session whose every pane exited has no catalog rows: a move into or out of it is a typed refusal.
func TestWindowMoveExitedSessionsAreTypedRefusals(t *testing.T) {
	f := newMoveFixture(t, true)
	var short CreateSessionResponse
	decodeResponse(t, mustScoped(t, f.operations, "project-e", 80, methodSessionCreate, CreateSessionRequest{Command: "/bin/sh", Args: []string{"-c", "exit 0"}, Key: "e-root"}), &short)
	awaitExited(t, f.operations, short.SessionID)
	if _, err := f.move(t, "project-a", f.windowA, "project-e"); !errors.Is(err, ErrMoveTargetExited) {
		t.Fatalf("move into a project whose tabs all exited = %v", err)
	}
	if a := scopedTopology(t, f.operations, "project-a"); !hasWindow(a, f.windowA) {
		t.Fatal("a refused move changed the source")
	}
	exitedWindow := f.operations.panes[short.PaneID].windowID
	if _, err := f.move(t, "project-e", exitedWindow, "project-b"); !errors.Is(err, ErrMoveExited) {
		t.Fatalf("move of a window whose session exited = %v", err)
	}
}

// A diagnostic recovery record refuses a move, as it refuses every create.
func TestWindowMoveRefusedByADiagnosticRecoveryRecord(t *testing.T) {
	f := newMoveFixture(t, false)
	f.operations.mu.Lock()
	f.operations.recoveryErr = errors.New("forced-boundary")
	f.operations.mu.Unlock()
	if _, err := f.move(t, "project-a", f.windowA, "project-b"); !errors.Is(err, ErrRecoveryConflict) {
		t.Fatalf("move with a diagnostic recovery record = %v", err)
	}
}

// The moved window leaves the source's placement: the source's active window becomes its successor, not a stale id.
func TestWindowMoveLeavesTheSourcePlacement(t *testing.T) {
	f := newMoveFixture(t, true)
	var third CreateSessionResponse
	decodeResponse(t, mustScoped(t, f.operations, "project-a", 81, methodWindowNew, NewWindowRequest{SessionID: f.rootA.SessionID, Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "a-third"}), &third)
	thirdWindow := f.operations.panes[third.PaneID].windowID
	mustScoped(t, f.operations, "project-a", 82, methodWindowSelect, SelectWindowRequest{SessionID: f.rootA.SessionID, WindowID: f.windowA})
	moved, err := f.move(t, "project-a", f.windowA, "project-b")
	if err != nil {
		t.Fatal(err)
	}
	if len(moved.Source.Sessions) != 1 || moved.Source.Sessions[0].ActiveWindowID != thirdWindow || slices.Contains(moved.Source.Sessions[0].WindowOrder, f.windowA) {
		t.Fatalf("source after the move: %#v", moved.Source.Sessions)
	}
	f.operations.mu.Lock()
	state := f.operations.topologyState[f.rootA.SessionID]
	_, layoutLeft := state.layoutByWindow[f.windowA]
	f.operations.mu.Unlock()
	if layoutLeft || slices.Contains(state.windowOrder, f.windowA) {
		t.Fatal("the source's topology state still places the moved window")
	}
}

// An emptied source session: the source project's active session becomes its remaining one, in memory and in the
// catalog (the emptied session's row, and its active row, are gone).
func TestWindowMoveEmptiedSourceSelectsTheRemainingSession(t *testing.T) {
	for _, into := range []string{"existing", "empty"} {
		t.Run(into, func(t *testing.T) {
			f := newMoveFixture(t, true)
			var second CreateSessionResponse
			decodeResponse(t, mustScoped(t, f.operations, "project-a", 83, methodSessionCreate, sleeper("a-second")), &second)
			secondWindow := f.operations.panes[second.PaneID].windowID
			if a := scopedTopology(t, f.operations, "project-a"); a.ActiveSessionID != second.SessionID {
				t.Fatalf("setup: active %s", a.ActiveSessionID)
			}
			target := "project-b"
			if into == "empty" {
				target = "project-c"
			}
			moved, err := f.move(t, "project-a", secondWindow, target)
			if err != nil {
				t.Fatal(err)
			}
			if moved.Source.ActiveSessionID != f.rootA.SessionID {
				t.Fatalf("source active after emptying its active session: %s", moved.Source.ActiveSessionID)
			}
			db := openCatalog(t, f.home)
			defer db.Close()
			var active string
			if err := db.QueryRow(`SELECT session_id FROM active_logical_sessions WHERE project_id='project-a'`).Scan(&active); err != nil || active != f.rootA.SessionID {
				t.Fatalf("source active row %q err %v", active, err)
			}
			var activeTarget string
			if err := db.QueryRow(`SELECT session_id FROM active_logical_sessions WHERE project_id=?`, target).Scan(&activeTarget); err != nil || activeTarget != moved.LogicalSessionID {
				t.Fatalf("target active row %q err %v", activeTarget, err)
			}
		})
	}
}

// forgetMovedOwners drops only owners the source stamped: an attach the target made first is kept.
func TestWindowMoveForgetsOnlySourceOwners(t *testing.T) {
	server := &Server{owners: map[string]connectionOwner{
		"session-3": {clientID: "mgr-a", projectID: "project-a"},
		"session-5": {clientID: "mgr-b", projectID: "project-b"},
		"session-9": {clientID: "mgr-a", projectID: "project-a"},
	}}
	server.forgetMovedOwners([]string{"session-3", "session-5"}, "project-a")
	if _, ok := server.owners["session-3"]; ok {
		t.Fatal("the source's owner of a moved pane was kept")
	}
	if owner, ok := server.owners["session-5"]; !ok || owner.clientID != "mgr-b" {
		t.Fatal("an owner the target stamped was dropped")
	}
	if _, ok := server.owners["session-9"]; !ok {
		t.Fatal("an owner of a pane that did not move was dropped")
	}
}

// The catalog refuses a move into an existing session of another project, and from a session of another project.
func TestWindowMoveCatalogChecksBothProjects(t *testing.T) {
	f := newMoveFixture(t, true)
	store, err := persistence.Open(f.operations.persistencePath, persistence.DefaultTailCap*4)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.MoveWindow(persistence.WindowMove{
		WindowID: f.windowA, SourceSessionID: f.rootA.SessionID, SourceProjectID: "project-a", Index: 1,
		Target: persistence.SessionRecord{ID: f.rootB.SessionID, ProjectID: "project-c"},
	}); err == nil {
		t.Fatal("a move into project-b's session named as project-c's was accepted")
	}
	if err := store.MoveWindow(persistence.WindowMove{
		WindowID: f.windowA, SourceSessionID: f.rootA.SessionID, SourceProjectID: "project-x", Index: 1,
		Target: persistence.SessionRecord{ID: f.rootB.SessionID, ProjectID: "project-b"},
	}); err == nil {
		t.Fatal("a move from a session named as another project's was accepted")
	}
	for _, row := range moveCatalogRows(t, f.home) {
		if row.window == f.windowA && row.project != "project-a" {
			t.Fatalf("a refused catalog move changed the window's row: %#v", row)
		}
	}
}

// A daemon death right after the catalog commit (before memory and the best-effort interaction write): the catalog
// alone recovers the window under the target, appended after its windows, in the target's active session.
func TestWindowMoveCommittedCatalogAloneRecoversInOrder(t *testing.T) {
	for _, into := range []string{"existing", "new"} {
		t.Run(into, func(t *testing.T) {
			f := newMoveFixture(t, true)
			target := "project-b"
			if into == "new" {
				target = "project-c"
			}
			moveFault = func(at string) error {
				if at == "committed" {
					return errors.New("daemon died after the commit")
				}
				return nil
			}
			_, err := f.move(t, "project-a", f.windowA, target)
			moveFault = nil
			if err == nil {
				t.Fatal("the post-commit death was not played")
			}
			flushRecorders(t, f.operations)
			killDaemonStyle(f.operations)
			recovered := NewPersistentOperations(f.home)
			defer recovered.Close()
			topology := scopedTopology(t, recovered, target)
			var order []string
			for _, session := range topology.Sessions {
				if session.SessionID == topology.ActiveSessionID {
					order = session.WindowOrder
				}
			}
			if len(order) == 0 || order[len(order)-1] != f.windowA {
				t.Fatalf("recovered target %v (active %s): the moved window is not appended in the active session", windowsOf(topology), topology.ActiveSessionID)
			}
			if into == "existing" && (len(order) != 2 || topology.ActiveSessionID != f.rootB.SessionID) {
				t.Fatalf("recovered target %v active %s", windowsOf(topology), topology.ActiveSessionID)
			}
			db := openCatalog(t, f.home)
			defer db.Close()
			var active string
			if err := db.QueryRow(`SELECT session_id FROM active_logical_sessions WHERE project_id=?`, target).Scan(&active); err != nil {
				t.Fatalf("target active row: %v", err)
			}
			var index int
			if err := db.QueryRow(`SELECT idx FROM windows WHERE id=?`, f.windowA).Scan(&index); err != nil || index != len(order)-1 {
				t.Fatalf("moved window idx %d err %v, want %d", index, err, len(order)-1)
			}
		})
	}
}
