//go:build libghostty

package daemon

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"path/filepath"
	"testing"

	"github.com/local-repo-explorer/cockpit-mux/persistence"
)

// seedLegacyRecoveryRecord writes one compatible, grounded record into the
// pre-catalog single-pane `keyframes` table and leaves the catalog empty: the
// shape a stale M1 compatibility record takes on a host.
func seedLegacyRecoveryRecord(t *testing.T, home Home) []byte {
	t.Helper()
	version, err := EngineVersion()
	if err != nil {
		t.Fatal(err)
	}
	shadow, err := NewShadow(80, 24)
	if err != nil {
		t.Fatal(err)
	}
	defer shadow.Close()
	shadow.Feed([]byte("legacy-recovered-content"))
	snapshot, err := shadow.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	metadata, err := marshalRecoveryMetadata(ModeState{}, false, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	store, err := persistence.Open(filepath.Join(home.Path, "state.db"), persistence.DefaultTailCap*4)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	if err := store.SaveKeyframe(persistence.Keyframe{EngineVersion: version, Boundary: "grounded", Snapshot: snapshot, PrimarySnapshot: snapshot, Metadata: metadata}); err != nil {
		t.Fatal(err)
	}
	return snapshot
}

// legacyRecord returns the legacy record's snapshot, or nil when there is none.
func legacyRecord(t *testing.T, home Home) []byte {
	t.Helper()
	version, err := EngineVersion()
	if err != nil {
		t.Fatal(err)
	}
	store, err := persistence.Open(filepath.Join(home.Path, "state.db"), persistence.DefaultTailCap*4)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	keyframe, _, err := store.Load(version)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return keyframe.Snapshot
}

// A compatible legacy record is read-only recovered content with no live PTY. It
// must not refuse every new terminal on the host: new sessions are created beside
// it, never take the identity that mirrors into (and reaps) the legacy record, and
// the record stays attachable until an explicit session.destroy clears it.
func TestCompatibleLegacyRecoveryRecordDoesNotBlockNewSessions(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	seeded := seedLegacyRecoveryRecord(t, home)

	operations := NewPersistentOperations(home)
	defer operations.Close()
	createdData, err := operations.Handle(context.Background(), scopedOperationRequest(t, "project-a", 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "printf beside-legacy; sleep 30"}, Key: "term-a",
	}))
	if err != nil {
		t.Fatalf("create beside a compatible legacy record: %v", err)
	}
	var created CreateSessionResponse
	decodeResponse(t, createdData, &created)
	if created.SessionID == "session-1" || created.PaneID == "pane-1" {
		t.Fatalf("new session took the legacy-mirroring identity: %#v", created)
	}
	if output := readSessionUntil(t, operations, created.SessionID, []byte("beside-legacy")); !bytes.Contains(output, []byte("beside-legacy")) {
		t.Fatalf("new session output = %q", output)
	}
	if _, err := operations.Handle(context.Background(), scopedOperationRequest(t, "project-b", 2, methodPaneCreateAgent, CreateAgentPaneRequest{Key: "agent:b", HostRef: "host-b"})); err != nil {
		t.Fatalf("agent pane beside a compatible legacy record: %v", err)
	}

	// The recovered record is untouched by the new session's recorder and still
	// attaches read-only.
	operations.mu.Lock()
	attachment, ok := operations.sessions[created.SessionID].attachment.(*shadowAttachment)
	operations.mu.Unlock()
	if !ok {
		t.Fatal("new session has no native attachment")
	}
	if err := attachment.recorder.Flush(); err != nil {
		t.Fatal(err)
	}
	if got := legacyRecord(t, home); !bytes.Equal(got, seeded) {
		t.Fatal("a new session overwrote the legacy recovery record")
	}
	requestOperation(t, operations, 3, methodSessionAttach, AttachSessionRequest{SessionID: "recovered-session", Cols: 80, Rows: 24})
	if _, err := operations.Handle(context.Background(), operationRequest(t, 4, methodPaneWrite, WritePaneRequest{PaneID: "recovered-pane", Data: []byte("x")})); !errors.Is(err, ErrPaneExited) {
		t.Fatalf("write to recovered legacy pane error = %v, want ErrPaneExited", err)
	}

	// Ending the new session does not reap the legacy record either.
	if _, err := operations.Handle(context.Background(), scopedOperationRequest(t, "project-a", 5, methodSessionDestroy, DestroySessionRequest{SessionID: created.SessionID})); err != nil {
		t.Fatal(err)
	}
	if got := legacyRecord(t, home); !bytes.Equal(got, seeded) {
		t.Fatal("destroying a new session reaped the legacy recovery record")
	}

	// Only the explicit destroy of the recovered session clears it.
	requestOperation(t, operations, 6, methodSessionDestroy, DestroySessionRequest{SessionID: "recovered-session"})
	if got := legacyRecord(t, home); got != nil {
		t.Fatal("explicit destroy left the legacy recovery record")
	}
}

// window.destroy is how Cockpit closes a terminal tab. Closing the first
// session's last window must reap the legacy compatibility record exactly as
// session.destroy does, or the next daemon start surfaces it as a stale
// recovered-session.
func TestWindowDestroyOfPrimarySessionReapsLegacyRecoveryRecord(t *testing.T) {
	home, err := OpenHome(filepath.Join(t.TempDir(), "mux"))
	if err != nil {
		t.Fatal(err)
	}
	operations := NewPersistentOperations(home)
	createdData := requestOperation(t, operations, 1, methodSessionCreate, CreateSessionRequest{
		Command: "/bin/sh", Args: []string{"-c", "printf primary-window; sleep 30"}, Key: "primary",
	})
	var created CreateSessionResponse
	decodeResponse(t, createdData, &created)
	if created.SessionID != "session-1" {
		t.Fatalf("first session = %q, want session-1 (the legacy-mirroring identity)", created.SessionID)
	}
	if output := readSessionUntil(t, operations, created.SessionID, []byte("primary-window")); !bytes.Contains(output, []byte("primary-window")) {
		t.Fatalf("primary output = %q", output)
	}
	operations.mu.Lock()
	session := operations.sessions[created.SessionID]
	windowID := session.windowID
	attachment, ok := session.attachment.(*shadowAttachment)
	operations.mu.Unlock()
	if !ok {
		t.Fatal("primary session has no native attachment")
	}
	if err := attachment.recorder.Flush(); err != nil {
		t.Fatal(err)
	}
	if legacyRecord(t, home) == nil {
		t.Fatal("precondition: the primary session did not mirror into the legacy record")
	}
	requestOperation(t, operations, 2, methodWindowDestroy, DestroyWindowRequest{SessionID: created.SessionID, WindowID: windowID})
	if legacyRecord(t, home) != nil {
		t.Fatal("window.destroy of the primary session left a stale legacy recovery record")
	}
	if err := operations.Close(); err != nil {
		t.Fatal(err)
	}

	reopened := NewPersistentOperations(home)
	defer reopened.Close()
	listed := requestOperation(t, reopened, 3, methodSessionList, struct{}{})
	var sessions ListSessionsResponse
	decodeResponse(t, listed, &sessions)
	if len(sessions.Sessions) != 0 {
		t.Fatalf("closed primary window resurrected as %#v", sessions.Sessions)
	}
}
