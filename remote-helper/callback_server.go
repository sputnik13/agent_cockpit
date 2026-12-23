package main

// The server's callback lifecycle: configuration, binding a project's listener
// (at handshake for an older client, or on `callback.bind`), unbinding it
// (`callback.unbind`), answering `callback.reply`, and releasing every listener
// when the RPC stream ends (a helper that loses its RPC stream also closes them).
//
// One helper serves every project of its host, so it holds one listener per bound
// project. A socket path is a function of the host and the project (unchanged), so
// two projects never share a path, a pane keeps the path it was started with, and
// unbinding one project unlinks only its own inode.

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"time"
)

// callbackConfig is the host facts and limits the callback service runs with.
// Production uses defaultCallbackConfig; tests substitute their own (short
// deadlines, a private tmp root, a fake peer check).
type callbackConfig struct {
	home          string
	hostname      string
	xdgRuntimeDir string
	// tmpRoot is the parent of the /tmp fallback directory; "" means /tmp.
	tmpRoot string
	uid     int

	// Zero values select the documented defaults.
	maxConnections int
	readDeadline   time.Duration
	writeDeadline  time.Duration
	forwardTimeout time.Duration
	peerAllowed    func(*net.UnixConn) bool
	// rateLimitPerSecond and now configure the helper's burst limiter (defaults:
	// 10 per second, time.Now); tests inject a fake clock.
	rateLimitPerSecond int
	now                func() time.Time
}

func defaultCallbackConfig() callbackConfig {
	home, _ := os.UserHomeDir()
	hostname, _ := os.Hostname()
	return callbackConfig{
		home:          home,
		hostname:      hostname,
		xdgRuntimeDir: os.Getenv("XDG_RUNTIME_DIR"),
		uid:           os.Getuid(),
	}
}

// startCallback binds the project's callback socket and returns the socket path
// and the CLI path to report, or two empty strings when callback is unavailable
// (one log line says why; the helper otherwise works as before). The NEWEST
// listener of a project always wins its path: a previous one of the same project
// is retired after the new one holds it, and retiring it unlinks only its own
// inode. With exclusive (the handshake of an older client, whose helper serves one
// project) every other project's listener is retired as well, as a second
// handshake always did; `callback.bind` leaves the other projects bound.
func (s *server) startCallback(projectID string, exclusive bool) (sock, cli string) {
	disabled := func(reason, detail string, args ...any) (string, string) {
		s.logf("callback disabled project=%s reason=%s detail=%q", projectID, reason, fmt.Sprintf(detail, args...))
		return "", ""
	}
	if s.cliPath == "" {
		return disabled("no-cli", "the cockpit CLI link could not be created")
	}
	location, err := deriveCallbackLocation(callbackLocationOptions{
		projectID:     projectID,
		hostname:      s.cb.hostname,
		home:          s.cb.home,
		xdgRuntimeDir: s.cb.xdgRuntimeDir,
		uid:           s.cb.uid,
		tmpRoot:       s.cb.tmpRoot,
	})
	if err != nil {
		return disabled(pathErrorCode(err), "%v", err)
	}
	if err := preparePrivateDir(location.dir, s.cb.uid); err != nil {
		return disabled(pathErrorCode(err), "%v", err)
	}

	service := newCallbackService(callbackServiceOptions{
		emit:               func(ev Event) error { return s.send(ev) },
		projectID:          projectID,
		forwardTimeout:     s.cb.forwardTimeout,
		nextConnID:         func() uint64 { return s.connSeq.Add(1) },
		rateLimitPerSecond: s.cb.rateLimitPerSecond,
		now:                s.cb.now,
	})
	listener, err := startCallbackListener(callbackListenerOptions{
		socketPath:     location.socketPath,
		maxConnections: s.cb.maxConnections,
		readDeadline:   s.cb.readDeadline,
		writeDeadline:  s.cb.writeDeadline,
		handle:         service.handleRequest,
		peerAllowed:    s.cb.peerAllowed,
		logf:           s.logf,
	})
	if err != nil {
		return disabled("bind-failed", "%v", err)
	}
	service.listener = listener

	s.cbMu.Lock()
	var retired []*callbackService
	if exclusive {
		for id, previous := range s.callbacks {
			retired = append(retired, previous)
			delete(s.callbacks, id)
		}
	} else if previous := s.callbacks[projectID]; previous != nil {
		retired = append(retired, previous)
	}
	if s.callbacks == nil {
		s.callbacks = make(map[string]*callbackService)
	}
	s.callbacks[projectID] = service
	s.cbMu.Unlock()
	for _, previous := range retired {
		// An older listener releases its path and answers its pending requests at
		// once; draining its connections must not hold this request (the worker).
		previous.retire()
	}
	s.logf("callback listening project=%s path=%q fallback=%t", projectID, location.socketPath, location.fallback)
	return location.socketPath, s.cliPath
}

