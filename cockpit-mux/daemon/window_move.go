package daemon

// window.move re-homes one mux window into another project's namespace on the same daemon (step 4 of
// docs/ARCHITECTURE.md 'Moving Windows Between Projects'). The window id, pane ids, runtime session ids, keys,
// PTYs and output sequences are kept; the catalog rows are repointed in ONE transaction (no schema change), and the
// in-memory panes follow only after that commit.
//
// The moved panes' attach owner is cleared (in Operations here, and in the Server's owner table after the reply):
// a target client that attaches next is then a first attach, not a steal, so the daemon never closes the source
// client's whole connection (every other pane of the source project on it) because a window changed project.

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/local-repo-explorer/cockpit-mux/persistence"
)

const methodWindowMove = "window.move"

// maxMoveProjectID bounds the target project id (the namespace a client names in every request).
const maxMoveProjectID = 1024

var (
	// ErrMoveLegacyPrimary refuses a window of logical session-1, or the recovered legacy record: their panes mirror
	// the pre-catalog keyframes record, which only a destroy in logical session-1 reaps (destroyManagedSessionLocked).
	// Moving them would leave that record describing a pane of another project.
	ErrMoveLegacyPrimary = errors.New("mux window belongs to the legacy primary session and cannot move")
	// ErrMoveRootPane refuses a window that holds the runtime pane whose id is still another live logical session's
	// id while that session keeps other windows: runtime and logical ids share one namespace (logicalSessionLocked
	// resolves a runtime id first), so after the move a request naming that logical session would resolve to the
	// moved pane in the other project.
	ErrMoveRootPane = errors.New("mux window holds the root pane of a logical session that keeps other windows")
	// ErrMoveTarget refuses a move without a window, without a valid target project, or to the window's own project.
	ErrMoveTarget = errors.New("mux window move needs a window and a target project other than its own")
	// ErrMovePrivate refuses a window holding a pane whose key the client named private (the Run panel's tty): it is
	// not a tab of the project's workspace, and a second pane with that key in another namespace would be ambiguous.
	ErrMovePrivate = errors.New("mux window holds a private pane and cannot move")
	// ErrMoveExited refuses a window of a logical session whose every pane has exited: its catalog rows are reaped.
	ErrMoveExited = errors.New("mux window belongs to a session whose panes have all exited")
	// ErrMoveTargetExited refuses a move into a project whose every workspace session has exited (its catalog rows
	// are reaped while its panes stay listed as exited).
	ErrMoveTargetExited = errors.New("mux move target project has only exited sessions")
)

// MoveWindowRequest is sent in the SOURCE project's namespace (request.ProjectID owns the window).
type MoveWindowRequest struct {
	WindowID        string `msgpack:"window_id"`
	TargetProjectID string `msgpack:"target_project_id"`
	// PrivateKeys name pane keys that are not tabs of a project's workspace (the Run panel's tty, own one-pane
	// logical session): a window holding one never moves, and a logical session holding only such panes is never
	// the destination. Optional; the daemon gives no key a meaning of its own.
	PrivateKeys []string `msgpack:"private_keys,omitempty"`
}

// MoveWindowResponse carries both projects' topology taken under the same lock (Target.Revision ==
// Source.Revision+1), so a client applies both in one update and no strip shows the window twice or not at all.
type MoveWindowResponse struct {
	WindowID         string `msgpack:"window_id"`
	TargetProjectID  string `msgpack:"target_project_id"`
	LogicalSessionID string `msgpack:"logical_session_id"`
	CreatedSession   bool   `msgpack:"created_session,omitempty"`
	// MovedSessionIDs are the runtime session ids of the moved panes (the server forgets their attach owners).
	MovedSessionIDs []string         `msgpack:"moved_session_ids"`
	Source          TopologyResponse `msgpack:"source"`
	Target          TopologyResponse `msgpack:"target"`
}

// moveFault is consulted inside the catalog transaction (tests only: plays a daemon death between statements).
var moveFault func(step string) error

func validMoveProjectID(id string) bool {
	return id != "" && len(id) <= maxMoveProjectID && !strings.ContainsRune(id, 0) && id != "standalone"
}

