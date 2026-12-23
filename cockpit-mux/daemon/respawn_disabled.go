//go:build !libghostty

package daemon

// A build without the native engine has no recovered attachments, so there is nothing to respawn.
func recoveredPaneState(*managedSession) (HandoffPane, error) {
	return HandoffPane{}, ErrPaneNotRecovered
}

func adoptRecoveredPane(*Pane, HandoffPane, string, bool, uint) (sessionAttachment, error) {
	return nil, ErrPaneNotRecovered
}
