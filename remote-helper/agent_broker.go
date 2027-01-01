package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

// A broker owns one harness binary's stdin and stdout for the binary's life. The
// per-connection helper must not: its exit is EOF to the binary, which then exits.
// So the broker is its own session (setsid), keeps serving after a host or the app
// goes away, and a bridge attaches to it from a sequence number.

const (
	brokerSocketName = "broker.sock"
	brokerKeyName    = "key"
	brokerMetaName   = "meta.json"
	brokerRingName   = "frames"
	brokerLogName    = "stderr.log"
	defaultRingBytes = 8 << 20
	defaultIdle      = 30 * time.Minute
	stopGrace        = 2 * time.Second
	maxFrameBytes    = 16 << 20
	writeTimeout     = 30 * time.Second
	firstLineTimeout = 10 * time.Second
	maxSocketPath    = 100 // sun_path is 104 on macOS and 108 on Linux
	// acpOpenPromptMaxIdle bounds how long an agy broker with no client attached may hold an open
	// prompt with no output: agy writes nothing while a command runs, so an open prompt counts as
	// activity, up to this. Then the prompt is cancelled and the broker stopped.
	acpOpenPromptMaxIdle = 24 * time.Hour
	// stopRecordSuffix names the file a broker leaves in its root when its stop had to SIGKILL the
	// binary (agy only): a command agy was running may then be left alive, in a session of its own.
	stopRecordSuffix = ".killed.json"
	stopRecordKeep   = 7 * 24 * time.Hour
)

var brokerIDRE = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

type brokerConfig struct {
	Dir          string // the broker's own directory, created here (it must not exist); its parent must be a private directory
	Spec         agentSpec
	Binary       string // the resolved harness binary; never taken from the host
	BinaryReal   string // grok: the binary's real path, recorded in the meta ("" for the others)
	Env          []string
	RingMax      int
	Idle         time.Duration // reap an unattached, quiet broker after this long
	NoIdle       bool          // never reap for being idle (the files are still kept fresh)
	StopWait     time.Duration
	MaxInputLine int // one input line from a client; default maxInputLine
	// agy: how long an unattached broker may hold an open prompt with no output (default
	// acpOpenPromptMaxIdle, never shorter than Idle).
	OpenPromptMaxIdle time.Duration
}

type brokerMeta struct {
	ID            string             `json:"id"`
	Pid           int                `json:"pid"`
	Child         int                `json:"child"`
	Harness       string             `json:"harness"`
	ProjectID     string             `json:"projectId"`
	ProjectRoot   string             `json:"projectRoot"`
	SessionID     string             `json:"sessionId"`
	ProfileHash   string             `json:"profileHash"`
	LaunchProfile *launchProfileHome `json:"launchProfile,omitempty"`
	Title         string             `json:"title,omitempty"`
	TrustKeys     []string           `json:"trustKeys,omitempty"`
	TrustLevel    string             `json:"trustLevel,omitempty"`
	AllowBypass   bool               `json:"allowBypass,omitempty"`
	DataDir       string             `json:"dataDir,omitempty"` // agy: its data directory on this host, for the environment it started with
	Binary        string             `json:"binary,omitempty"`  // grok: the real path of the binary it started (a self-update shows as a change)
	StartedAt     time.Time          `json:"startedAt"`
}

type broker struct {
	cfg      brokerConfig
	key      string
	cmd      *exec.Cmd
	in       *os.File // the write end of the binary's stdin; only inWriter writes to it
	inq      chan []byte
	queued   atomic.Int64 // bytes in inq and in the line being written
	ring     *frameRing
	ln       net.Listener
	proto    *codexProto // nil: the stream passes through untouched (Claude, Pi)
	acp      *acpProto   // agy: the ACP proxy (proto is then nil)
	piDirect bool        // Pi: command answers go to the attached view only, never to the ring
	metaPath string
	metaMu   sync.Mutex // guards meta and its file
	meta     brokerMeta

	mu       sync.Mutex
	current  net.Conn // the attached client; a newer attach replaces it
	curID    uint64   // the current attach's number, 0 when none
	curOut   chan directMsg
	attachN  uint64
	exited   bool // the binary has ended and its output has been read
	reaped   bool // the leader has been waited for: its group id is no longer ours
	stopping bool // stop has begun: no client line reaches the binary any more
	// stopReason is why the broker stops by itself, recorded for a later view (grok's bound); "" for
	// every other stop.
	stopReason string
	code       int
	activity   time.Time
	// leftAt is when the last view detached (the start, before any view): grok's hard bound (OQ13)
	// counts from it, never from grok's output, which a running subagent keeps writing.
	leftAt   time.Time
	stopped  chan struct{}
	finished chan struct{} // closed once the binary is gone and the directory removed
	stopOnce sync.Once
	done     chan struct{} // the child has been reaped
}

// openPrivate creates a new file that must not exist and is never reached through a symlink.
func openPrivate(path string, flag int) (*os.File, error) {
	return os.OpenFile(path, flag|os.O_CREATE|os.O_EXCL|syscall.O_NOFOLLOW, 0o600)
}

