package daemon

import (
	"errors"
	"fmt"
	"net"
	"os"
	"syscall"
	"time"
)

// A daemon start must never replace the socket of a daemon that is still
// serving: net.ListenUnix needs the path free, so the old code removed any
// existing socket first, and a second start then orphaned the live daemon (its
// listener stays open, but nothing can reach it again, so all its panes become
// unreachable). The guard below decides, from a connect to the socket, whether a
// listener still holds it:
//
//   - the connect succeeds: something is serving. Refuse (ErrDaemonRunning) and
//     leave the socket untouched.
//   - the connect is refused (ECONNREFUSED, on every attempt): nobody listens, the
//     file is the leftover of a daemon that died. Replace it.
//   - anything else (timeout, EAGAIN on a full Linux backlog, EACCES, ...): the
//     state is unknown. Refuse (ErrSocketStateUnknown) and delete nothing.
//
// The check, the removal and the listen run under an exclusive flock on
// `<socket>.lock`, held by the daemon entrypoint from before its first side
// effect until it listens, so two concurrent starts cannot both find the same
// stale socket and the later one remove the earlier one's fresh socket.

// ErrDaemonRunning reports that a daemon already serves the mux socket.
var ErrDaemonRunning = errors.New("a mux daemon is already serving this socket")

// ErrSocketStateUnknown reports that the guard could not tell whether a daemon
// serves the mux socket, so it neither removed the socket nor started.
var ErrSocketStateUnknown = errors.New("mux socket state is unknown")

// SocketState is the guard's verdict on the socket path.
type SocketState int

const (
	SocketAbsent SocketState = iota
	SocketStale
	SocketLive
	SocketUnknown
)

func (state SocketState) String() string {
	switch state {
	case SocketAbsent:
		return "absent"
	case SocketStale:
		return "stale"
	case SocketLive:
		return "live"
	default:
		return "unknown"
	}
}

// SocketGuardError is the typed refusal. errors.Is matches ErrDaemonRunning
// (State live) or ErrSocketStateUnknown (State unknown), and the probe cause.
type SocketGuardError struct {
	Path  string
	State SocketState
	Cause error
}

func (err *SocketGuardError) Error() string {
	switch err.State {
	case SocketLive:
		return fmt.Sprintf("refuse to start: a mux daemon is already serving %s (left untouched)", err.Path)
	default:
		return fmt.Sprintf("refuse to start: cannot tell whether a mux daemon serves %s, so it was not removed: %v", err.Path, err.Cause)
	}
}

func (err *SocketGuardError) Unwrap() []error {
	sentinel := ErrSocketStateUnknown
	if err.State == SocketLive {
		sentinel = ErrDaemonRunning
	}
	if err.Cause == nil {
		return []error{sentinel}
	}
	return []error{sentinel, err.Cause}
}

const (
	socketProbeTimeout = time.Second
	// A refused connect is retried so a transient refusal does not read as stale
	// (macOS answers ECONNREFUSED, not EAGAIN, when a live listener's backlog is full).
	socketProbeAttempts = 3
	socketProbeInterval = 50 * time.Millisecond
	startLockWait       = 10 * time.Second
	startLockPoll       = 25 * time.Millisecond
)

type socketDialer func(path string, timeout time.Duration) (net.Conn, error)

func dialUnixSocket(path string, timeout time.Duration) (net.Conn, error) {
	return net.DialTimeout("unix", path, timeout)
}

// probeSocket classifies path. It never modifies the filesystem.
func probeSocket(path string, dial socketDialer) (SocketState, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return SocketAbsent, nil
	}
	if err != nil {
		return SocketUnknown, fmt.Errorf("inspect mux socket: %w", err)
	}
	if info.Mode()&os.ModeSocket == 0 {
		return SocketUnknown, fmt.Errorf("refuse to replace non-socket at mux path: %s", path)
	}
	for attempt := 1; ; attempt++ {
		connection, err := dial(path, socketProbeTimeout)
		if err == nil {
			_ = connection.Close()
			return SocketLive, nil
		}
		switch {
		case errors.Is(err, syscall.ECONNREFUSED):
			if attempt >= socketProbeAttempts {
				return SocketStale, nil
			}
			time.Sleep(socketProbeInterval)
		case errors.Is(err, syscall.ENOENT):
			// Removed between Lstat and connect (a daemon shutting down).
			return SocketAbsent, nil
		default:
			return SocketUnknown, fmt.Errorf("probe mux socket: %w", err)
		}
	}
}

