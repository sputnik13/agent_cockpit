package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func init() {
	// The agent-broker child process of a test has no other way to find a temporary base.
	if v := os.Getenv("AC_TEST_BROKER_BASE"); v != "" {
		brokerBase = func() (string, error) { return v, nil }
	}
}

const testProfile = "0123456789abcdef"

// stubClaude stands in for the real binary: one "ready" frame at start, then every
// stdin line comes back as "echo:<line>"; "quit" exits with 3; stdin EOF writes the
// marker file (which must never appear while a broker owns the pipe) and exits.
// testClaudeMinVersion is the floor the tests' specs name (the app sends CLAUDE_MIN_VERSION); the stand-in reports it.
const testClaudeMinVersion = "2.1.335"

func stubClaude(t *testing.T, dir string) (bin, eofMarker string) {
	t.Helper()
	return stubClaudeVersion(t, dir, testClaudeMinVersion+" (Claude Code)")
}

// stubClaudeVersion writes the `claude` stand-in: `--version` prints version (and records its environment in
// claude.version-env); anything else echoes its input lines.
func stubClaudeVersion(t *testing.T, dir, version string) (bin, eofMarker string) {
	t.Helper()
	bin = filepath.Join(dir, "claude")
	eofMarker = filepath.Join(dir, "eof")
	versionEnv := filepath.Join(dir, "claude.version-env")
	script := "#!/bin/sh\nif [ \"$1\" = --version ]; then env > '" + versionEnv + "'; printf '%s\\n' '" + version + "'; exit 0; fi\necho ready\nwhile IFS= read -r l; do\n  if [ \"$l\" = quit ]; then exit 3; fi\n  if [ \"$l\" = fin ]; then echo last; exit 3; fi\n  if [ \"$l\" = hang ]; then exec sleep 1000; fi\n  if [ \"$l\" = big ]; then head -c 17000000 /dev/zero | tr '\\0' x; echo; continue; fi\n  echo \"echo:$l\"\ndone\ntouch '" + eofMarker + "'\n"
	if err := os.WriteFile(bin, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return bin, eofMarker
}

func testSpec(root string) agentSpec {
	return agentSpec{Harness: "claude", ProjectRoot: root, Dir: root, SessionID: "11111111-2222-3333-4444-555555555555", ProjectID: "p1", ProfileHash: testProfile, MinVersion: testClaudeMinVersion}
}

type brokerEnv struct {
	b      *broker
	dir    string
	marker string
}

func startTestBroker(t *testing.T, mutate func(*brokerConfig)) brokerEnv {
	t.Helper()
	base := shortDir(t)
	bin, marker := stubClaude(t, base)
	root := filepath.Join(base, "proj")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	brokers := filepath.Join(base, "brokers")
	if err := os.Mkdir(brokers, 0o700); err != nil {
		t.Fatal(err)
	}
	cfg := brokerConfig{Dir: filepath.Join(brokers, "broker01"), Spec: testSpec(root), Binary: bin, Env: []string{"PATH=/usr/bin:/bin"}, Idle: time.Hour, StopWait: time.Second}
	if mutate != nil {
		mutate(&cfg)
	}
	b, err := startBroker(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(b.stop)
	return brokerEnv{b: b, dir: cfg.Dir, marker: marker}
}

type attached struct {
	conn interface {
		Close() error
		Write([]byte) (int, error)
	}
	lines chan string
	rep   brokerReply
}

func attach(t *testing.T, dir string, from uint64) attached {
	t.Helper()
	conn, r, rep, err := dialBroker(dir, brokerRequest{Op: "attach", From: from})
	if err != nil {
		t.Fatal(err)
	}
	a := attached{conn: conn, lines: make(chan string, 1024), rep: rep}
	go func() {
		defer close(a.lines)
		sc := bufio.NewScanner(r)
		sc.Buffer(make([]byte, 1<<20), 1<<20)
		for sc.Scan() {
			a.lines <- sc.Text()
		}
	}()
	t.Cleanup(func() { conn.Close() })
	return a
}

func (a attached) next(t *testing.T) string {
	t.Helper()
	select {
	case l, ok := <-a.lines:
		if !ok {
			t.Fatal("connection closed")
		}
		return l
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for a line")
		return ""
	}
}

func (a attached) closedCh() <-chan struct{} {
	ch := make(chan struct{})
	go func() {
		for range a.lines {
		}
		close(ch)
	}()
	return ch
}

func (a attached) send(line string) { _, _ = a.conn.Write([]byte(line + "\n")) }

func (a attached) expect(t *testing.T, want string) {
	t.Helper()
	select {
	case got, ok := <-a.lines:
		if !ok || got != want {
			t.Fatalf("got %q (open=%v), want %q", got, ok, want)
		}
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %q", want)
	}
}

func seqOf(t *testing.T, line string) (uint64, string) {
	t.Helper()
	var n uint64
	var rest string
	i := strings.IndexByte(line, ' ')
	if i < 0 {
		t.Fatalf("not a frame line: %q", line)
	}
	if _, err := fmt.Sscanf(line[:i], "%d", &n); err != nil {
		t.Fatalf("not a frame line: %q", line)
	}
	rest = line[i+1:]
	return n, rest
}

func TestAgentSpecIsTypedAndStrict(t *testing.T) {
	root := "/work/proj"
	good := agentSpec{Harness: "claude", ProjectRoot: root, Dir: root + "/sub", SessionID: "abcdefgh-1234", ProjectID: "p", ProfileHash: testProfile, MinVersion: testClaudeMinVersion}
	if err := good.validate(); err != nil {
		t.Fatalf("a valid spec was refused: %v", err)
	}
	forked := good
	forked.ForkFrom = "srcsrcsrc-1"
	if err := forked.validate(); err != nil {
		t.Fatalf("a valid claude fork was refused: %v", err)
	}
	bad := map[string]func(*agentSpec){
		"unknown harness":     func(s *agentSpec) { s.Harness = "gemini" },
		"claude with trust":   func(s *agentSpec) { s.TrustKeys = []string{"/work/proj"}; s.TrustLevel = "trusted" },
		"codex resume":        func(s *agentSpec) { s.Harness = "codex"; s.Resume = true },
		"codex level no keys": func(s *agentSpec) { s.Harness = "codex"; s.TrustLevel = "trusted" },
		"codex keys no level": func(s *agentSpec) { s.Harness = "codex"; s.TrustKeys = []string{"/work/proj"} },
		"codex bad level":     func(s *agentSpec) { s.Harness = "codex"; s.TrustKeys = []string{"/work/proj"}; s.TrustLevel = "full" },
		"codex relative key":  func(s *agentSpec) { s.Harness = "codex"; s.TrustKeys = []string{"proj"}; s.TrustLevel = "trusted" },
		"codex key with newline": func(s *agentSpec) {
			s.Harness = "codex"
			s.TrustKeys = []string{"/work/a\nb"}
			s.TrustLevel = "trusted"
		},
		"session id with space":  func(s *agentSpec) { s.SessionID = "abc def ghi" },
		"session id with option": func(s *agentSpec) { s.SessionID = "--settings=/x" },
		"short session id":       func(s *agentSpec) { s.SessionID = "abc" },
		"dir outside root":       func(s *agentSpec) { s.Dir = "/work/other" },
		"dir escapes by ..":      func(s *agentSpec) { s.Dir = root + "/../other" },
		"relative dir":           func(s *agentSpec) { s.Dir = "sub" },
		"profile hash":           func(s *agentSpec) { s.ProfileHash = "NOTHEX!!" },
		"fork and resume":        func(s *agentSpec) { s.ForkFrom = "srcsrcsrc-1"; s.Resume = true },
		"fork of itself":         func(s *agentSpec) { s.ForkFrom = s.SessionID },
		"fork id with option":    func(s *agentSpec) { s.ForkFrom = "--settings=/x" },
		"codex fork by argument": func(s *agentSpec) { s.Harness = "codex"; s.ForkFrom = "srcsrcsrc-1" },
	}
	for name, mutate := range bad {
		s := good
		mutate(&s)
		if err := s.validate(); err == nil {
			t.Errorf("%s: spec was accepted", name)
		}
	}
	for name, raw := range map[string]string{
		"sdk argv":      `{"harness":"claude","args":["--settings","/x"]}`,
		"environment":   `{"harness":"claude","env":{"A":"b"}}`,
		"binary path":   `{"harness":"claude","binary":"/bin/sh"}`,
		"trailing junk": `not json`,
		"second object": `{"harness":"claude","projectRoot":"/p","dir":"/p","sessionId":"abcdefgh-1","projectId":"x","profileHash":"0123456789abcdef"}{"args":["--settings","/x"]}`,
		"other casing":  `{"HARNESS":"claude","projectRoot":"/p","dir":"/p","sessionId":"abcdefgh-1","projectId":"x","profileHash":"0123456789abcdef"}`,
	} {
		if _, err := parseAgentSpec([]byte(raw)); err == nil {
			t.Errorf("%s: spec was accepted", name)
		}
	}
}

func TestAgentSpecRequiresLaunchProfileBindingAndHostTrust(t *testing.T) {
	base := `{"harness":"codex","projectRoot":"/p","dir":"/p","sessionId":"abcdefgh-1","projectId":"x","profileHash":"0123456789abcdef"`
	binding := `,"launchProfile":{"home":"/profiles/content","identity":"1:2"}`
	for _, suffix := range []string{"", binding} {
		if _, err := parseAgentSpec([]byte(base + suffix + "}")); err != nil {
			t.Fatalf("valid spec was refused: %v", err)
		}
	}
	for _, suffix := range []string{`,"launchProfile":null`, binding + `,"trustKeys":["/p"],"trustLevel":"trusted"`} {
		if _, err := parseAgentSpec([]byte(base + suffix + "}")); err == nil {
			t.Errorf("invalid spec was accepted: %s", suffix)
		}
	}
}

func TestClaudeArgvAndEnvEqualTheSDKFixture(t *testing.T) {
	var fx struct {
		SessionID  string            `json:"sessionId"`
		ForkFrom   string            `json:"forkFrom"`
		New        []string          `json:"new"`
		Bypass     []string          `json:"bypass"`
		Resume     []string          `json:"resume"`
		Fork       []string          `json:"fork"`
		ForkBypass []string          `json:"forkBypass"`
		Env        map[string]string `json:"env"`
	}
	readFixture(t, "../../agent/fixtures/claude-broker-argv.json", &fx)
	s := testSpec("/work/proj")
	s.SessionID = fx.SessionID
	if got := claudeArgv(s); !reflect.DeepEqual(got, fx.New) {
		t.Fatalf("new session argv\n got %v\nwant %v", got, fx.New)
	}
	s.AllowBypass = true
	if got := claudeArgv(s); !reflect.DeepEqual(got, fx.Bypass) {
		t.Fatalf("bypass argv\n got %v\nwant %v", got, fx.Bypass)
	}
	s.AllowBypass = false
	s.Resume = true
	if got := claudeArgv(s); !reflect.DeepEqual(got, fx.Resume) {
		t.Fatalf("resume argv\n got %v\nwant %v", got, fx.Resume)
	}
	s.Resume = false
	s.ForkFrom = fx.ForkFrom
	if got := claudeArgv(s); !reflect.DeepEqual(got, fx.Fork) {
		t.Fatalf("fork argv\n got %v\nwant %v", got, fx.Fork)
	}
	s.AllowBypass = true
	if got := claudeArgv(s); !reflect.DeepEqual(got, fx.ForkBypass) {
		t.Fatalf("fork bypass argv\n got %v\nwant %v", got, fx.ForkBypass)
	}
	env := claudeEnv([]string{"PATH=/x", "CLAUDE_CODE_ENTRYPOINT=sdk-ts", "ANTHROPIC_API_KEY=remote-own"})
	got := map[string]string{}
	for _, kv := range env {
		i := strings.IndexByte(kv, '=')
		if _, dup := got[kv[:i]]; dup {
			t.Fatalf("duplicate %s in %v", kv[:i], env)
		}
		got[kv[:i]] = kv[i+1:]
	}
	for k, v := range fx.Env {
		if got[k] != v {
			t.Errorf("env %s = %q, want %q", k, got[k], v)
		}
	}
	if got["PATH"] != "/x" || got["ANTHROPIC_API_KEY"] != "remote-own" {
		t.Errorf("the remote's own environment was not carried: %v", env)
	}
}

func TestFrameRingEvictsReportsGapAndCompacts(t *testing.T) {
	r, err := newFrameRing(filepath.Join(shortDir(t), "ring"), 100)
	if err != nil {
		t.Fatal(err)
	}
	defer r.close()
	for i := 1; i <= 50; i++ {
		seq, err := r.append([]byte(fmt.Sprintf("frame-%02d-xxxxxxxxxx", i)))
		if err != nil || seq != uint64(i) {
			t.Fatalf("append %d: seq=%d err=%v", i, seq, err)
		}
	}
	frames, gap, first, _, err := r.since(0)
	if err != nil || !gap || first <= 1 {
		t.Fatalf("since(0): gap=%v first=%d err=%v", gap, first, err)
	}
	if frames[len(frames)-1].Seq != 50 || string(frames[len(frames)-1].Line) != "frame-50-xxxxxxxxxx" {
		t.Fatalf("newest frame lost: %+v", frames[len(frames)-1])
	}
	frames, gap, _, _, _ = r.since(49)
	if gap || len(frames) != 1 || frames[0].Seq != 50 {
		t.Fatalf("since(49): gap=%v frames=%d", gap, len(frames))
	}
	// Past the compaction threshold every held frame is still readable.
	big := make([]byte, 600<<10)
	for i := range big {
		big[i] = 'z'
	}
	r.max = 2 << 20
	for i := 0; i < 8; i++ {
		if _, err := r.append(big); err != nil {
			t.Fatal(err)
		}
	}
	frames, _, _, _, err = r.since(0)
	if err != nil || len(frames) == 0 || len(frames[len(frames)-1].Line) != len(big) {
		t.Fatalf("after compaction: n=%d err=%v", len(frames), err)
	}
}

func TestBrokerReattachFromSequenceLosesAndRepeatsNothing(t *testing.T) {
	env := startTestBroker(t, nil)
	a := attach(t, env.dir, 0)
	if !a.rep.OK || a.rep.Gap {
		t.Fatalf("attach reply: %+v", a.rep)
	}
	seq, line := seqOf(t, a.next(t))
	if seq != 1 || line != "ready" {
		t.Fatalf("first frame: %d %q", seq, line)
	}
	a.send("one")
	seq, line = seqOf(t, a.next(t))
	if seq != 2 || line != "echo:one" {
		t.Fatalf("second frame: %d %q", seq, line)
	}
	last := seq
	a.conn.Close() // the host or the app went away

	// Work continues while nothing is attached.
	b := attach(t, env.dir, last)
	b.send("two")
	b.send("three")
	var got []string
	for i := 0; i < 2; i++ {
		seq, line := seqOf(t, b.next(t))
		if seq != last+uint64(i)+1 {
			t.Fatalf("frame %d has seq %d, want %d", i, seq, last+uint64(i)+1)
		}
		got = append(got, line)
	}
	if !reflect.DeepEqual(got, []string{"echo:two", "echo:three"}) {
		t.Fatalf("frames: %v", got)
	}
	// A reattach from before them replays exactly the newer ones.
	b.conn.Close()
	c := attach(t, env.dir, last)
	for i, want := range []string{"echo:two", "echo:three"} {
		seq, line := seqOf(t, c.next(t))
		if seq != last+uint64(i)+1 || line != want {
			t.Fatalf("replay %d: %d %q", i, seq, line)
		}
	}
}

func TestBrokerKeepsBinaryWhenTheHostDropsAndSendsNoEOF(t *testing.T) {
	env := startTestBroker(t, nil)
	a := attach(t, env.dir, 0)
	a.expect(t, "1 ready")
	a.conn.Close()
	time.Sleep(300 * time.Millisecond)
	if _, err := os.Stat(env.marker); err == nil {
		t.Fatal("the binary saw stdin EOF when the host dropped")
	}
	if err := syscall.Kill(env.b.cmd.Process.Pid, 0); err != nil {
		t.Fatalf("the binary is gone: %v", err)
	}
	// Output produced while detached is still delivered afterwards.
	b := attach(t, env.dir, 1)
	b.send("later")
	b.expect(t, "2 echo:later")
}

func TestBrokerReportsEvictedGapAndRebuildsFromHeld(t *testing.T) {
	env := startTestBroker(t, func(c *brokerConfig) { c.RingMax = 200 })
	a := attach(t, env.dir, 0)
	a.expect(t, "1 ready")
	for i := 0; i < 40; i++ {
		a.send(fmt.Sprintf("m%02d", i))
	}
	// A live client that falls behind eviction gets a gap line instead of the frames
	// it missed, so wait on the broker's own count, not on a number of lines.
	pollUntil(t, 5*time.Second, 10*time.Millisecond, "the stub's frames never all arrived", func() bool {
		return env.b.ring.nextSeq() >= 42
	})
	a.conn.Close()
	b := attach(t, env.dir, 0)
	if !b.rep.Gap || b.rep.FirstSeq <= 1 {
		t.Fatalf("expected a gap, got %+v", b.rep)
	}
	if first := b.next(t); first != fmt.Sprintf("gap %d", b.rep.FirstSeq) {
		t.Fatalf("gap marker: %q", first)
	}
	seq, _ := seqOf(t, b.next(t))
	if seq != b.rep.FirstSeq {
		t.Fatalf("first frame after the gap is %d, want %d", seq, b.rep.FirstSeq)
	}
}

func TestANewAttachReplacesTheCurrentClientAndTheKeyIsChecked(t *testing.T) {
	env := startTestBroker(t, nil)
	a := attach(t, env.dir, 0)
	a.expect(t, "1 ready")
	// A stale connection (a bridge whose channel dropped silently) must not lock the
	// session out: the newest authenticated client takes over.
	b := attach(t, env.dir, 0)
	b.expect(t, "1 ready")
	select {
	case _, ok := <-a.lines:
		if ok {
			t.Fatal("the replaced client still received data")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the replaced client was not closed")
	}
	b.send("after")
	b.expect(t, "2 echo:after")
	// A wrong key is refused.
	if err := os.WriteFile(filepath.Join(env.dir, brokerKeyName), []byte("wrong"), 0o600); err != nil {
		t.Fatal(err)
	}
	_, _, rep, err := dialBroker(env.dir, brokerRequest{Op: "status"})
	if err != nil || rep.OK || rep.Error != "unauthorized" {
		t.Fatalf("wrong key: rep=%+v err=%v", rep, err)
	}
	info, _ := os.Stat(env.dir)
	if info.Mode().Perm() != 0o700 {
		t.Fatalf("broker dir mode %v", info.Mode().Perm())
	}
}

func TestABrokerNeverAdoptsOrDeletesADirectoryItDidNotCreate(t *testing.T) {
	env := startTestBroker(t, nil)
	precious := filepath.Join(shortDir(t), "mine")
	if err := os.Mkdir(precious, 0o755); err != nil {
		t.Fatal(err)
	}
	note := filepath.Join(precious, "frames")
	if err := os.WriteFile(note, []byte("keep me"), 0o644); err != nil {
		t.Fatal(err)
	}
	cfg := env.b.cfg
	cfg.Dir = filepath.Join(precious, "..", filepath.Base(precious)) // a clean path to an existing directory
	if _, err := startBroker(cfg); err == nil {
		t.Fatal("a broker started in an existing directory")
	}
	if raw, err := os.ReadFile(note); err != nil || string(raw) != "keep me" {
		t.Fatalf("an existing file was touched: %q %v", raw, err)
	}
	if st, _ := os.Stat(precious); st.Mode().Perm() != 0o755 {
		t.Fatalf("an existing directory was chmodded: %v", st.Mode().Perm())
	}
	// A second broker with the id of a live one fails and leaves the live one intact.
	cfg = env.b.cfg
	if _, err := startBroker(cfg); err == nil {
		t.Fatal("a second broker started with a live broker's id")
	}
	a := attach(t, env.dir, 0)
	a.expect(t, "1 ready")
	// An id that is not a plain name is refused before anything is created.
	for _, bad := range []string{"..", ".", "x", "a/b/../../c1234567"} {
		cfg.Dir = filepath.Join(filepath.Dir(env.dir), bad)
		if _, err := startBroker(cfg); err == nil && bad != "a/b/../../c1234567" {
			t.Errorf("id %q was accepted", bad)
		}
	}
}

func TestBrokerRootMustBePrivateAndNeverASymlink(t *testing.T) {
	base := shortDir(t)
	old := brokerBase
	brokerBase = func() (string, error) { return base, nil }
	t.Cleanup(func() { brokerBase = old })
	if _, err := brokerRoot(testProfile, false); err == nil {
		t.Fatal("a root that does not exist was accepted without create")
	}
	root, err := brokerRoot(testProfile, true)
	if err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(root); st.Mode().Perm() != 0o700 {
		t.Fatalf("root mode %v", st.Mode().Perm())
	}
	if err := os.Chmod(root, 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := brokerRoot(testProfile, true); err == nil {
		t.Fatal("a group-accessible root was accepted")
	}
	if err := os.RemoveAll(filepath.Join(base, fmt.Sprintf("cockpit-agent-%d", os.Getuid()))); err != nil {
		t.Fatal(err)
	}
	elsewhere := shortDir(t)
	if err := os.Symlink(elsewhere, filepath.Join(base, fmt.Sprintf("cockpit-agent-%d", os.Getuid()))); err != nil {
		t.Fatal(err)
	}
	if _, err := brokerRoot(testProfile, true); err == nil {
		t.Fatal("a symlinked root was accepted")
	}
	if _, err := brokerRoot("NOT-A-HASH", true); err == nil {
		t.Fatal("a bad profile hash was accepted")
	}
}

func TestAPartialInputLineIsNeverForwarded(t *testing.T) {
	env := startTestBroker(t, nil)
	a := attach(t, env.dir, 0)
	a.expect(t, "1 ready")
	a.send("one")
	a.expect(t, "2 echo:one")
	_, _ = a.conn.Write([]byte(`{"partial`)) // no newline, then the client goes away
	a.conn.Close()
	time.Sleep(200 * time.Millisecond)
	b := attach(t, env.dir, 2)
	b.send("hello")
	b.expect(t, "3 echo:hello")
}

func TestAReattachAfterExitSeesTheExitLine(t *testing.T) {
	env := startTestBroker(t, nil)
	a := attach(t, env.dir, 0)
	a.expect(t, "1 ready")
	a.send("quit")
	for l := a.next(t); !strings.HasPrefix(l, "exit "); l = a.next(t) {
	}
	a.conn.Close()
	b := attach(t, env.dir, 0)
	b.expect(t, "1 ready")
	b.expect(t, "exit 3")
}

func TestACursorAheadOfTheBrokerIsRefused(t *testing.T) {
	env := startTestBroker(t, nil)
	_, _, rep, err := dialBroker(env.dir, brokerRequest{Op: "attach", From: 1000})
	if err != nil || rep.OK || !strings.Contains(rep.Error, "ahead") {
		t.Fatalf("rep=%+v err=%v", rep, err)
	}
	_, _, rep, err = dialBroker(env.dir, brokerRequest{Op: "attach", From: ^uint64(0)})
	if err != nil || rep.OK {
		t.Fatalf("max cursor: rep=%+v err=%v", rep, err)
	}
}

func TestAnOversizeFrameBecomesOneErrorFrameAndTheStreamContinues(t *testing.T) {
	env := startTestBroker(t, nil)
	a := attach(t, env.dir, 0)
	a.expect(t, "1 ready")
	a.send("big")
	a.expect(t, `2 {"type":"broker_error","error":"frame too large"}`)
	a.send("after")
	a.expect(t, "3 echo:after")
}

func TestBrokerStopEndsTheProcessGroupAndRemovesItsDirectory(t *testing.T) {
	env := startTestBroker(t, nil)
	pid := env.b.cmd.Process.Pid
	conn, _, rep, err := dialBroker(env.dir, brokerRequest{Op: "stop"})
	if err != nil || !rep.OK {
		t.Fatalf("stop: %+v %v", rep, err)
	}
	conn.Close()
	select {
	case <-env.b.finished:
	case <-time.After(5 * time.Second):
		t.Fatal("broker did not stop")
	}
	if _, err := os.Stat(env.dir); err == nil {
		t.Fatal("broker directory was left behind")
	}
	if err := syscall.Kill(pid, 0); err == nil {
		// the zombie is reaped by Wait; allow it a moment
		time.Sleep(200 * time.Millisecond)
		if err := syscall.Kill(pid, 0); err == nil {
			t.Fatal("the binary is still running")
		}
	}
}

func TestCollectionTakesEndedBrokersOfOneProfileOnly(t *testing.T) {
	root := shortDir(t)
	bin, _ := stubClaude(t, root)
	proj := filepath.Join(root, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "brokers"), 0o700); err != nil {
		t.Fatal(err)
	}
	start := func(name, profile string) *broker {
		spec := testSpec(proj)
		spec.ProfileHash = profile
		b, err := startBroker(brokerConfig{Dir: filepath.Join(root, "brokers", name), Spec: spec, Binary: bin, Env: []string{"PATH=/usr/bin:/bin"}, Idle: time.Hour, StopWait: time.Second})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(b.stop)
		return b
	}
	mine, mineLive, other := start("mine-ended", testProfile), start("mine-live", testProfile), start("other-ended", "fedcba9876543210")
	for _, b := range []*broker{mine, other} { // end both binaries
		a := attach(t, b.cfg.Dir, 0)
		a.expect(t, "1 ready")
		a.send("quit")
		for l := a.next(t); !strings.HasPrefix(l, "exit "); l = a.next(t) {
		}
	}
	done := collectBrokers(filepath.Join(root, "brokers"), testProfile)
	if len(done) != 1 || filepath.Base(done[0]) != "mine-ended" {
		t.Fatalf("collected %v, want only mine-ended", done)
	}
	select {
	case <-mine.stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("the ended broker of this profile was not stopped")
	}
	select {
	case <-other.stopped:
		t.Fatal("another profile's broker was collected")
	case <-mineLive.stopped:
		t.Fatal("a live broker was collected")
	default:
	}
}

func TestIdleUnattachedBrokerIsReapedAndAnAttachedOneIsNot(t *testing.T) {
	env := startTestBroker(t, func(c *brokerConfig) { c.Idle = 400 * time.Millisecond })
	a := attach(t, env.dir, 0)
	a.expect(t, "1 ready")
	time.Sleep(900 * time.Millisecond)
	select {
	case <-env.b.stopped:
		t.Fatal("an attached broker was reaped")
	default:
	}
	a.conn.Close()
	select {
	case <-env.b.stopped:
	case <-time.After(5 * time.Second):
		t.Fatal("an idle unattached broker was not reaped")
	}
}

// A real broker process: its own session, not tied to the process that started it,
// and the dispatch must not run the PATH bootstrap or the RPC server.
func TestAgentBrokerProcessIsItsOwnSessionAndSkipsTheBootstrap(t *testing.T) {
	shell, marker := markerShell(t)
	base := shortDir(t)
	_, _ = stubClaude(t, base)
	proj := filepath.Join(base, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(base, fmt.Sprintf("cockpit-agent-%d", os.Getuid()), testProfile, "procbrk1")
	spec, _ := json.Marshal(testSpec(proj))
	cmd := childCmd(t, "helper-0.1.0-test", []string{"agent-broker", "--id", "procbrk1"}, map[string]string{"SHELL": shell, "HOME": base, "PATH": base + ":/usr/bin:/bin", "AC_TEST_BROKER_BASE": base}, "")
	cmd.Stdin = strings.NewReader(string(spec))
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if conn, _, _, err := dialBroker(dir, brokerRequest{Op: "stop"}); err == nil {
			conn.Close()
		} else {
			_ = cmd.Process.Kill() // never leave a broker behind
		}
		_ = cmd.Wait()
	})
	var a attached
	for i := 0; i < 100; i++ {
		if _, err := os.Stat(filepath.Join(dir, brokerSocketName)); err == nil {
			a = attach(t, dir, 0)
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if a.lines == nil {
		t.Fatal("the broker never came up")
	}
	a.expect(t, "1 ready")
	sid, err := getsid(cmd.Process.Pid)
	if err != nil || sid != cmd.Process.Pid {
		t.Fatalf("broker session id %d (err %v), want its own pid %d", sid, err, cmd.Process.Pid)
	}
	if _, err := os.Stat(marker); err == nil {
		t.Fatal("the agent-broker mode ran the PATH bootstrap")
	}
	var meta brokerMeta
	raw, _ := os.ReadFile(filepath.Join(dir, brokerMetaName))
	if json.Unmarshal(raw, &meta) != nil || meta.ProfileHash != testProfile || meta.SessionID == "" {
		t.Fatalf("metadata: %s", raw)
	}
	_ = exec.Command // keep the import used by helper builds
}

func TestBridgeRelaysFramesAndStdin(t *testing.T) {
	env := startTestBroker(t, nil)
	linkIntoRoot(t, env)
	pr, pw, _ := os.Pipe()
	or, ow, _ := os.Pipe()
	done := make(chan int, 1)
	go func() {
		done <- runAgentBridge([]string{"--profile", testProfile, "--id", "broker01", "--from", "0"}, pr, ow, os.Stderr)
	}()
	sc := bufio.NewScanner(or)
	read := func() string {
		ch := make(chan string, 1)
		go func() { sc.Scan(); ch <- sc.Text() }()
		select {
		case l := <-ch:
			return l
		case <-time.After(5 * time.Second):
			t.Fatal("bridge produced nothing")
			return ""
		}
	}
	var rep brokerReply
	if err := json.Unmarshal([]byte(read()), &rep); err != nil || !rep.OK {
		t.Fatalf("bridge reply: %+v %v", rep, err)
	}
	if got := read(); got != "1 ready" {
		t.Fatalf("frame: %q", got)
	}
	fmt.Fprintln(pw, "via-bridge")
	if got := read(); got != "2 echo:via-bridge" {
		t.Fatalf("frame: %q", got)
	}
	pw.Close() // the bridge's own input ending must not end the binary
	time.Sleep(300 * time.Millisecond)
	if _, err := os.Stat(env.marker); err == nil {
		t.Fatal("the bridge's input ending reached the binary as EOF")
	}
	_ = done
}

func TestEnvironmentDropsLoaderVariablesAndKeepsTheRemotesOwn(t *testing.T) {
	env := claudeEnv([]string{"PATH=/x", "HOME=/h", "NODE_OPTIONS=--require /x", "LD_PRELOAD=/x", "LD_AUDIT=/x", "DYLD_INSERT_LIBRARIES=/x", "BUN_INSTALL=/x", "PYTHONPATH=/py", "LD_LIBRARY_PATH=/cuda", "GIT_SSH_COMMAND=ssh -i k", "ANTHROPIC_API_KEY=remote-own"})
	joined := "\n" + strings.Join(env, "\n") + "\n"
	for _, gone := range []string{"NODE_OPTIONS", "LD_PRELOAD", "LD_AUDIT", "DYLD_INSERT_LIBRARIES", "BUN_INSTALL"} {
		if strings.Contains(joined, "\n"+gone+"=") {
			t.Errorf("%s reached the binary", gone)
		}
	}
	for _, kept := range []string{"PATH=/x", "HOME=/h", "ANTHROPIC_API_KEY=remote-own", "BUN_ENABLE_CRASH_REPORTING=0", "PYTHONPATH=/py", "LD_LIBRARY_PATH=/cuda", "GIT_SSH_COMMAND=ssh -i k"} {
		if !strings.Contains(joined, "\n"+kept+"\n") {
			t.Errorf("%s is missing", kept)
		}
	}
}

func TestSpecPathsAreResolvedThroughSymlinksAndMustExist(t *testing.T) {
	base := shortDir(t)
	root := filepath.Join(base, "proj")
	outside := filepath.Join(base, "outside")
	for _, d := range []string{root, filepath.Join(root, "sub"), outside} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	spec := testSpec(root)
	spec.Dir = filepath.Join(root, "sub")
	if _, err := resolveSpecPaths(spec); err != nil {
		t.Fatalf("a directory inside the root was refused: %v", err)
	}
	spec.Dir = filepath.Join(root, "link")
	if err := spec.validate(); err != nil {
		t.Fatalf("the lexical check should pass for a link inside the root: %v", err)
	}
	if _, err := resolveSpecPaths(spec); err == nil {
		t.Fatal("a symlink out of the project root was accepted")
	}
	spec.Dir = filepath.Join(root, "missing")
	if _, err := resolveSpecPaths(spec); err == nil {
		t.Fatal("a missing directory was accepted")
	}
}

// linkIntoRoot lays a test broker's directory out where the bridge derives it
// from a profile hash and an id.
func linkIntoRoot(t *testing.T, env brokerEnv) {
	t.Helper()
	base := filepath.Dir(filepath.Dir(env.dir))
	old := brokerBase
	brokerBase = func() (string, error) { return base, nil }
	t.Cleanup(func() { brokerBase = old })
	root, err := brokerRoot(testProfile, true)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(env.dir, filepath.Join(root, "broker01")); err != nil {
		t.Fatal(err)
	}
}

func TestTheBridgeFreesTheBrokerWhenItsInputEnds(t *testing.T) {
	env := startTestBroker(t, nil)
	linkIntoRoot(t, env)
	pr, pw, _ := os.Pipe()
	or, ow, _ := os.Pipe()
	done := make(chan int, 1)
	go func() {
		done <- runAgentBridge([]string{"--profile", testProfile, "--id", "broker01", "--from", "0"}, pr, ow, os.Stderr)
	}()
	sc := bufio.NewScanner(or)
	sc.Scan()  // the reply
	sc.Scan()  // 1 ready
	pw.Close() // the SSH channel's stdin ends while the binary is idle
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the bridge kept the broker busy after its input ended")
	}
	b := attach(t, env.dir, 0)
	if !b.rep.OK {
		t.Fatalf("the broker did not accept a new client: %+v", b.rep)
	}
	if _, err := os.Stat(env.marker); err == nil {
		t.Fatal("the bridge's input ending reached the binary as EOF")
	}
}

func TestTheRealProfileHashAndAUUIDIdFitTheSocketPath(t *testing.T) {
	hash := strings.Repeat("ab", 32) // the app's profile hash is 64 hex characters
	uuid := "12345678-1234-1234-1234-123456789abc"
	// The default layout, with a large uid: /tmp/cockpit-agent-<uid>/<16>/<id>/broker.sock.
	path := filepath.Join("/tmp", "cockpit-agent-4294967295", hash[:profileDirLen], uuid, brokerSocketName)
	if len(path) > maxSocketPath {
		t.Fatalf("socket path is %d bytes, over %d", len(path), maxSocketPath)
	}
	// And a real broker with them, under a temporary base as short as /tmp itself.
	base, err := os.MkdirTemp("/tmp", "")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(base) })
	old := brokerBase
	brokerBase = func() (string, error) { return base, nil }
	t.Cleanup(func() { brokerBase = old })
	root, err := brokerRoot(hash, true)
	if err != nil {
		t.Fatal(err)
	}
	work := shortDir(t)
	bin, _ := stubClaude(t, work)
	proj := filepath.Join(work, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatal(err)
	}
	spec := testSpec(proj)
	spec.ProfileHash = hash
	b, err := startBroker(brokerConfig{Dir: filepath.Join(root, uuid), Spec: spec, Binary: bin, Env: []string{"PATH=/usr/bin:/bin"}, Idle: time.Hour, StopWait: time.Second})
	if err != nil {
		t.Fatalf("a broker with the app's real identifiers did not start: %v", err)
	}
	t.Cleanup(b.stop)
}

func TestABinaryThatStopsReadingCannotPinTheBrokerOrWedgeTheReaper(t *testing.T) {
	env := startTestBroker(t, func(c *brokerConfig) { c.Idle = 400 * time.Millisecond })
	a := attach(t, env.dir, 0)
	a.expect(t, "1 ready")
	a.send("hang") // the binary becomes a process that never reads stdin
	time.Sleep(200 * time.Millisecond)
	chunk := strings.Repeat("x", 64<<10)
	go func() {
		for i := 0; i < 400; i++ {
			a.send(chunk)
		}
	}()
	sawNotice := false
	deadline := time.After(10 * time.Second)
drain:
	for {
		select {
		case l, ok := <-a.lines:
			if !ok {
				break drain
			}
			if l == "error input-full" {
				sawNotice = true
			}
		case <-deadline:
			t.Fatal("a client feeding a binary that does not read was never dropped")
		}
	}
	if !sawNotice {
		t.Fatal("the client was dropped without being told why")
	}
	select {
	case <-env.b.finished:
	case <-time.After(10 * time.Second):
		t.Fatal("the idle reaper never stopped the hung broker")
	}
}

func TestARefusedAttachDoesNotDisconnectTheLiveClient(t *testing.T) {
	env := startTestBroker(t, nil)
	a := attach(t, env.dir, 0)
	a.expect(t, "1 ready")
	_, _, rep, err := dialBroker(env.dir, brokerRequest{Op: "attach", From: 999})
	if err != nil || rep.OK {
		t.Fatalf("rep=%+v err=%v", rep, err)
	}
	a.send("still-here")
	a.expect(t, "2 echo:still-here")
}

func TestTheExitLineNeverPrecedesTheLastFrame(t *testing.T) {
	for i := 0; i < 15; i++ {
		env := startTestBroker(t, nil)
		a := attach(t, env.dir, 0)
		a.expect(t, "1 ready")
		a.send("fin")
		a.expect(t, "2 last")
		a.expect(t, "exit 3")
		env.b.stop()
	}
}

func TestAnInputLineWithoutANewlineIsCappedAndTheClientDropped(t *testing.T) {
	env := startTestBroker(t, func(c *brokerConfig) { c.MaxInputLine = 100 << 10 })
	a := attach(t, env.dir, 0)
	a.expect(t, "1 ready")
	_, _ = a.conn.Write([]byte(strings.Repeat("y", 300<<10))) // past the read buffer and the cap
	select {
	case <-a.closedCh():
	case <-time.After(5 * time.Second):
		t.Fatal("an over-long input line did not drop the client")
	}
	b := attach(t, env.dir, 0)
	b.expect(t, "1 ready")
	b.send("fine")
	b.expect(t, "2 echo:fine")
}

func TestTheBridgeChecksTheFullProfileHashNotJustTheDirectoryPrefix(t *testing.T) {
	full := testProfile + strings.Repeat("a", 48)
	env := startTestBroker(t, func(c *brokerConfig) { c.Spec.ProfileHash = full })
	linkIntoRoot(t, env)
	other := testProfile + strings.Repeat("b", 48)
	pr, _, _ := os.Pipe()
	_, ow, _ := os.Pipe()
	if code := runAgentBridge([]string{"--profile", other, "--id", "broker01", "--from", "0"}, pr, ow, os.Stderr); code == 0 {
		t.Fatal("a bridge for another profile with the same prefix attached")
	}
	pr2, pw2, _ := os.Pipe()
	or2, ow2, _ := os.Pipe()
	done := make(chan int, 1)
	go func() {
		done <- runAgentBridge([]string{"--profile", full, "--id", "broker01", "--from", "0"}, pr2, ow2, os.Stderr)
	}()
	sc := bufio.NewScanner(or2)
	if !sc.Scan() || !strings.Contains(sc.Text(), `"ok":true`) {
		t.Fatalf("the right profile was refused: %q", sc.Text())
	}
	pw2.Close()
	<-done
}

// The exit used to be missed when it landed between reading the exit state and taking
// the ring snapshot: the client then waited on a channel nothing would close.
func TestAnExitBetweenTheExitReadAndTheSnapshotStillReachesTheClient(t *testing.T) {
	env := startTestBroker(t, nil)
	var once sync.Once
	attachExitHook = func(b *broker, cursor uint64) {
		b.mu.Lock()
		gone := b.exited
		b.mu.Unlock()
		// Only in the pass that has already delivered the last frame (2) and has not
		// yet seen the exit: hold it until the binary has exited and woken everyone.
		if gone || cursor < 2 || cursor+1 != b.ring.nextSeq() {
			return
		}
		once.Do(func() {
			select {
			case <-b.done:
				time.Sleep(100 * time.Millisecond) // the wait goroutine sets exited and wakes
			case <-time.After(5 * time.Second):
			}
		})
	}
	t.Cleanup(func() { attachExitHook = nil })
	a := attach(t, env.dir, 0)
	a.expect(t, "1 ready")
	a.send("fin")
	a.expect(t, "2 last")
	a.expect(t, "exit 3")
}

func TestALiveBrokerKeepsItsKeyAndMetadataFresh(t *testing.T) {
	env := startTestBroker(t, func(c *brokerConfig) { c.Idle = 200 * time.Millisecond })
	a := attach(t, env.dir, 0) // attached, so it is not reaped
	a.expect(t, "1 ready")
	old := time.Now().Add(-240 * time.Hour)
	for _, n := range []string{brokerKeyName, brokerMetaName} {
		if err := os.Chtimes(filepath.Join(env.dir, n), old, old); err != nil {
			t.Fatal(err)
		}
	}
	pollUntil(t, 5*time.Second, 20*time.Millisecond, "the key file was left to age, where a /tmp cleaner would delete it", func() bool {
		st, err := os.Stat(filepath.Join(env.dir, brokerKeyName))
		return err == nil && time.Since(st.ModTime()) < time.Hour
	})
}

func TestTheBaseDirectoryMustBeOursAndClosedOrSticky(t *testing.T) {
	base := shortDir(t)
	old := brokerBase
	brokerBase = func() (string, error) { return base, nil }
	t.Cleanup(func() { brokerBase = old })
	if err := os.Chmod(base, 0o777); err != nil {
		t.Fatal(err)
	}
	if _, err := brokerRoot(testProfile, true); err == nil {
		t.Fatal("a world-writable base without the sticky bit was accepted")
	}
	if err := os.Chmod(base, 0o777|os.ModeSticky); err != nil {
		t.Fatal(err)
	}
	if _, err := brokerRoot(testProfile, true); err != nil {
		t.Fatalf("a sticky shared base was refused: %v", err)
	}
}

func TestAgentSpecAllowBypassIsClaudeOnly(t *testing.T) {
	ok := `{"harness":"claude","projectRoot":"/p","dir":"/p","sessionId":"abcdefgh-1","projectId":"x","profileHash":"0123456789abcdef","minVersion":"2.1.335","allowBypass":true}`
	s, err := parseAgentSpec([]byte(ok))
	if err != nil || !s.AllowBypass {
		t.Fatalf("claude spec with allowBypass: %v %+v", err, s)
	}
	bad := `{"harness":"codex","projectRoot":"/p","dir":"/p","sessionId":"abcdefgh-1","projectId":"x","profileHash":"0123456789abcdef","allowBypass":true}`
	if _, err := parseAgentSpec([]byte(bad)); err == nil {
		t.Fatal("a codex spec with allowBypass was accepted")
	}
	plain := testSpec("/work/proj")
	for _, a := range claudeArgv(plain) {
		if a == "--allow-dangerously-skip-permissions" {
			t.Fatal("bypass allowed without allowBypass")
		}
	}
}

func TestAgentSpecIdleMinutesIsBoundedAndOptional(t *testing.T) {
	base := `{"harness":"claude","projectRoot":"/p","dir":"/p","sessionId":"abcdefgh-1","projectId":"x","profileHash":"0123456789abcdef","minVersion":"2.1.335"`
	for name, c := range map[string]struct {
		field string
		idle  time.Duration
		never bool
	}{
		"absent is the default": {"", defaultIdle, false},
		"zero is the default":   {`,"idleMinutes":0`, defaultIdle, false},
		"never":                 {`,"idleMinutes":-1`, defaultIdle, true},
		"two hours":             {`,"idleMinutes":120`, 2 * time.Hour, false},
		"the longest":           {fmt.Sprintf(`,"idleMinutes":%d`, maxIdleMinutes), maxIdleMinutes * time.Minute, false},
	} {
		s, err := parseAgentSpec([]byte(base + c.field + "}"))
		if err != nil {
			t.Errorf("%s: refused: %v", name, err)
			continue
		}
		if idle, never := s.idle(); idle != c.idle || never != c.never {
			t.Errorf("%s: idle %v never %v", name, idle, never)
		}
	}
	for name, field := range map[string]string{
		"below never":    `,"idleMinutes":-2`,
		"too long":       fmt.Sprintf(`,"idleMinutes":%d`, maxIdleMinutes+1),
		"not an integer": `,"idleMinutes":1.5`,
		"a string":       `,"idleMinutes":"never"`,
	} {
		if _, err := parseAgentSpec([]byte(base + field + "}")); err == nil {
			t.Errorf("%s: spec was accepted", name)
		}
	}
}

// The override: a broker started never to be reaped outlives the idle period that stops another,
// and still keeps its files fresh.
func TestABrokerStartedNeverToIdleIsNotReaped(t *testing.T) {
	env := startTestBroker(t, func(c *brokerConfig) { c.Idle = 200 * time.Millisecond; c.NoIdle = true })
	old := time.Now().Add(-time.Hour)
	meta := filepath.Join(env.dir, brokerMetaName)
	if err := os.Chtimes(meta, old, old); err != nil {
		t.Fatal(err)
	}
	time.Sleep(900 * time.Millisecond)
	select {
	case <-env.b.stopped:
		t.Fatal("a broker started never to idle was reaped")
	default:
	}
	st, err := os.Stat(meta)
	if err != nil || time.Since(st.ModTime()) > time.Minute {
		t.Fatalf("the broker's files were not kept fresh: %v %v", err, st)
	}
}
