//go:build libghostty

package daemon

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

// preparedManifest is the manifest a live upgrade would send now; the handoff is released again.
func preparedManifest(t *testing.T, operations *Operations) HandoffManifest {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	prepared, err := operations.PrepareHandoff(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer prepared.Release()
	return prepared.Manifest
}

// joinThenCloseRoot moves project-a's tab (session-3) into project-b's session (session-4) and closes project-b's
// own root window, so logical session-4 holds only pane session-3 and no pane carries an id of 4 or more.
func joinThenCloseRoot(t *testing.T, f *moveFixture) {
	t.Helper()
	if _, err := f.move(t, "project-a", f.windowA, "project-b"); err != nil {
		t.Fatal(err)
	}
	rootWindowB := f.operations.panes[f.rootB.PaneID].windowID
	mustScoped(t, f.operations, "project-b", 61, methodWindowDestroy, DestroyWindowRequest{SessionID: f.rootB.SessionID, WindowID: rootWindowB})
}

// The manifest version is raised only for the state an older adopter would mishandle.
func TestWindowMoveHandoffManifestVersion(t *testing.T) {
	cases := []struct {
		name string
		act  func(t *testing.T, f *moveFixture)
		want uint16
	}{
		{"no move", func(*testing.T, *moveFixture) {}, handoffManifestVersion},
		{"a move into a new session", func(t *testing.T, f *moveFixture) {
			if _, err := f.move(t, "project-a", f.windowA, "project-c"); err != nil {
				t.Fatal(err)
			}
		}, handoffManifestVersion},
		{"a join whose target root pane remains", func(t *testing.T, f *moveFixture) {
			if _, err := f.move(t, "project-a", f.windowA, "project-b"); err != nil {
				t.Fatal(err)
			}
		}, handoffManifestVersion},
		{"a join that leaves a logical id above every pane id", joinThenCloseRoot, handoffLogicalIDManifestVersion},
		{"the same with an agent pane", func(t *testing.T, f *moveFixture) {
			mustScoped(t, f.operations, "project-a", 62, methodPaneCreateAgent, CreateAgentPaneRequest{SessionID: f.rootA.SessionID, Key: "agent:one", HostRef: "prof/one"})
			// The agent pane takes session-5, so the join must leave a logical id above it.
			var c CreateSessionResponse
			decodeResponse(t, mustScoped(t, f.operations, "project-c", 63, methodSessionCreate, sleeper("c-root")), &c)
			if _, err := f.move(t, "project-a", f.windowA, "project-c"); err != nil {
				t.Fatal(err)
			}
			rootWindowC := f.operations.panes[c.PaneID].windowID
			mustScoped(t, f.operations, "project-c", 64, methodWindowDestroy, DestroyWindowRequest{SessionID: c.SessionID, WindowID: rootWindowC})
		}, handoffLogicalIDManifestVersion},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newMoveFixture(t, true)
			tc.act(t, f)
			if got := preparedManifest(t, f.operations).Version; got != tc.want {
				t.Fatalf("manifest version %d, want %d", got, tc.want)
			}
		})
	}
}