func (operations *Operations) moveWindow(input MoveWindowRequest, projectID string) ([]byte, error) {
	operations.mu.Lock()
	defer operations.mu.Unlock()
	if err := operations.requireMutableLocked(); err != nil {
		return nil, err
	}
	if operations.recoveryErr != nil {
		return nil, fmt.Errorf("%w: %v", ErrRecoveryConflict, operations.recoveryErr)
	}
	target := input.TargetProjectID
	if input.WindowID == "" || !validMoveProjectID(target) || target == projectID {
		return nil, ErrMoveTarget
	}
	private := make(map[string]bool, len(input.PrivateKeys))
	for _, key := range input.PrivateKeys {
		private[key] = true
	}
	var moving []*managedSession
	for _, session := range operations.sessions {
		if session.windowID == input.WindowID {
			moving = append(moving, session)
		}
	}
	if len(moving) == 0 {
		return nil, ErrSessionNotFound
	}
	source := moving[0]
	if source.projectID != projectID {
		return nil, ErrProjectScope
	}
	sourceLogical := logicalSessionID(source)
	inWindow := make(map[*managedSession]bool, len(moving))
	for _, pane := range moving {
		inWindow[pane] = true
		if pane.projectID != projectID || logicalSessionID(pane) != sourceLogical {
			return nil, fmt.Errorf("mux window %s spans namespaces", input.WindowID)
		}
		if sourceLogical == "session-1" || pane.id == "session-1" || pane.id == "recovered-session" {
			return nil, ErrMoveLegacyPrimary
		}
		if private[pane.key] {
			return nil, ErrMovePrivate
		}
	}
	// The window is the whole source logical session when no pane outside it carries that logical id.
	wholeSession := true
	sourceLive := false
	for _, other := range operations.sessions {
		if logicalSessionID(other) != sourceLogical {
			continue
		}
		if !inWindow[other] {
			wholeSession = false
		}
		if other.livePane() {
			sourceLive = true
		}
	}
	if !sourceLive {
		return nil, ErrMoveExited
	}
	for _, pane := range moving {
		for _, other := range operations.sessions {
			if !inWindow[other] && logicalSessionID(other) == pane.id {
				return nil, ErrMoveRootPane
			}
		}
		if pane.isAgent() {
			for _, other := range operations.sessions {
				if other.isAgent() && other.projectID == target && other.hostRef == pane.hostRef {
					return nil, ErrAgentHostExists
				}
			}
		}
	}

	// Destination: the target's workspace session (the active one when it qualifies), else a new one.
	targetLogical, err := operations.moveDestinationLocked(target, private)
	if err != nil {
		return nil, err
	}
	create := targetLogical == ""
	// A new destination never allocates an identifier: a whole session keeps its own logical id (reprojected), and
	// a window split off a session takes the runtime id of its lowest pane, so at the move the id is carried by a
	// pane. A JOIN (into an existing session) and a later close of the panes that carried the id can leave a logical
	// id above every runtime id: recovery and this build's handoff reseed from logical ids, and a handoff manifest in
	// that state takes a version every older binary rejects (handoffLogicalIDManifestVersion), so no reseed hands it
	// to another project.
	reproject := create && wholeSession
	pinned, group, scope := source.pinned, source.broadcastGroup, source.broadcastScope
	if reproject {
		targetLogical = sourceLogical
	} else if create {
		targetLogical = lowestSessionID(moving)
		if operations.hasLogicalSessionLocked(targetLogical) {
			return nil, fmt.Errorf("mux window move: session id %s is already a logical session", targetLogical)
		}
	} else if root := operations.logicalSessionLocked(targetLogical); root != nil {
		pinned, group, scope = root.pinned, root.broadcastGroup, root.broadcastScope
	}
	index := 0
	if !create {
		index = len(operations.topologyStateLocked(targetLogical).windowOrder)
	}

	if operations.persistencePath != "" {
		store, err := persistence.Open(operations.persistencePath, persistence.DefaultTailCap*4)
		if err != nil {
			return nil, fmt.Errorf("open mux lifecycle catalog: %w", err)
		}
		now := time.Now()
		err = store.MoveWindow(persistence.WindowMove{
			WindowID: input.WindowID, SourceSessionID: sourceLogical, SourceProjectID: projectID, Index: index,
			CreateTarget: create && !reproject, Reproject: reproject, TargetActive: true, Fault: moveFault,
			Target: persistence.SessionRecord{ID: targetLogical, Name: targetLogical, ProjectID: target, Kind: "local", Status: "live", Pinned: pinned, CreatedAt: now, LastAttachedAt: now},
		})
		_ = store.Close()
		if err != nil {
			return nil, fmt.Errorf("move mux window: %w", err)
		}
		// Tests only: a daemon death right after the commit, before memory and the interaction metadata follow.
		if moveFault != nil {
			if err := moveFault("committed"); err != nil {
				return nil, err
			}
		}
	}

	// Memory follows the committed catalog. The window's own interaction state goes with it; it is read (and the
	// window's placement removed) BEFORE its panes leave the source, or normalizing the source would already have
	// dropped the window and its successor would not take over as the active window.
	sourceWasActive := operations.activeLogicalByProject[projectID] == sourceLogical
	var activePane, zoomed string
	var layout *TopologyLayoutNode
	if !reproject {
		sourceState := operations.topologyStateLocked(sourceLogical)
		activePane = sourceState.activePaneByWindow[input.WindowID]
		zoomed = sourceState.zoomedPaneByWindow[input.WindowID]
		layout = sourceState.layoutByWindow[input.WindowID]
		removeWindowPlacement(sourceState, input.WindowID)
	}
	moved := make([]string, 0, len(moving))
	for _, pane := range moving {
		pane.projectID = target
		if !reproject {
			pane.logicalSessionID = targetLogical
			pane.pinned, pane.broadcastGroup, pane.broadcastScope = pinned, group, scope
		}
		// The source client's attachment ends with the move: the target's first attach is not a steal.
		pane.clientID = ""
		pane.clientKind = ""
		moved = append(moved, pane.id)
	}
	if !reproject {
		targetState := operations.topologyStateRecordLocked(targetLogical)
		targetState.windowOrder = append(targetState.windowOrder, input.WindowID)
		targetState.activeWindowID = input.WindowID
		targetState.activePaneByWindow[input.WindowID] = activePane
		targetState.zoomedPaneByWindow[input.WindowID] = zoomed
		targetState.layoutByWindow[input.WindowID] = layout
	}
	operations.topologyStateLocked(targetLogical)
	operations.activeLogicalByProject[target] = targetLogical
	// Interaction metadata is best effort, as in observePaneTopologyLocked: the window row already carries its own
	// layout_json (layout, active and zoomed pane), so a crash here loses at most the active-window flag.
	_ = operations.persistTopologyInteractionLocked(targetLogical)
	if !reproject && operations.hasLogicalSessionLocked(sourceLogical) {
		operations.topologyStateLocked(sourceLogical)
		_ = operations.persistTopologyInteractionLocked(sourceLogical)
	} else {
		if !reproject {
			delete(operations.topologyState, sourceLogical)
		}
		if sourceWasActive {
			operations.selectRemainingSessionLocked(projectID)
			if replacement := operations.activeLogicalByProject[projectID]; replacement != "" && operations.persistencePath != "" {
				if store, err := persistence.Open(operations.persistencePath, persistence.DefaultTailCap*4); err == nil {
					_ = store.SetActiveLogicalSession(projectID, replacement)
					_ = store.Close()
				}
			}
		}
	}
	return encodeOperation(MoveWindowResponse{
		WindowID: input.WindowID, TargetProjectID: target, LogicalSessionID: targetLogical, CreatedSession: create,
		MovedSessionIDs: moved, Source: operations.topologyLocked(projectID), Target: operations.topologyLocked(target),
	})
}

