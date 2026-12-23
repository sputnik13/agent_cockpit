package daemon

import (
	"context"
	"errors"
	"net"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/local-repo-explorer/cockpit-mux/protocol"
)

func guardTestHome(t *testing.T) Home {
	t.Helper()
	root, err := os.MkdirTemp("/tmp", "cmux-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	home, err := OpenHome(filepath.Join(root, "mux"))
	if err != nil {
		t.Fatal(err)
	}
	return home
}

// leaveStaleSocket binds the socket path and closes the listener without
// unlinking, as a daemon killed without its shutdown path leaves it.
func leaveStaleSocket(t *testing.T, path string) {
	t.Helper()
	listener, err := net.ListenUnix("unix", &net.UnixAddr{Name: path, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	listener.SetUnlinkOnClose(false)
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Lstat(path); err != nil || info.Mode()&os.ModeSocket == 0 {
		t.Fatalf("stale socket not left behind: info=%v err=%v", info, err)
	}
}

func socketIdentity(t *testing.T, path string) uint64 {
	t.Helper()
	info, err := os.Lstat(path)
	if err != nil {
		t.Fatalf("socket path missing: %v", err)
	}
	return info.Sys().(*syscall.Stat_t).Ino
}

// roundTrip proves the server behind home.SocketPath answers a request.
func roundTrip(t *testing.T, home Home, id uint64) {
	t.Helper()
	connection := dialTestClient(t, home)
	defer connection.Close()
	if err := connection.SetDeadline(time.Now().Add(2 * time.Second)); err != nil {
		t.Fatal(err)
	}
	writeHello(t, connection)
	if err := protocol.Write(connection, protocol.Request{ID: id, Method: "pane.write"}); err != nil {
		t.Fatal(err)
	}
	var response protocol.Response
	if err := protocol.Read(connection, &response); err != nil {
		t.Fatalf("live daemon did not answer: %v", err)
	}
	if response.ID != id {
		t.Fatalf("response ID = %d, want %d", response.ID, id)
	}
}

func TestListenRefusesWhileADaemonServesTheSocket(t *testing.T) {
	var calls sync.Map
	home, stop := startTestServer(t, func(_ context.Context, request protocol.Request) ([]byte, error) {
		calls.Store(request.ID, true)
		return nil, nil
	})
	orphaned := false
	defer func() {
		// An orphaned server cannot be woken through its (replaced) path, so
		// stopping it would hang; leak it instead and let the failure report.
		if !orphaned {
			stop()
		}
	}()
	before := socketIdentity(t, home.SocketPath)

	second, err := Listen(home)
	if err == nil {
		orphaned = true
		_ = second.Close()
		t.Fatal("second Listen on a live socket succeeded; the live daemon is orphaned")
	}
	if !errors.Is(err, ErrDaemonRunning) {
		t.Fatalf("second Listen error = %v, want ErrDaemonRunning", err)
	}
	var guardErr *SocketGuardError
	if !errors.As(err, &guardErr) || guardErr.State != SocketLive {
		t.Fatalf("second Listen error = %#v, want SocketGuardError{State: live}", err)
	}
	if after := socketIdentity(t, home.SocketPath); after != before {
		t.Fatalf("socket replaced: inode %d -> %d", before, after)
	}
	roundTrip(t, home, 7)
	if _, ok := calls.Load(uint64(7)); !ok {
		t.Fatal("request did not reach the original daemon")
	}
}

func TestListenReplacesAStaleSocket(t *testing.T) {
	home := guardTestHome(t)
	leaveStaleSocket(t, home.SocketPath)

	server, err := Listen(home)
	if err != nil {
		t.Fatalf("Listen over a stale socket: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		done <- server.Serve(ctx, func(context.Context, protocol.Request) ([]byte, error) { return nil, nil })
	}()
	roundTrip(t, home, 1)
	cancel()
	if err := server.Close(); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
}

func TestStartGuardFailsClosedWhenTheProbeIsInconclusive(t *testing.T) {
	for name, probeErr := range map[string]error{
		"timeout":           &net.OpError{Op: "dial", Net: "unix", Err: os.ErrDeadlineExceeded},
		"backlog full":      &net.OpError{Op: "dial", Net: "unix", Err: syscall.EAGAIN},
		"permission denied": &net.OpError{Op: "dial", Net: "unix", Err: syscall.EACCES},
	} {
		t.Run(name, func(t *testing.T) {
			home := guardTestHome(t)
			leaveStaleSocket(t, home.SocketPath)
			before := socketIdentity(t, home.SocketPath)
			dial := func(string, time.Duration) (net.Conn, error) { return nil, probeErr }

			guard, err := acquireStartGuard(home, dial)
			if err == nil {
				guard.Release()
				t.Fatal("start guard accepted an inconclusive probe")
			}
			if !errors.Is(err, ErrSocketStateUnknown) || errors.Is(err, ErrDaemonRunning) {
				t.Fatalf("error = %v, want only ErrSocketStateUnknown", err)
			}
			if !errors.Is(err, probeErr) {
				t.Fatalf("error = %v does not carry the probe cause %v", err, probeErr)
			}
			if after := socketIdentity(t, home.SocketPath); after != before {
				t.Fatalf("socket removed on an inconclusive probe: inode %d -> %d", before, after)
			}
		})
	}
}

func TestStartGuardRechecksUnderTheLockBeforeRemoving(t *testing.T) {
	home := guardTestHome(t)
	leaveStaleSocket(t, home.SocketPath)
	guard, err := AcquireStartGuard(home)
	if err != nil {
		t.Fatal(err)
	}
	defer guard.Release()
	// A daemon that takes no lock (an older build) binds the path between the
	// guard's first check and its Listen.
	if err := os.Remove(home.SocketPath); err != nil {
		t.Fatal(err)
	}
	other, err := net.ListenUnix("unix", &net.UnixAddr{Name: home.SocketPath, Net: "unix"})
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	before := socketIdentity(t, home.SocketPath)

	if server, err := guard.Listen(); !errors.Is(err, ErrDaemonRunning) {
		if server != nil {
			_ = server.Close()
		}
		t.Fatalf("guard.Listen error = %v, want ErrDaemonRunning", err)
	}
	if after := socketIdentity(t, home.SocketPath); after != before {
		t.Fatalf("socket of the other daemon replaced: inode %d -> %d", before, after)
	}
}

// Two (or more) starts racing over one stale socket: exactly one listens, every
// other refuses, and the path stays the winner's.
func TestConcurrentStartsOverAStaleSocketLeaveExactlyOneDaemon(t *testing.T) {
	for round := 0; round < 20; round++ {
		home := guardTestHome(t)
		leaveStaleSocket(t, home.SocketPath)

		const starts = 6
		var (
			wait    sync.WaitGroup
			mu      sync.Mutex
			winners []*Server
			refused int
			other   []error
			gate    = make(chan struct{})
		)
		for range starts {
			wait.Add(1)
			go func() {
				defer wait.Done()
				<-gate
				server, err := Listen(home)
				mu.Lock()
				defer mu.Unlock()
				switch {
				case err == nil:
					winners = append(winners, server)
				case errors.Is(err, ErrDaemonRunning):
					refused++
				default:
					other = append(other, err)
				}
			}()
		}
		close(gate)
		wait.Wait()
		for _, server := range winners[min(1, len(winners)):] {
			server.removeSocket = false
			server.listener.SetUnlinkOnClose(false)
			_ = server.Close()
		}
		if len(winners) != 1 || refused != starts-1 || len(other) != 0 {
			for _, server := range winners[:min(1, len(winners))] {
				_ = server.Close()
			}
			t.Fatalf("round %d: winners=%d refused=%d other=%v, want 1 winner and %d refusals", round, len(winners), refused, other, starts-1)
		}
		winner := winners[0]
		if err := winner.listener.SetDeadline(time.Now().Add(2 * time.Second)); err != nil {
			t.Fatal(err)
		}
		connection := dialTestClient(t, home)
		accepted, err := winner.listener.AcceptUnix()
		_ = connection.Close()
		if err != nil {
			_ = winner.Close()
			t.Fatalf("round %d: the socket path no longer reaches the winning daemon: %v", round, err)
		}
		_ = accepted.Close()
		if err := winner.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestSocketGuardRefusesANonSocketPath(t *testing.T) {
	home := guardTestHome(t)
	if err := os.WriteFile(home.SocketPath, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	server, err := Listen(home)
	if err == nil {
		_ = server.Close()
		t.Fatal("Listen replaced a non-socket")
	}
	// The entrypoint maps ErrSocketStateUnknown to exit 4 (see the cmd exitCode test).
	var guardErr *SocketGuardError
	if !errors.Is(err, ErrSocketStateUnknown) || errors.Is(err, ErrDaemonRunning) ||
		!errors.As(err, &guardErr) || guardErr.State != SocketUnknown {
		t.Fatalf("Listen on a non-socket error = %v, want a SocketGuardError with State unknown", err)
	}
	if data, err := os.ReadFile(home.SocketPath); err != nil || string(data) != "x" {
		t.Fatalf("non-socket modified: %q %v", data, err)
	}
}

// A live listener whose backlog is full answers ECONNREFUSED on macOS, so one
// refusal is not proof of a stale socket: a later connect that succeeds is live.
func TestStartGuardRetriesARefusedConnectBeforeCallingTheSocketStale(t *testing.T) {
	home := guardTestHome(t)
	leaveStaleSocket(t, home.SocketPath)
	before := socketIdentity(t, home.SocketPath)
	client, server := net.Pipe()
	defer server.Close()
	dials := 0
	dial := func(string, time.Duration) (net.Conn, error) {
		dials++
		if dials == 1 {
			return nil, &net.OpError{Op: "dial", Net: "unix", Err: syscall.ECONNREFUSED}
		}
		return client, nil
	}
	guard, err := acquireStartGuard(home, dial)
	if err == nil {
		guard.Release()
		t.Fatal("a refused-then-answered socket was treated as stale")
	}
	if !errors.Is(err, ErrDaemonRunning) {
		t.Fatalf("error = %v, want ErrDaemonRunning", err)
	}
	if after := socketIdentity(t, home.SocketPath); after != before {
		t.Fatal("socket removed")
	}
}