func startBroker(cfg brokerConfig) (b *broker, err error) {
	if cfg.RingMax <= 0 {
		cfg.RingMax = defaultRingBytes
	}
	if cfg.Idle <= 0 {
		cfg.Idle = defaultIdle
	}
	if cfg.StopWait <= 0 {
		cfg.StopWait = stopGrace
	}
	if cfg.MaxInputLine <= 0 {
		cfg.MaxInputLine = maxInputLine
	}
	if cfg.OpenPromptMaxIdle <= 0 {
		cfg.OpenPromptMaxIdle = acpOpenPromptMaxIdle
	}
	cfg.OpenPromptMaxIdle = max(cfg.OpenPromptMaxIdle, cfg.Idle)
	if !brokerIDRE.MatchString(filepath.Base(cfg.Dir)) {
		return nil, fmt.Errorf("broker id is not valid")
	}
	if len(filepath.Join(cfg.Dir, brokerSocketName)) > maxSocketPath {
		return nil, fmt.Errorf("broker socket path is too long")
	}
	// Not MkdirAll: the directory must be new, so a broker can never adopt, chmod or
	// later delete a directory it did not create.
	if err := os.Mkdir(cfg.Dir, 0o700); err != nil {
		return nil, err
	}
	var child *exec.Cmd
	var ln net.Listener
	defer func() {
		if err != nil {
			if child != nil && child.Process != nil {
				_ = syscall.Kill(-child.Process.Pid, syscall.SIGKILL)
				_ = child.Wait()
			}
			if ln != nil {
				ln.Close()
			}
			_ = os.RemoveAll(cfg.Dir)
		}
	}()

	keyRaw := make([]byte, 24)
	if _, err = rand.Read(keyRaw); err != nil {
		return nil, err
	}
	b = &broker{cfg: cfg, key: hex.EncodeToString(keyRaw), activity: time.Now(), leftAt: time.Now(), stopped: make(chan struct{}), finished: make(chan struct{}), done: make(chan struct{}), inq: make(chan []byte, 64)}
	switch cfg.Spec.Harness {
	case "codex":
		b.proto = newCodexProto()
	case "claude":
		// The stream passes through untouched.
	case "pi":
		// Pi's answer to get_state holds its model object (an endpoint URL, maybe request
		// headers): answers are never stored, only handed to the view that is attached.
		b.piDirect = true
	case "agy":
		b.acp = newAcpProto(cfg.Spec, agyDataDir(cfg.Env))
	case "grok":
		// The ACP proxy with grok's row (acpGrokTable): the table decides what passes, and grok's
		// own bookkeeping (background work, child sessions, turns grok starts by itself).
		b.acp = newAcpProto(cfg.Spec, "")
	default:
		return nil, fmt.Errorf("agent spec: harness %q is not supported", cfg.Spec.Harness)
	}
	argv, err := brokerArgv(cfg.Spec)
	if err != nil {
		return nil, err
	}
	kf, err := openPrivate(filepath.Join(cfg.Dir, brokerKeyName), os.O_WRONLY)
	if err != nil {
		return nil, err
	}
	_, err = kf.WriteString(b.key)
	kf.Close()
	if err != nil {
		return nil, err
	}
	rf, err := openPrivate(filepath.Join(cfg.Dir, brokerRingName), os.O_RDWR)
	if err != nil {
		return nil, err
	}
	b.ring = newFrameRingFile(rf, filepath.Join(cfg.Dir, brokerRingName), cfg.RingMax)
	logf, err := openPrivate(filepath.Join(cfg.Dir, brokerLogName), os.O_WRONLY|os.O_APPEND)
	if err != nil {
		return nil, err
	}

	// Listen before the binary starts: a failure here leaves no process behind.
	if ln, err = net.Listen("unix", filepath.Join(cfg.Dir, brokerSocketName)); err != nil {
		logf.Close()
		return nil, err
	}
	b.ln = ln

	cmd := exec.Command(cfg.Binary, argv...)
	cmd.Dir = cfg.Spec.Dir
	cmd.Env = cfg.Env
	cmd.Stderr = logf
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	// An explicit stdin pipe, written by one goroutine from a bounded queue: a binary
	// that stops reading can then block only that goroutine, never a client's relay.
	ir, iw, err := os.Pipe()
	if err != nil {
		logf.Close()
		return nil, err
	}
	cmd.Stdin = ir
	// An explicit pipe: with cmd.StdoutPipe, Wait closes the read end and can drop
	// the binary's last frames before the pump has read them.
	pr, pw, err := os.Pipe()
	if err != nil {
		logf.Close()
		return nil, err
	}
	cmd.Stdout = pw
	if err = cmd.Start(); err != nil {
		logf.Close()
		pr.Close()
		pw.Close()
		ir.Close()
		iw.Close()
		return nil, fmt.Errorf("start %s: %w", cfg.Spec.Harness, err)
	}
	child = cmd
	pw.Close() // the child holds the write end now
	ir.Close()
	b.cmd, b.in = cmd, iw
	go b.inWriter()

	meta := brokerMeta{
		ID: filepath.Base(cfg.Dir), Pid: os.Getpid(), Child: cmd.Process.Pid, Harness: cfg.Spec.Harness,
		ProjectID: cfg.Spec.ProjectID, ProjectRoot: cfg.Spec.ProjectRoot, SessionID: cfg.Spec.SessionID,
		ProfileHash: cfg.Spec.brokerNamespace(), LaunchProfile: cfg.Spec.LaunchProfile, Title: cfg.Spec.Title, TrustKeys: cfg.Spec.TrustKeys, TrustLevel: cfg.Spec.TrustLevel, AllowBypass: cfg.Spec.AllowBypass, StartedAt: time.Now().UTC(),
	}
	if b.acp != nil {
		meta.DataDir = b.acp.dataDir
	}
	if cfg.Spec.Harness == "grok" {
		meta.Binary = cfg.BinaryReal
	}
	b.meta, b.metaPath = meta, filepath.Join(cfg.Dir, brokerMetaName)
	if err = writeMeta(filepath.Join(cfg.Dir, brokerMetaName), meta); err != nil {
		logf.Close()
		pr.Close()
		return nil, err
	}

	pumped := make(chan struct{})
	go func() { b.pump(pr); pr.Close(); close(pumped) }()
	go func() {
		err := cmd.Wait()
		logf.Close()
		// Whatever the binary left running (MCP servers, hooks) ends with it, signalled
		// now, and from here on nothing signals the group again: its id may be reused.
		b.mu.Lock()
		b.reaped = true
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		b.mu.Unlock()
		// Let the pump read what the binary wrote before the exit is reported; a
		// descendant that still holds the pipe must not hold the exit back for long.
		select {
		case <-pumped:
		case <-time.After(time.Second):
		}
		if b.acp != nil { // whatever still waited for agy's answer is ended by the proxy
			b.mu.Lock()
			for _, d := range b.acp.agyExited(b.ring) {
				b.sendDirectLocked(d)
			}
			b.mu.Unlock()
		}
		if b.piDirect || b.acp != nil { // Pi and agy say why they could not run on stderr only
			if line := firstStderrLine(filepath.Join(cfg.Dir, brokerLogName)); line != "" {
				frame, _ := json.Marshal(struct {
					Type   string `json:"type"`
					Stderr string `json:"stderr"`
				}{"broker_exit", line})
				_, _ = b.ring.append(frame)
			}
		}
		b.mu.Lock()
		b.exited = true
		b.code = exitStatus(err)
		b.activity = time.Now()
		b.mu.Unlock()
		close(b.done)
		b.wake()
	}()
	go b.accept()
	go b.reap()
	child = nil // started: the deferred cleanup must not undo it
	return b, nil
}

