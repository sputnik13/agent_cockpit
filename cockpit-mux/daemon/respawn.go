//go:build libghostty

package daemon

// recoveredPaneState reads the persisted screen of a recovered pane in the form a live attachment is built from.
// It is the same state a handoff carries, so a respawned pane continues its recorded screen and history.
func recoveredPaneState(session *managedSession) (HandoffPane, error) {
	recovered, ok := session.attachment.(*recoveredAttachment)
	if !ok || recovered == nil {
		return HandoffPane{}, ErrPaneNotRecovered
	}
	recovered.mu.Lock()
	defer recovered.mu.Unlock()
	snapshot, err := recovered.shadow.Snapshot()
	if err != nil {
		return HandoffPane{}, err
	}
	primary, err := recovered.primary.Snapshot()
	if err != nil {
		return HandoffPane{}, err
	}
	metadata, err := marshalRecoveryMetadata(recovered.modes, recovered.primaryMirror.savedCursor, recovered.recordedCols, recovered.recordedRows)
	if err != nil {
		return HandoffPane{}, err
	}
	return HandoffPane{PaneID: session.paneID, Boundary: "grounded", Snapshot: snapshot, PrimarySnapshot: primary, Metadata: metadata}, nil
}

// adoptRecoveredPane builds the live attachment for a respawned pane from its recovered state.
func adoptRecoveredPane(pane *Pane, state HandoffPane, persistencePath string, persistScrollback bool, scrollbackLines uint) (sessionAttachment, error) {
	return newAdoptedSessionAttachment(pane, state, persistencePath, false, persistScrollback, scrollbackLines)
}