// StartGuard serializes daemon starts for one socket path. Acquire it before
// any side effect on the mux home, then Listen through it, then Release.
type StartGuard struct {
	home Home
	dial socketDialer
	lock *os.File
	// Unlocked is true when the filesystem does not support flock (for example
	// NFS without a lock manager). The socket probe still runs; only the
	// serialization of concurrent starts is lost.
	Unlocked bool
}

// AcquireStartGuard takes the start lock and refuses when a daemon already
// serves the socket or its state cannot be determined. A stale socket is not
// removed here: Listen re-checks and removes it under the same lock.
func AcquireStartGuard(home Home) (*StartGuard, error) {
	return acquireStartGuard(home, dialUnixSocket)
}

func acquireStartGuard(home Home, dial socketDialer) (*StartGuard, error) {
	guard := &StartGuard{home: home, dial: dial}
	lock, unlocked, err := lockStart(home.SocketPath + ".lock")
	if err != nil {
		return nil, err
	}
	guard.lock, guard.Unlocked = lock, unlocked
	if _, err := guard.check(); err != nil {
		guard.Release()
		return nil, err
	}
	return guard, nil
}

func (guard *StartGuard) check() (SocketState, error) {
	state, err := probeSocket(guard.home.SocketPath, guard.dial)
	switch state {
	case SocketLive:
		return state, &SocketGuardError{Path: guard.home.SocketPath, State: state}
	case SocketUnknown:
		return state, &SocketGuardError{Path: guard.home.SocketPath, State: state, Cause: err}
	}
	return state, nil
}

// Listen re-checks the socket under the lock, removes it only when stale, and
// opens the private listener.
func (guard *StartGuard) Listen() (*Server, error) {
	state, err := guard.check()
	if err != nil {
		return nil, err
	}
	if state == SocketStale {
		if err := os.Remove(guard.home.SocketPath); err != nil && !errors.Is(err, os.ErrNotExist) {
			return nil, fmt.Errorf("remove stale mux socket: %w", err)
		}
	}
	return listenFresh(guard.home)
}

// Release drops the start lock. It is idempotent. The lock file is never
// deleted: removing it would let two starts lock two different files.
func (guard *StartGuard) Release() {
	if guard.lock == nil {
		return
	}
	_ = syscall.Flock(int(guard.lock.Fd()), syscall.LOCK_UN)
	_ = guard.lock.Close()
	guard.lock = nil
}

func lockStart(path string) (*os.File, bool, error) {
	file, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return nil, false, fmt.Errorf("open mux start lock: %w", err)
	}
	deadline := time.Now().Add(startLockWait)
	for {
		err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		switch {
		case err == nil:
			return file, false, nil
		case errors.Is(err, syscall.ENOLCK) || errors.Is(err, syscall.EOPNOTSUPP) || errors.Is(err, syscall.ENOTSUP):
			_ = file.Close()
			return nil, true, nil
		case errors.Is(err, syscall.EWOULDBLOCK) || errors.Is(err, syscall.EINTR):
			if time.Now().After(deadline) {
				_ = file.Close()
				return nil, false, &SocketGuardError{
					Path:  path,
					State: SocketUnknown,
					Cause: fmt.Errorf("another mux daemon start held %s for over %s", path, startLockWait),
				}
			}
			time.Sleep(startLockPoll)
		default:
			_ = file.Close()
			return nil, false, fmt.Errorf("lock mux start: %w", err)
		}
	}
}