// An older binary (it adopts manifests only up to the agent version and reseeds from runtime ids) refuses the
// handoff, so the running daemon keeps serving and no project is given another project's logical id; this build
// adopts it and reseeds from the logical id.
func TestWindowMoveHandoffFailsClosedForAnOlderAdopter(t *testing.T) {
	f := newMoveFixture(t, true)
	joinThenCloseRoot(t, f)

	t.Run("older adopter refuses", func(t *testing.T) {
		manifest := preparedManifest(t, f.operations)
		// What the receiving binary checks first (ReceiveHandoff, and the preflight child's VerifyHandoffManifest):
		// stood in for an older binary by lowering the newest version it adopts.
		saved := newestAcceptedHandoffVersion
		newestAcceptedHandoffVersion = handoffAgentManifestVersion
		receiveErr := manifest.validate()
		verifyErr := VerifyHandoffManifest(manifest)
		newestAcceptedHandoffVersion = saved
		for _, err := range []error{receiveErr, verifyErr} {
			if err == nil || !strings.Contains(err.Error(), "unsupported mux handoff manifest version 7") {
				t.Fatalf("an older adopter accepted the manifest: %v", err)
			}
		}
		// The running daemon still serves: a create elsewhere gets a new id, and project-b keeps its session.
		var created CreateSessionResponse
		decodeResponse(t, mustScoped(t, f.operations, "project-d", 70, methodSessionCreate, sleeper("d-root")), &created)
		if created.SessionID == f.rootB.SessionID {
			t.Fatalf("project-d was given project-b's logical id %s", created.SessionID)
		}
		mustScoped(t, f.operations, "project-b", 71, methodWindowNew, NewWindowRequest{SessionID: f.rootB.SessionID, Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "b-new"})
	})

	t.Run("this build adopts and reseeds", func(t *testing.T) {
		adopted := liveHandoff(t, f)
		var created CreateSessionResponse
		decodeResponse(t, mustScoped(t, adopted, "project-e", 80, methodSessionCreate, sleeper("e-root")), &created)
		if created.SessionID == f.rootB.SessionID {
			t.Fatalf("a create after the handoff took project-b's logical id %s", created.SessionID)
		}
		mustScoped(t, adopted, "project-b", 81, methodWindowNew, NewWindowRequest{SessionID: f.rootB.SessionID, Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "b-new-2"})
		if e := scopedTopology(t, adopted, "project-e"); hasWindow(e, f.windowA) {
			t.Fatalf("project-e lists project-b's window: %v", windowsOf(e))
		}
	})
}

// The adopter's agent branch reseeds from the logical id too: an agent pane left alone in a joined session.
func TestWindowMoveHandoffReseedsFromAnAgentPanesLogicalId(t *testing.T) {
	f := newMoveFixture(t, true)
	var agent CreateAgentPaneResponse
	decodeResponse(t, mustScoped(t, f.operations, "project-a", 40, methodPaneCreateAgent, CreateAgentPaneRequest{SessionID: f.rootA.SessionID, Key: "agent:one", HostRef: "prof/one"}), &agent)
	var c CreateSessionResponse
	decodeResponse(t, mustScoped(t, f.operations, "project-c", 41, methodSessionCreate, sleeper("c-root")), &c)
	if _, err := f.move(t, "project-a", agent.WindowID, "project-c"); err != nil {
		t.Fatal(err)
	}
	rootWindowC := f.operations.panes[c.PaneID].windowID
	mustScoped(t, f.operations, "project-c", 42, methodWindowDestroy, DestroyWindowRequest{SessionID: c.SessionID, WindowID: rootWindowC})
	adopted := liveHandoff(t, f)
	var created CreateSessionResponse
	decodeResponse(t, mustScoped(t, adopted, "project-d", 43, methodSessionCreate, sleeper("d-root")), &created)
	if created.SessionID == c.SessionID {
		t.Fatalf("a create after the handoff took project-c's logical id %s", created.SessionID)
	}
}

// A whole-session move keeps the window's layout, active pane and zoom.
func TestWindowMoveWholeSessionKeepsItsTopologyState(t *testing.T) {
	f := newMoveFixture(t, true)
	var split CreateSessionResponse
	decodeResponse(t, mustScoped(t, f.operations, "project-b", 30, methodPaneSplit, SplitPaneRequest{PaneID: f.rootB.PaneID, Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "b-split", Direction: "vertical", Ratio: 0.3}), &split)
	window := f.operations.panes[f.rootB.PaneID].windowID
	mustScoped(t, f.operations, "project-b", 31, methodPaneSelect, SelectPaneRequest{SessionID: f.rootB.SessionID, WindowID: window, PaneID: split.PaneID})
	mustScoped(t, f.operations, "project-b", 32, methodPaneZoom, ZoomPaneRequest{SessionID: f.rootB.SessionID, WindowID: window, PaneID: split.PaneID})
	before := topologyWindow(t, scopedTopology(t, f.operations, "project-b"), window)
	moved, err := f.move(t, "project-b", window, "project-c")
	if err != nil {
		t.Fatal(err)
	}
	if moved.LogicalSessionID != f.rootB.SessionID {
		t.Fatalf("whole session moved into %s", moved.LogicalSessionID)
	}
	after := topologyWindow(t, scopedTopology(t, f.operations, "project-c"), window)
	if after.ActivePaneID != split.PaneID || after.ZoomedPaneID != split.PaneID || after.Layout == nil || after.Layout.Ratio != before.Layout.Ratio || after.Layout.Direction != before.Layout.Direction {
		t.Fatalf("moved window state %#v, was %#v", after, before)
	}
}

