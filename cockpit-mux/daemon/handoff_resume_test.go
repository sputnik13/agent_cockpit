//go:build darwin || linux

package daemon

import (
	"bytes"
	"os"
	"testing"

	"github.com/local-repo-explorer/cockpit-mux/persistence"
)

func resumeManifest(spec []byte) HandoffManifest {
	return HandoffManifest{
		Version:       handoffManifestVersion,
		EngineVersion: "ghostty-v1",
		ListenerIndex: -1,
		Panes: []HandoffPane{{
			SessionID: "session-1", PaneID: "pane-1", LogicalSessionID: "session-1", WindowID: "window-1", ResumeSpec: spec,
			MasterIndex: 0, ProcessGroupID: 1234, LeaderStartToken: "Tue Sep 9 12:34:56 2026", Boundary: "grounded", Snapshot: []byte("snapshot"), PrimarySnapshot: []byte("primary"), Metadata: []byte("metadata"),
		}},
		Topology: []HandoffTopologySession{{SessionID: "session-1", WindowOrder: []string{"window-1"}, Windows: []HandoffTopologyWindow{{WindowID: "window-1", Layout: &TopologyLayoutNode{PaneID: "pane-1"}}}}},
	}
}

func TestHandoffCarriesAPaneResumeSpec(t *testing.T) {
	left, right := handoffSocketPair(t)
	defer left.Close()
	defer right.Close()
	master, err := os.CreateTemp(t.TempDir(), "mux-handoff-master-")
	if err != nil {
		t.Fatal(err)
	}
	defer master.Close()
	spec := []byte("opaque \x00 spec")
	sent := make(chan error, 1)
	go func() { sent <- SendHandoff(left, resumeManifest(spec), []*os.File{master}) }()
	received, masters, err := ReceiveHandoff(right)
	if err != nil {
		t.Fatal(err)
	}
	for _, m := range masters {
		defer m.Close()
	}
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(received.Panes[0].ResumeSpec, spec) {
		t.Fatalf("handoff resume spec = %q, want %q", received.Panes[0].ResumeSpec, spec)
	}
}

func TestHandoffManifestRejectsAnOversizedResumeSpec(t *testing.T) {
	if err := resumeManifest(make([]byte, persistence.MaxResumeSpec)).validate(); err != nil {
		t.Fatalf("a spec at the cap must be accepted: %v", err)
	}
	if err := resumeManifest(make([]byte, persistence.MaxResumeSpec+1)).validate(); err == nil {
		t.Fatal("a spec over the cap must be rejected")
	}
}