// callbackProjectParams is the params object of `callback.bind` and `callback.unbind`.
type callbackProjectParams struct {
	ProjectID string `json:"projectId"`
}

func decodeCallbackProject(method string, raw json.RawMessage) (string, error) {
	var p callbackProjectParams
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &p); err != nil {
			return "", fmt.Errorf("%s: decode params: %w", method, err)
		}
	}
	if p.ProjectID == "" {
		return "", fmt.Errorf("%s: projectId is required", method)
	}
	return p.ProjectID, nil
}

// handleCallbackBind is `callback.bind {projectId}`: bind (or re-bind) one
// project's callback socket on this helper, leaving every other project's bound.
// The result has the handshake's shape for the callback fields: both empty (and
// omitted) when callback is unavailable, which never fails the call.
func (s *server) handleCallbackBind(raw json.RawMessage) (interface{}, error) {
	projectID, err := decodeCallbackProject("callback.bind", raw)
	if err != nil {
		return nil, err
	}
	sock, cli := s.startCallback(projectID, false)
	return CallbackBindResult{CallbackSock: sock, CLIPath: cli}, nil
}

// handleCallbackUnbind is `callback.unbind {projectId}`: retire that project's
// listener (its own inode is unlinked, its pending requests answered
// not-connected) and nothing else. unbound=false means it was not bound.
func (s *server) handleCallbackUnbind(raw json.RawMessage) (interface{}, error) {
	projectID, err := decodeCallbackProject("callback.unbind", raw)
	if err != nil {
		return nil, err
	}
	s.cbMu.Lock()
	service := s.callbacks[projectID]
	delete(s.callbacks, projectID)
	s.cbMu.Unlock()
	if service != nil {
		service.retire()
		s.logf("callback unbound project=%s", projectID)
	}
	return map[string]any{"unbound": service != nil}, nil
}

func pathErrorCode(err error) string {
	var pathErr *callbackPathError
	if errors.As(err, &pathErr) {
		return string(pathErr.code)
	}
	return "path-error"
}

// closeCallback releases every live callback service. Idempotent.
func (s *server) closeCallback() {
	s.cbMu.Lock()
	services := s.callbacks
	s.callbacks = nil
	s.cbMu.Unlock()
	for _, service := range services {
		service.close()
	}
}

// handleCallbackReply is the `callback.reply` RPC: main's answer to a forwarded
// `callback` event. The reader answers it inline, so it must not wait on anything.
// delivered=false means nobody was waiting (the request already timed out, the
// connection went away, or the helper has no listener): not an error.
func (s *server) handleCallbackReply(raw json.RawMessage) (interface{}, error) {
	var p struct {
		ConnID *uint64         `json:"connId"`
		Reply  json.RawMessage `json:"reply"`
	}
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, fmt.Errorf("callback.reply: decode params: %w", err)
	}
	if p.ConnID == nil {
		return nil, fmt.Errorf("callback.reply: connId is required")
	}
	if len(p.Reply) == 0 {
		return nil, fmt.Errorf("callback.reply: reply is required")
	}
	// Correlation ids are server-wide, so at most one service is waiting on it.
	s.cbMu.Lock()
	services := make([]*callbackService, 0, len(s.callbacks))
	for _, service := range s.callbacks {
		services = append(services, service)
	}
	s.cbMu.Unlock()
	delivered := false
	for _, service := range services {
		if service.deliverReply(*p.ConnID, p.Reply) {
			delivered = true
			break
		}
	}
	return map[string]any{"delivered": delivered}, nil
}