func topologyWindow(t *testing.T, topology TopologyResponse, windowID string) TopologyWindow {
	t.Helper()
	for _, session := range topology.Sessions {
		for _, window := range session.Windows {
			if window.WindowID == windowID {
				return window
			}
		}
	}
	t.Fatalf("window %s not in %v", windowID, windowsOf(topology))
	return TopologyWindow{}
}

// A private pane anywhere in the window refuses the move, not only the first pane met.
func TestWindowMovePrivatePaneAnywhereInTheWindow(t *testing.T) {
	f := newMoveFixture(t, false)
	pane := f.tabA.PaneID
	for index, key := range []string{"a-split-1", "run", "a-split-2"} {
		var split CreateSessionResponse
		decodeResponse(t, mustScoped(t, f.operations, "project-a", uint64(20+index), methodPaneSplit, SplitPaneRequest{PaneID: pane, Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: key}), &split)
		pane = split.PaneID
	}
	// The panes are met in map order: repeat, so a check of one pane only cannot pass by chance.
	for attempt := 0; attempt < 24; attempt++ {
		if _, err := moveWith(t, f.operations, "project-a", f.windowA, "project-c", "run"); !errors.Is(err, ErrMovePrivate) {
			t.Fatalf("attempt %d: %v, want ErrMovePrivate", attempt, err)
		}
	}
}

// Ids are ordered by number, never by text: session-9 comes before session-10.
func TestWindowMoveChoosesTheLowestIdByNumber(t *testing.T) {
	t.Run("a new session takes the lowest moved pane id", func(t *testing.T) {
		f := newMoveFixture(t, false)
		// Pad ids so the window's panes are session-9 and session-10: a text order would pick session-10.
		for index := 0; index < 4; index++ {
			mustScoped(t, f.operations, "project-pad", uint64(10+index), methodSessionCreate, sleeper("pad"))
		}
		var tab CreateSessionResponse
		decodeResponse(t, mustScoped(t, f.operations, "project-a", 20, methodWindowNew, NewWindowRequest{SessionID: f.rootA.SessionID, Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "a-tab-2"}), &tab)
		var split CreateSessionResponse
		decodeResponse(t, mustScoped(t, f.operations, "project-a", 21, methodPaneSplit, SplitPaneRequest{PaneID: tab.PaneID, Command: "/bin/sh", Args: []string{"-c", "sleep 60"}, Key: "a-tab-2-split"}), &split)
		window := f.operations.panes[tab.PaneID].windowID
		moved, err := f.move(t, "project-a", window, "project-c")
		if err != nil {
			t.Fatal(err)
		}
		if tab.SessionID != "session-9" || split.SessionID != "session-10" || moved.LogicalSessionID != tab.SessionID {
			t.Fatalf("panes %s and %s moved into %s", tab.SessionID, split.SessionID, moved.LogicalSessionID)
		}
	})
	t.Run("the destination is the target's lowest live session when its active one does not qualify", func(t *testing.T) {
		f := newMoveFixture(t, false)
		for index := 0; index < 4; index++ {
			mustScoped(t, f.operations, "project-pad", uint64(10+index), methodSessionCreate, sleeper("pad"))
		}
		var nine, ten, run CreateSessionResponse
		decodeResponse(t, mustScoped(t, f.operations, "project-c", 20, methodSessionCreate, sleeper("c-9")), &nine)
		decodeResponse(t, mustScoped(t, f.operations, "project-c", 21, methodSessionCreate, sleeper("c-10")), &ten)
		// The Run panel's session is created last and is active, but holds only a private pane.
		decodeResponse(t, mustScoped(t, f.operations, "project-c", 22, methodSessionCreate, sleeper("run")), &run)
		if nine.SessionID != "session-9" || ten.SessionID != "session-10" || f.operations.activeLogicalByProject["project-c"] != run.SessionID {
			t.Fatalf("setup: %s %s, active %s", nine.SessionID, ten.SessionID, f.operations.activeLogicalByProject["project-c"])
		}
		moved, err := moveWith(t, f.operations, "project-a", f.windowA, "project-c", "run")
		if err != nil {
			t.Fatal(err)
		}
		if moved.LogicalSessionID != nine.SessionID {
			t.Fatalf("moved into %s, want %s", moved.LogicalSessionID, nine.SessionID)
		}
	})
}