// moveDestinationLocked picks the target project's workspace session: one holding a pane whose key is not private.
// The active one wins when it qualifies, else the lowest id. "" means the target has none (the move creates one);
// a target whose every workspace session has exited (catalog rows reaped) is refused rather than half-written.
func (operations *Operations) moveDestinationLocked(target string, private map[string]bool) (string, error) {
	workspace := map[string]bool{}
	live := map[string]bool{}
	for _, session := range operations.sessions {
		if session.projectID != target {
			continue
		}
		logicalID := logicalSessionID(session)
		if !private[session.key] {
			workspace[logicalID] = true
		}
		if session.livePane() {
			live[logicalID] = true
		}
	}
	if len(workspace) == 0 {
		return "", nil
	}
	if active := operations.activeLogicalByProject[target]; workspace[active] && live[active] {
		return active, nil
	}
	chosen := ""
	for logicalID := range workspace {
		if live[logicalID] && (chosen == "" || lowerSessionID(logicalID, chosen)) {
			chosen = logicalID
		}
	}
	if chosen == "" {
		return "", ErrMoveTargetExited
	}
	return chosen, nil
}

// lowerSessionID orders session ids by numeric suffix ("session-9" before "session-10"), then by text.
func lowerSessionID(left, right string) bool {
	leftN, rightN := maxIdentifierSuffix(0, left, "session-"), maxIdentifierSuffix(0, right, "session-")
	return leftN < rightN || (leftN == rightN && left < right)
}

// lowestSessionID is the runtime session id with the lowest numeric suffix (ids are "session-<n>").
func lowestSessionID(panes []*managedSession) string {
	best := ""
	for _, pane := range panes {
		if best == "" || lowerSessionID(pane.id, best) {
			best = pane.id
		}
	}
	return best
}
