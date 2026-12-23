package main

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/local-repo-explorer/cockpit-mux/daemon"
)

// A second daemon start on a home whose daemon is serving must refuse before
// any side effect: the socket keeps its inode, the recorded source hash (the
// launchers' upgrade decision) is not overwritten, and the exit code is typed.
func TestSecondDaemonStartRefusesBeforeAnySideEffect(t *testing.T) {
	root, err := os.MkdirTemp("/tmp", "cmux-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	home := filepath.Join(root, "mux")
	previousHash := SourceHash
	t.Cleanup(func() { SourceHash = previousHash })
	SourceHash = "first-daemon"

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- runContext(ctx, []string{"--home", home}) }()
	socket := runtimeSocket(home)
	deadline := time.Now().Add(2 * time.Second)
	for {
		if info, err := os.Lstat(socket); err == nil && info.Mode()&os.ModeSocket != 0 {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("first daemon exited before creating its socket: %v", err)
		default:
		}
		if time.Now().After(deadline) {
			t.Fatal("first daemon did not create its socket")
		}
		time.Sleep(10 * time.Millisecond)
	}
	before, err := os.Lstat(socket)
	if err != nil {
		t.Fatal(err)
	}

	SourceHash = "second-daemon"
	// Bounded: a regression lets the second start listen and serve until cancelled.
	secondContext, cancelSecond := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelSecond()
	secondErr := runContext(secondContext, []string{"--home", home})
	if !errors.Is(secondErr, daemon.ErrDaemonRunning) {
		t.Fatalf("second start error = %v, want ErrDaemonRunning", secondErr)
	}
	if code := exitCode(secondErr); code != exitDaemonRunning {
		t.Fatalf("second start exit code = %d, want %d", code, exitDaemonRunning)
	}
	after, err := os.Lstat(socket)
	if err != nil {
		t.Fatalf("live socket removed: %v", err)
	}
	if before.Sys().(*syscall.Stat_t).Ino != after.Sys().(*syscall.Stat_t).Ino {
		t.Fatal("live socket replaced by the second start")
	}
	recorded, err := os.ReadFile(filepath.Join(home, "daemon-source-hash"))
	if err != nil || string(recorded) != "first-daemon\n" {
		t.Fatalf("recorded source hash = %q (%v), want the live daemon's", recorded, err)
	}
	var sessions bytes.Buffer
	if err := listMuxSessions(socket, &sessions); err != nil {
		t.Fatalf("live daemon unreachable after the refused start: %v", err)
	}

	cancel()
	if err := <-done; err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("first daemon shutdown error: %v", err)
	}
}

func TestNonSocketAtTheMuxPathExitsAsUnknown(t *testing.T) {
	root, err := os.MkdirTemp("/tmp", "cmux-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	home, err := daemon.OpenHome(filepath.Join(root, "mux"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(home.SocketPath, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	server, err := daemon.Listen(home)
	if err == nil {
		_ = server.Close()
		t.Fatal("Listen replaced a non-socket")
	}
	if code := exitCode(err); code != exitSocketStateUnknown {
		t.Fatalf("exit code for a non-socket at the mux path = %d (%v), want %d", code, err, exitSocketStateUnknown)
	}
}

func TestExitCodeMapsTypedRefusals(t *testing.T) {
	for _, test := range []struct {
		err  error
		want int
	}{
		{&daemon.SocketGuardError{State: daemon.SocketLive}, exitDaemonRunning},
		{&daemon.SocketGuardError{State: daemon.SocketUnknown, Cause: os.ErrDeadlineExceeded}, exitSocketStateUnknown},
		{errors.New("other"), 1},
	} {
		if got := exitCode(test.err); got != test.want {
			t.Errorf("exitCode(%v) = %d, want %d", test.err, got, test.want)
		}
	}
}