func writeMeta(path string, m brokerMeta) error {
	f, err := openPrivate(path, os.O_WRONLY)
	if err != nil {
		return err
	}
	defer f.Close()
	return json.NewEncoder(f).Encode(m)
}

func exitStatus(err error) int {
	if err == nil {
		return 0
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode()
	}
	return -1
}

// pump turns the binary's stdout into whole frames, one per line. A line over
// maxFrameBytes is dropped and replaced by one typed error frame, so a binary that
// never writes a newline cannot grow the broker without bound.
func (b *broker) pump(out io.Reader) {
	r := bufio.NewReaderSize(out, 64<<10)
	var line, prefix, tail []byte
	oversize := false
	for {
		chunk, err := r.ReadSlice('\n')
		if oversize {
			tail = keepTail(tail, chunk)
		} else {
			if len(line)+len(chunk) > maxFrameBytes+1 { // the newline is not part of the frame
				// Keep the start and the end: either may name the request (agy writes `id` last).
				prefix = append(prefix[:0], line[:min(len(line), 64<<10)]...)
				oversize, line = true, line[:0]
				tail = keepTail(tail[:0], chunk)
			} else {
				line = append(line, chunk...)
			}
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		if err == nil || (err == io.EOF && (len(line) > 0 || oversize)) {
			switch {
			case oversize:
				var directs []directMsg
				var toServer [][]byte
				switch {
				case b.proto != nil:
					directs = b.proto.failOversize(prefix, b.ring)
				case b.acp != nil:
					directs, toServer = b.acp.failOversize(prefix, tail, b.ring)
				}
				if len(directs) == 0 {
					_, _ = b.ring.append([]byte(`{"type":"broker_error","error":"frame too large"}`))
				}
				b.mu.Lock()
				for _, d := range directs {
					b.sendDirectLocked(d)
				}
				for _, l := range toServer { // agy's own request, declined: nobody can be shown it
					b.enqueueLocked(l)
				}
				b.mu.Unlock()
			default:
				if n := len(line); n > 0 && line[n-1] == '\n' {
					line = line[:n-1]
				}
				if len(line) > 0 {
					b.serverLine(line)
				}
			}
			b.touch()
			line, tail, oversize = line[:0], tail[:0], false
			if cap(line) > 1<<20 {
				line = nil
			}
		}
		if err != nil {
			return
		}
	}
}

// oversizeTailBytes is how much of an oversized line's end the pump keeps.
const oversizeTailBytes = 1024

// keepTail appends chunk to tail and keeps only its last oversizeTailBytes.
func keepTail(tail, chunk []byte) []byte {
	tail = append(tail, chunk...)
	if n := len(tail); n > 4*oversizeTailBytes {
		copy(tail, tail[n-oversizeTailBytes:])
		tail = tail[:oversizeTailBytes]
	}
	return tail
}

// serverLine takes one whole line the binary wrote.
func (b *broker) serverLine(line []byte) {
	if b.piDirect && isPiResponse(line) {
		b.mu.Lock()
		b.sendDirectLocked(directMsg{attach: b.curID, after: b.ring.nextSeq() - 1, line: append([]byte(nil), line...)})
		b.mu.Unlock()
		return
	}
	if b.acp != nil {
		// Under broker.mu: whether a view is attached decides what happens to a request agy raises
		// outside a prompt, and a decline goes into the same queue as the views' lines.
		b.mu.Lock()
		directs, toServer := b.acp.fromServer(line, b.ring, b.curID)
		for _, d := range directs {
			b.sendDirectLocked(d)
		}
		for _, l := range toServer {
			b.enqueueLocked(l)
		}
		b.mu.Unlock()
		return
	}
	if b.proto == nil {
		_, _ = b.ring.append(line)
		return
	}
	for _, d := range b.proto.fromServer(line, b.ring) {
		b.mu.Lock()
		b.sendDirectLocked(d)
		b.mu.Unlock()
	}
}

// sendDirectLocked queues a line for one attach, if it is still the current one. A
// client that cannot keep up with its own responses is dropped: it reattaches.
func (b *broker) sendDirectLocked(d directMsg) {
	if d.attach == 0 || b.curID != d.attach || b.curOut == nil {
		return
	}
	select {
	case b.curOut <- d:
	default:
		if b.current != nil {
			_ = b.current.Close()
		}
	}
}

// enqueueLocked queues a line the broker itself writes to the binary (agy: a declined request, a
// cancel before a stop) when there is room; a binary that is not reading gets nothing more.
// Holds b.mu, the only lock that enqueues.
func (b *broker) enqueueLocked(line []byte) bool {
	if b.exited || len(b.inq) >= cap(b.inq) || b.queued.Load()+int64(len(line)) > maxQueuedBytes {
		return false
	}
	b.inq <- line
	b.queued.Add(int64(len(line)))
	return true
}

func (b *broker) touch() {
	b.mu.Lock()
	b.activity = time.Now()
	b.mu.Unlock()
}

// wake lets an attached writer notice the exit.
func (b *broker) wake() {
	b.ring.mu.Lock()
	close(b.ring.notify)
	b.ring.notify = make(chan struct{})
	b.ring.mu.Unlock()
}

func (b *broker) accept() {
	for {
		conn, err := b.ln.Accept()
		if err != nil {
			return
		}
		go b.serve(conn)
	}
}

type brokerRequest struct {
	Op        string `json:"op"`
	Key       string `json:"key"`
	From      uint64 `json:"from"`
	SessionID string `json:"sessionId"`
	StartedAt string `json:"startedAt,omitempty"`
}

type brokerReply struct {
	OK       bool   `json:"ok"`
	Error    string `json:"error,omitempty"`
	Gap      bool   `json:"gap,omitempty"`
	FirstSeq uint64 `json:"firstSeq,omitempty"`
	NextSeq  uint64 `json:"nextSeq,omitempty"`
	Exited   bool   `json:"exited,omitempty"`
	Attached bool   `json:"attached,omitempty"`
	ExitCode int    `json:"exitCode,omitempty"`
}

func (b *broker) serve(conn net.Conn) {
	defer conn.Close()
	r := bufio.NewReaderSize(conn, 64<<10)
	_ = conn.SetReadDeadline(time.Now().Add(firstLineTimeout))
	first, err := r.ReadSlice('\n') // a first line over the buffer is refused
	if err != nil {
		return
	}
	_ = conn.SetReadDeadline(time.Time{})
	var req brokerRequest
	if json.Unmarshal(first, &req) != nil || subtle.ConstantTimeCompare([]byte(req.Key), []byte(b.key)) != 1 {
		writeReply(conn, brokerReply{Error: "unauthorized"})
		return
	}
	switch req.Op {
	case "stop":
		writeReply(conn, brokerReply{OK: true})
		b.stop()
	case "status":
		writeReply(conn, b.status())
	case "session":
		writeReply(conn, b.setSession(req.SessionID, req.StartedAt))
	case "attach":
		b.attach(conn, r, req.From)
	default:
		writeReply(conn, brokerReply{Error: "unknown op"})
	}
}

// setSession records the harness's own session id (Codex only learns its thread id once the
// thread exists) so a later attach, by any process, can resume it. The file is replaced, never
// rewritten in place, so a reader never sees half of it.
func (b *broker) setSession(id string, startedAt ...string) brokerReply {
	if err := b.verifyLaunchProfile(); err != nil {
		return brokerReply{Error: err.Error()}
	}
	if !agentSessionIDRE.MatchString(id) {
		return brokerReply{Error: "session id is not valid"}
	}
	// agy: only the session the process holds, which only agy's answer to session/new names (or
	// the launch named), may be recorded; the metadata is what the single-writer lookup reads.
	if b.acp != nil && (!agySessionIDRE.MatchString(id) || id != b.acp.boundSession()) {
		return brokerReply{Error: "session id is not the session this broker holds"}
	}
	b.metaMu.Lock()
	defer b.metaMu.Unlock()
	select {
	case <-b.stopped: // the directory is being removed: nothing may be written into it
		return brokerReply{Error: "the broker is stopping"}
	default:
	}
	m := b.meta
	if len(startedAt) > 0 && startedAt[0] != "" && m.StartedAt.Format(time.RFC3339Nano) != startedAt[0] {
		return brokerReply{Error: "the broker was replaced"}
	}
	m.SessionID = id
	if err := writePrivateJSON(b.metaPath, m); err != nil {
		return brokerReply{Error: "could not record the session id"}
	}
	b.meta = m
	return brokerReply{OK: true}
}

func (b *broker) verifyLaunchProfile() error {
	if b.cfg.Spec.LaunchProfile != nil {
		return verifyLaunchProfileHome(*b.cfg.Spec.LaunchProfile)
	}
	return nil
}

func writeReply(w net.Conn, rep brokerReply) {
	raw, _ := json.Marshal(rep)
	_ = w.SetWriteDeadline(time.Now().Add(writeTimeout))
	_, _ = w.Write(append(raw, '\n'))
}

func (b *broker) status() brokerReply {
	b.mu.Lock()
	defer b.mu.Unlock()
	return brokerReply{OK: true, NextSeq: b.ring.nextSeq(), Exited: b.exited, ExitCode: b.code, Attached: b.current != nil}
}

// inWriter is the only writer to the binary's stdin, so lines never interleave and a
// binary that stops reading blocks this goroutine alone.
func (b *broker) inWriter() {
	for {
		select {
		case line := <-b.inq:
			_, _ = b.in.Write(line)
			b.queued.Add(-int64(len(line)))
		case <-b.stopped:
			return
		}
	}
}

// readInputLine reads one line up to max bytes, or reports an error (and the client is
// dropped), so a stream with no newline cannot grow the broker without bound.
func readInputLine(r *bufio.Reader, max int) ([]byte, error) {
	var line []byte
	for {
		chunk, err := r.ReadSlice('\n')
		if len(line)+len(chunk) > max {
			return nil, fmt.Errorf("input line too long")
		}
		line = append(line, chunk...)
		if err == bufio.ErrBufferFull {
			continue
		}
		return line, err
	}
}

// attachExitHook lets a test run code between reading the exit state and taking the
// ring snapshot, the window in which an exit used to be missed. Nil in production.
var attachExitHook func(b *broker, cursor uint64)

const (
	maxInputLine   = 64 << 20
	maxQueuedBytes = 64 << 20 // all lines waiting for the binary to read them
)

// attach serves one client at a time: frames newer than from, then live frames,
// while every complete line the client writes goes to the binary's stdin. A newer
// authenticated attach replaces the current client, so a stale connection (a bridge
// whose channel dropped silently) can never lock the session out; an attach that is
// refused changes nothing. A client going away never closes the binary's stdin.
func (b *broker) attach(conn net.Conn, r *bufio.Reader, from uint64) {
	if err := b.verifyLaunchProfile(); err != nil {
		writeReply(conn, brokerReply{Error: err.Error()})
		return
	}
	if next := b.ring.nextSeq(); from >= next {
		writeReply(conn, brokerReply{Error: fmt.Sprintf("from %d is ahead of the broker (next %d)", from, next)})
		return
	}
	_, gap, first, _, err := b.ring.since(from)
	if err != nil {
		writeReply(conn, brokerReply{Error: err.Error()})
		return
	}
	b.mu.Lock()
	if prev := b.current; prev != nil {
		_ = prev.Close()
	}
	b.current = conn
	b.attachN++
	attachID := b.attachN
	out := make(chan directMsg, 256)
	b.curID, b.curOut = attachID, out
	b.mu.Unlock()
	defer func() {
		b.mu.Lock()
		if b.current == conn {
			b.current = nil
			b.curID, b.curOut = 0, nil
			b.activity = time.Now()
			b.leftAt = b.activity
		}
		if b.acp != nil { // what agy asked outside a prompt was shown to this view alone
			for _, l := range b.acp.detached(attachID) {
				b.enqueueLocked(l)
			}
		}
		b.mu.Unlock()
	}()
	st := b.status()
	st.Gap, st.FirstSeq = gap, first
	writeReply(conn, st)

	closed := make(chan struct{})
	var dropped atomic.Bool
	go func() {
		defer close(closed)
		for {
			line, err := readInputLine(r, b.cfg.MaxInputLine)
			// Only a whole line goes on: a fragment from a dropped client would
			// otherwise be glued onto the next client's first message.
			if err != nil {
				return
			}
			if err := b.verifyLaunchProfile(); err != nil {
				return
			}
			// Replaced-or-not and the enqueue are one step, so a replaced client's line
			// can never land after the new client's first ones.
			b.mu.Lock()
			if b.exited || b.stopping || b.current != conn {
				b.mu.Unlock()
				continue
			}
			// Room first (a rewritten line is a few bytes longer), so a protocol step is
			// never taken for a line that then cannot be queued.
			full := len(b.inq) >= cap(b.inq) || b.queued.Load()+int64(len(line))+64 > maxQueuedBytes
			if !full {
				var replies []directMsg
				switch {
				case b.proto != nil:
					line, replies = b.proto.fromClient(attachID, line, b.ring)
				case b.acp != nil:
					line, replies = b.acp.fromClient(attachID, line, b.ring)
				}
				for _, d := range replies {
					b.sendDirectLocked(d)
				}
				if line != nil {
					b.inq <- line // cannot block: room was checked and only this lock enqueues
					b.queued.Add(int64(len(line)))
				}
			}
			b.mu.Unlock()
			if full { // the binary is not reading: drop the client, and say so
				dropped.Store(true)
				return
			}
		}
	}()

	w := bufio.NewWriterSize(conn, 64<<10)
	flush := func() error {
		_ = conn.SetWriteDeadline(time.Now().Add(writeTimeout))
		return w.Flush()
	}
	cursor := from
	if gap {
		cursor = first - 1
		fmt.Fprintf(w, "gap %d\n", first)
	}
	var directs []directMsg
	if b.acp != nil {
		// agy: the session state first, before any frame, on every attach. A view takes whether a
		// turn runs from it; the frames after its asOf only update it.
		fmt.Fprintf(w, "0 %s\n", b.acp.stateLine(attachID, b.ring))
	}
	switch { // approvals the client was shown before and has not answered
	// Straight into this writer's own list: the bounded channel is for lines other
	// goroutines produce, and 256 approvals must not crowd out a response.
	case b.proto != nil:
		directs = append(directs, b.proto.replay(attachID, 0, cursor)...)
	case b.acp != nil:
		directs = append(directs, b.acp.replay(attachID, 0, cursor)...)
	}
	exitSent := false
	for {
		// Read the exit state first: once the binary is reported exited its output has
		// been read, so an empty snapshot taken afterwards really is the end.
		// The wake channel is taken before the exit state is read, so an exit in between
		// still wakes this loop instead of being missed.
		wait := b.ring.notifyChan()
		b.mu.Lock()
		exited, code := b.exited, b.code
		b.mu.Unlock()
		if h := attachExitHook; h != nil {
			h(b, cursor)
		}
		frames, gapNow, firstNow, _, err := b.ring.since(cursor)
		if err != nil {
			return
		}
		if gapNow { // a slow client fell behind eviction
			fmt.Fprintf(w, "gap %d\n", firstNow)
			switch { // an approval among the lost frames is still waiting
			case b.proto != nil:
				directs = append(directs, b.proto.replay(attachID, cursor, firstNow-1)...)
			case b.acp != nil:
				// The frames that said a turn started or the session was ready may be among the
				// lost ones: the state again, then the waiting requests.
				fmt.Fprintf(w, "0 %s\n", b.acp.stateLine(attachID, b.ring))
				directs = append(directs, b.acp.replay(attachID, cursor, firstNow-1)...)
			}
		}
	drain:
		for {
			select {
			case d := <-out:
				directs = append(directs, d)
			default:
				break drain
			}
		}
		// A direct line keeps its place among the frames it was produced between.
		writeDirects := func(upTo uint64) {
			n := 0
			for _, d := range directs {
				if d.after < upTo {
					fmt.Fprintf(w, "0 %s\n", d.line)
				} else {
					directs[n] = d
					n++
				}
			}
			directs = directs[:n]
		}
		for _, f := range frames {
			writeDirects(f.Seq)
			fmt.Fprintf(w, "%d ", f.Seq)
			w.Write(f.Line)
			w.WriteByte('\n')
			cursor = f.Seq
		}
		writeDirects(cursor + 1)
		if exited && len(frames) == 0 && !exitSent {
			fmt.Fprintf(w, "exit %d\n", code)
			exitSent = true
		}
		if err := flush(); err != nil {
			return
		}
		if len(frames) > 0 { // there may be more, and an exit that is not announced yet
			continue
		}
		select {
		case <-wait:
		case d := <-out:
			directs = append(directs, d)
		case <-closed:
			if dropped.Load() {
				fmt.Fprint(w, "error input-full\n")
				_ = flush()
			}
			return
		case <-b.stopped:
			return
		}
	}
}

// reap stops a broker nobody is attached to and nothing has written to for Idle, unless it
// was started never to be (NoIdle). Either way it keeps the broker's files fresh, so the tick
// is never slower than the default's.
func (b *broker) reap() {
	tick := time.NewTicker(min(b.cfg.Idle, defaultIdle) / 4)
	defer tick.Stop()
	for {
		select {
		case <-b.stopped:
			return
		case <-tick.C:
			// Cleaners of /tmp delete old regular files; a live broker keeps its own fresh.
			now := time.Now()
			for _, n := range []string{brokerKeyName, brokerMetaName, brokerSocketName} {
				_ = os.Chtimes(filepath.Join(b.cfg.Dir, n), now, now)
			}
			b.mu.Lock()
			quiet := time.Since(b.activity)
			idle := !b.cfg.NoIdle && b.current == nil && quiet >= b.cfg.Idle
			if b.cfg.Spec.Harness == "grok" {
				// grok (OQ13): with no view the broker keeps grok, and its background work, for the
				// idle period after the last view left, and no longer. The bound is hard: it counts
				// from the detach, never from grok's output (a subagent writing every second would
				// otherwise keep it alive for ever). An empty set ends it at the same moment, since
				// the set became empty no earlier than the view left. stop sends Stop all first, and
				// a stop with work still running records why.
				idle = !b.cfg.NoIdle && b.current == nil && time.Since(b.leftAt) >= b.cfg.Idle
				if idle && b.acp != nil && b.acp.busy() {
					b.stopReason = stopReasonBackgroundBound
				}
			} else if idle && b.acp != nil && b.acp.busy() {
				// agy writes nothing while a command runs: an open prompt is activity, up to the
				// separate bound. stop then cancels the prompt before it ends the binary.
				idle = quiet >= b.cfg.OpenPromptMaxIdle
			}
			b.mu.Unlock()
			if idle {
				b.stop()
				return
			}
		}
	}
}

// stop ends the binary's process group, then removes the broker's directory, which
// this process created. The group is signalled only while the leader has not been
// waited for: after that its id may belong to someone else.
func (b *broker) stop() {
	b.stopOnce.Do(func() {
		if b.acp != nil {
			b.cancelOpenPrompts()
		}
		close(b.stopped)
		b.ln.Close()
		pid := b.cmd.Process.Pid
		b.mu.Lock()
		if b.current != nil {
			_ = b.current.Close()
		}
		if !b.reaped && pid > 0 {
			_ = syscall.Kill(-pid, syscall.SIGTERM)
		}
		b.mu.Unlock()
		killed := false
		select {
		case <-b.done:
		case <-time.After(b.cfg.StopWait):
			b.mu.Lock()
			killed = !b.reaped && pid > 0
			if killed {
				_ = syscall.Kill(-pid, syscall.SIGKILL)
			}
			b.mu.Unlock()
			<-b.done
		}
		b.mu.Lock()
		reason := b.stopReason
		b.mu.Unlock()
		// A stop that had to SIGKILL the binary, and grok stopped at its bound with background work
		// running, are told by a record.
		if b.acp != nil && (killed || reason != "") {
			b.recordStop(killed, reason)
		}
		b.in.Close()
		b.ring.close()
		b.metaMu.Lock() // no session-id write can land in the directory while it is removed
		_ = os.RemoveAll(b.cfg.Dir)
		b.metaMu.Unlock()
		close(b.finished)
	})
}

func (b *broker) wait() { <-b.finished }

// cancelOpenPrompts is agy's first step of every stop: with a prompt open, no client line reaches
// agy any more, session/cancel goes to it, and the stop waits, bounded by the stop wait, for the
// prompts' answers. A command agy runs then ends with the turn, before agy is signalled; a SIGKILL
// would leave it running in a session of its own.
func (b *broker) cancelOpenPrompts() {
	b.mu.Lock()
	b.stopping = true
	if b.current != nil {
		_ = b.current.Close()
	}
	sent := false
	for _, l := range b.acp.cancelLines() {
		sent = b.enqueueLocked(l) || sent
	}
	b.mu.Unlock()
	if !sent {
		return
	}
	deadline := time.Now().Add(b.cfg.StopWait)
	for b.acp.stopPending() && time.Now().Before(deadline) {
		select {
		case <-b.done:
			return
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// stopRecord is what a broker leaves in its root when its stop had to SIGKILL the binary; agent-list
// reports it (stopRecords) and agent-collect removes it after stopRecordKeep.
type stopRecord struct {
	ID          string `json:"id"`
	Harness     string `json:"harness"`
	ProjectID   string `json:"projectId"`
	ProfileHash string `json:"profileHash"`
	SessionID   string `json:"sessionId"`
	Killed      bool   `json:"killed"`
	// Why a stop the broker made itself is recorded although nothing was killed (grok:
	// stopReasonBackgroundBound). Absent from every record before it; a reader that knows only
	// killed records skips one with killed false.
	Reason    string    `json:"reason,omitempty"`
	StoppedAt time.Time `json:"stoppedAt"`
}

// stopReasonBackgroundBound: grok's broker had no view and background work running for its whole
// bound (OQ13), and stopped grok after Stop all.
const stopReasonBackgroundBound = "background-bound"

// recordStop writes this broker's stop record (replacing an older one of the same id): killed when
// its stop had to SIGKILL the binary, and why when the broker stopped by itself for a reason a later
// view must be told. The record is the only trace: a broker's own stderr is a file agent-start
// unlinks once it started.
func (b *broker) recordStop(killed bool, reason string) {
	b.metaMu.Lock()
	m := b.meta
	b.metaMu.Unlock()
	rec := stopRecord{ID: m.ID, Harness: m.Harness, ProjectID: m.ProjectID, ProfileHash: m.ProfileHash, SessionID: m.SessionID, Killed: killed, Reason: reason, StoppedAt: time.Now().UTC()}
	path := filepath.Join(filepath.Dir(b.cfg.Dir), m.ID+stopRecordSuffix)
	_ = writePrivateJSON(path, rec)
}

// writePrivateJSON replaces the file at path with v as one JSON line, owner-only: it is written to
// a private sibling and renamed into place, so a reader never sees a partial file and a failure
// leaves neither the old file damaged nor a stray temporary.
func writePrivateJSON(path string, v any) error {
	tmp := path + ".tmp"
	_ = os.Remove(tmp)
	f, err := openPrivate(tmp, os.O_WRONLY)
	if err == nil {
		err = json.NewEncoder(f).Encode(v)
		if cerr := f.Close(); err == nil {
			err = cerr
		}
		if err == nil {
			err = os.Rename(tmp, path)
		}
	}
	if err != nil {
		_ = os.Remove(tmp)
	}
	return err
}

// runAgentBroker is `helper agent-broker --id <id>`: the spec arrives as one JSON
// object on stdin (never on a command line). The directory is derived here from the
// spec's profile hash and the id; the host never names a path.
func runAgentBroker(args []string, stdin io.Reader, stderr io.Writer) int {
	var id string
	if len(args) == 2 && args[0] == "--id" {
		id = args[1]
	}
	if !brokerIDRE.MatchString(id) {
		fmt.Fprintln(stderr, "usage: agent-broker --id <id> < spec.json")
		return 2
	}
	raw, err := io.ReadAll(io.LimitReader(stdin, 64<<10))
	if err != nil {
		fmt.Fprintln(stderr, "agent-broker: read spec:", err)
		return 1
	}
	spec, err := parseAgentSpec(raw)
	if err != nil {
		fmt.Fprintln(stderr, "agent-broker:", err)
		return 2
	}
	if spec, err = resolveSpecPaths(spec); err != nil {
		fmt.Fprintln(stderr, "agent-broker:", err)
		return 2
	}
	root, err := brokerRoot(spec.brokerNamespace(), true)
	if err != nil {
		fmt.Fprintln(stderr, "agent-broker:", err)
		return 1
	}
	bin, real, err := harnessBinary(spec.Harness)
	if err != nil {
		fmt.Fprintln(stderr, "agent-broker:", err)
		return 1
	}
	if _, err := syscall.Setsid(); err != nil && err != syscall.EPERM {
		fmt.Fprintln(stderr, "agent-broker: setsid:", err)
		return 1
	}
	idle, never := spec.idle()
	env, err := harnessEnv(spec, os.Environ())
	if err != nil {
		fmt.Fprintln(stderr, "agent-broker:", err)
		return 2
	}
	if spec.LaunchProfile != nil {
		stateDir := "." + spec.Harness
		if spec.Harness == "agy" {
			stateDir = agyProfileData
		}
		if spec.Harness == "pi" {
			stateDir = piProfileAgentDir
			if err := checkPiProfileSessionFiles(*spec.LaunchProfile, spec.Dir); err != nil {
				fmt.Fprintln(stderr, "agent-broker:", err)
				return 2
			}
		}
		lock, err := lockProfileCredentials(filepath.Join(spec.LaunchProfile.Home, stateDir), syscall.LOCK_SH)
		if err != nil {
			fmt.Fprintln(stderr, "agent-broker:", err)
			return 2
		}
		defer lock.Close()
		probe, name, subscription := readClaudeProfileSubscription, "Claude", "Claude"
		switch spec.Harness {
		case "pi":
			probe, name, subscription = readPiProfileChatGPT, "Pi", "ChatGPT for Pi"
		case "agy":
			probe, name, subscription = readAgyProfileAccount, "Antigravity", "Google for Antigravity"
		case "grok":
			if err := checkGrokProfileVersion(context.Background(), real, spec.LaunchProfile.Home, env); err != nil {
				fmt.Fprintln(stderr, "agent-broker:", err)
				return 2
			}
			bin = real
			probe = func(ctx context.Context, profile launchProfileHome, env []string) (bool, error) {
				return readGrokProfileAccount(ctx, bin, profile, env)
			}
			name, subscription = "Grok", "Grok Build"
		case "codex":
			probe = nil
		}
		if probe != nil {
			ready, err := probe(context.Background(), *spec.LaunchProfile, env)
			if err != nil {
				fmt.Fprintf(stderr, "agent-broker: could not check the %s account in this profile home\n", name)
				return 2
			}
			if !ready {
				fmt.Fprintf(stderr, "agent-broker: sign in with %s for this launch profile before starting a session\n", subscription)
				return 2
			}
		}
	}
	if spec.LaunchProfile != nil && spec.Harness == "codex" {
		// Resolve again at spawn so a lookup made by the app before confirmation
		// cannot carry an outdated trust decision into the named home.
		plan, err := planProfileTrust(spec.Dir, *spec.LaunchProfile, env)
		if err != nil {
			fmt.Fprintln(stderr, "agent-broker:", err)
			return 2
		}
		if len(plan.Keys) > 0 {
			spec.TrustKeys, spec.TrustLevel = plan.Keys, plan.Level
			if err := spec.validateTrust(); err != nil {
				fmt.Fprintln(stderr, "agent-broker:", err)
				return 2
			}
		}
	}
	b, err := startBroker(brokerConfig{Dir: filepath.Join(root, id), Spec: spec, Binary: bin, BinaryReal: real, Env: env, Idle: idle, NoIdle: never})
	if err != nil {
		fmt.Fprintln(stderr, "agent-broker:", err)
		return 1
	}
	fmt.Fprintln(stderr, "agent-broker: serving pid", strconv.Itoa(os.Getpid()))
	b.wait()
	return 0
}

// isPiResponse reports whether a line Pi wrote is the answer to a command (type "response").
func isPiResponse(line []byte) bool {
	var m struct {
		Type string `json:"type"`
	}
	return json.Unmarshal(line, &m) == nil && m.Type == "response"
}

const maxStderrLine = 200

// firstStderrLine is the first non-empty line of a broker's stderr log, clipped, with every word
// that holds a path separator replaced: it reaches the tab, and a path does not belong there.
func firstStderrLine(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	buf := make([]byte, 4096)
	n, _ := io.ReadFull(f, buf)
	for _, line := range strings.Split(string(buf[:n]), "\n") {
		if line = strings.TrimSpace(line); line != "" {
			return cleanStderrLine(line)
		}
	}
	return ""
}

func cleanStderrLine(line string) string {
	words := strings.Fields(strings.ToValidUTF8(line, "?"))
	for i, w := range words {
		if strings.ContainsAny(w, "/\\") || strings.HasPrefix(w, "~") {
			words[i] = "[path]"
		}
	}
	out := strings.Join(words, " ")
	if r := []rune(out); len(r) > maxStderrLine {
		out = string(r[:maxStderrLine]) + "..."
	}
	return out
}
