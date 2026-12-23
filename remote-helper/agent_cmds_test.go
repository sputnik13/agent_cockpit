package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

type helperRun struct {
	out, err string
	code     int
}

type cmdEnv struct {
	base, proj string
}

func newCmdEnv(t *testing.T) cmdEnv {
	t.Helper()
	base := shortDir(t)
	_, _ = stubClaude(t, base)
	proj := filepath.Join(base, "proj")
	if err := os.MkdirAll(proj, 0o755); err != nil {
		t.Fatal(err)
	}
	return cmdEnv{base: base, proj: proj}
}

func (e cmdEnv) dir(profile, id string) string {
	return filepath.Join(e.base, fmt.Sprintf("cockpit-agent-%d", os.Getuid()), profile[:16], id)
}

// run executes the helper (the test binary as main) as an ssh exec channel would.
func (e cmdEnv) run(t *testing.T, stdin string, args ...string) helperRun {
	t.Helper()
	return e.runPath(t, e.base+":/usr/bin:/bin", stdin, args...)
}

func (e cmdEnv) runPath(t *testing.T, path, stdin string, args ...string) helperRun {
	t.Helper()
	shell, _ := markerShell(t)
	cmd := childCmd(t, "helper-0.1.0-test", args, map[string]string{"SHELL": shell, "HOME": e.base, "PATH": path, "AC_TEST_BROKER_BASE": e.base}, "")
	var out, errb bytes.Buffer
	cmd.Stdin, cmd.Stdout, cmd.Stderr = strings.NewReader(stdin), &out, &errb
	err := cmd.Run()
	return helperRun{out: out.String(), err: errb.String(), code: exitCode(t, err)}
}

func (e cmdEnv) spec(t *testing.T) string {
	t.Helper()
	raw, _ := json.Marshal(testSpec(e.proj))
	return string(raw)
}

// reap makes sure a test never leaves a broker or its binary behind, whatever failed.
func (e cmdEnv) reap(t *testing.T, id string) {
	t.Cleanup(func() {
		dir := e.dir(testProfile, id)
		var m brokerMeta
		raw, err := os.ReadFile(filepath.Join(dir, brokerMetaName))
		if err != nil || json.Unmarshal(raw, &m) != nil {
			return
		}
		if conn, _, _, err := dialBroker(dir, brokerRequest{Op: "stop"}); err == nil {
			conn.Close()
		}
		time.Sleep(100 * time.Millisecond)
		if processAlive(m.Child) {
			_ = syscall.Kill(-m.Child, syscall.SIGKILL)
		}
		if processAlive(m.Pid) {
			_ = syscall.Kill(m.Pid, syscall.SIGKILL)
		}
	})
}

func (e cmdEnv) start(t *testing.T, id string) {
	t.Helper()
	e.reap(t, id)
	if r := e.run(t, e.spec(t), "agent-start", "--id", id); r.code != 0 || !strings.Contains(r.out, `"ok":true`) {
		t.Fatalf("agent-start: code %d out %q err %q", r.code, r.out, r.err)
	}
}

func (e cmdEnv) list(t *testing.T, profile string) []listedBroker {
	t.Helper()
	r := e.run(t, "", "agent-list", "--profile", profile)
	var res struct {
		Brokers []listedBroker `json:"brokers"`
	}
	if r.code != 0 || json.Unmarshal([]byte(r.out), &res) != nil {
		t.Fatalf("agent-list: code %d out %q err %q", r.code, r.out, r.err)
	}
	return res.Brokers
}

func eventually(t *testing.T, what string, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(8 * time.Second)
	for !ok() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out: %s", what)
		}
		time.Sleep(25 * time.Millisecond)
	}
}

const otherProfile = "fedcba9876543210"

func TestAgentStartLaunchesABrokerThatOutlivesItsStarter(t *testing.T) {
	e := newCmdEnv(t)
	e.start(t, "startbrk1") // the starter has exited by the time this returns
	dir := e.dir(testProfile, "startbrk1")

	var m brokerMeta
	raw, err := os.ReadFile(filepath.Join(dir, brokerMetaName))
	if err != nil || json.Unmarshal(raw, &m) != nil {
		t.Fatalf("metadata: %v %s", err, raw)
	}
	if sid, err := getsid(m.Pid); err != nil || sid != m.Pid {
		t.Fatalf("the broker is not its own session: sid %d pid %d (%v)", sid, m.Pid, err)
	}
	a := attach(t, dir, 0)
	a.expect(t, "1 ready")
	a.send("hello")
	a.expect(t, "2 echo:hello")

	got := e.list(t, testProfile)
	if len(got) != 1 || got[0].ID != "startbrk1" || got[0].Harness != "claude" || got[0].ProjectID != "p1" ||
		!got[0].Live || !got[0].Reachable || !got[0].Attached || got[0].Exited || got[0].NextSeq != 3 {
		t.Fatalf("agent-list: %+v", got)
	}
	a.conn.Close()
	eventually(t, "the list notices the client left", func() bool { return !e.list(t, testProfile)[0].Attached })
}

func TestAgentListShowsOnlyThisProfile(t *testing.T) {
	e := newCmdEnv(t)
	e.start(t, "profbrk01")
	if got := e.list(t, otherProfile); len(got) != 0 {
		t.Fatalf("another profile sees %+v", got)
	}
	// A broker of the same 16-character prefix but a different full hash is not listed either.
	if got := e.list(t, testProfile+"ff"); len(got) != 0 {
		t.Fatalf("a profile that only shares the directory prefix sees %+v", got)
	}
}

func TestAgentStopEndsTheBinaryAndTheBrokerDirectory(t *testing.T) {
	e := newCmdEnv(t)
	e.start(t, "stopbrk01")
	dir := e.dir(testProfile, "stopbrk01")
	var m brokerMeta
	raw, _ := os.ReadFile(filepath.Join(dir, brokerMetaName))
	_ = json.Unmarshal(raw, &m)
	if !processAlive(m.Child) {
		t.Fatal("the binary is not running")
	}

	// Unknown, and another profile's: nothing happens.
	if r := e.run(t, "", "agent-stop", "--profile", testProfile, "--id", "nothere01"); r.code == 0 {
		t.Fatalf("stopping an unknown broker succeeded: %q", r.out)
	}
	for _, p := range []string{otherProfile, testProfile + "ff"} { // the second shares the directory prefix
		if r := e.run(t, "", "agent-stop", "--profile", p, "--id", "stopbrk01"); r.code == 0 {
			t.Fatalf("profile %s stopped this broker: %q", p, r.out)
		}
	}
	if !processAlive(m.Child) {
		t.Fatal("a refused stop ended the binary")
	}

	if r := e.run(t, "", "agent-stop", "--profile", testProfile, "--id", "stopbrk01"); r.code != 0 {
		t.Fatalf("agent-stop: %d %q %q", r.code, r.out, r.err)
	}
	if _, err := os.Lstat(dir); !os.IsNotExist(err) {
		t.Fatalf("the broker directory is still there: %v", err)
	}
	eventually(t, "the binary is gone", func() bool { return !processAlive(m.Child) })
	eventually(t, "the broker is gone", func() bool { return !processAlive(m.Pid) })
}

func TestAgentCollectRemovesOnlyEndedBrokersOfItsProfile(t *testing.T) {
	e := newCmdEnv(t)
	e.start(t, "livebrk01")
	e.start(t, "endedbrk1")
	a := attach(t, e.dir(testProfile, "endedbrk1"), 0)
	a.expect(t, "1 ready")
	a.send("fin") // the stub answers "last" and exits
	a.expect(t, "2 last")
	a.expect(t, "exit 3")
	a.conn.Close()

	// Another profile's collect touches neither.
	for _, p := range []string{otherProfile, testProfile + "ff"} { // the second shares the directory prefix
		if r := e.run(t, "", "agent-collect", "--profile", p); r.code != 0 || !strings.Contains(r.out, `"collected":[]`) {
			t.Fatalf("collect of profile %s: %d %q %q", p, r.code, r.out, r.err)
		}
	}
	if got := e.list(t, testProfile); len(got) != 2 {
		t.Fatalf("another profile's collect changed this one: %+v", got)
	}

	r := e.run(t, "", "agent-collect", "--profile", testProfile)
	if r.code != 0 || !strings.Contains(r.out, `"endedbrk1"`) || strings.Contains(r.out, "livebrk01") {
		t.Fatalf("collect: %d %q %q", r.code, r.out, r.err)
	}
	eventually(t, "the ended broker is gone", func() bool {
		_, err := os.Lstat(e.dir(testProfile, "endedbrk1"))
		return os.IsNotExist(err)
	})
	got := e.list(t, testProfile)
	if len(got) != 1 || got[0].ID != "livebrk01" || !got[0].Live || got[0].Exited {
		t.Fatalf("the live broker did not survive collection: %+v", got)
	}
}

func TestAgentStartFailuresSayWhyAndLeaveNothingBehind(t *testing.T) {
	e := newCmdEnv(t)
	root := filepath.Dir(e.dir(testProfile, "x"))

	// No binary on the PATH.
	if r := e.runPath(t, "/usr/bin:/bin", e.spec(t), "agent-start", "--id", "nobinary01"); r.code == 0 || r.err == "" {
		t.Fatalf("a missing binary: %d %q", r.code, r.err)
	}
	// A spec that carries something it must not.
	bad := strings.Replace(e.spec(t), `"harness":"claude"`, `"harness":"claude","args":["--settings","/x"]`, 1)
	if r := e.run(t, bad, "agent-start", "--id", "badspec001"); r.code != 2 || !strings.Contains(r.err, "unknown field") {
		t.Fatalf("a spec with argv: %d %q", r.code, r.err)
	}
	// An id that is not a name.
	if r := e.run(t, e.spec(t), "agent-start", "--id", "../escape1"); r.code != 2 {
		t.Fatalf("a path as id: %d %q", r.code, r.err)
	}
	// A second start with a live id is refused and the first is untouched.
	e.start(t, "dupbrk0001")
	if r := e.run(t, e.spec(t), "agent-start", "--id", "dupbrk0001"); r.code == 0 || !strings.Contains(r.err, "already exists") {
		t.Fatalf("a duplicate id: %d %q", r.code, r.err)
	}
	a := attach(t, e.dir(testProfile, "dupbrk0001"), 0)
	a.expect(t, "1 ready")

	entries, _ := os.ReadDir(root)
	for _, en := range entries {
		if en.Name() != "dupbrk0001" {
			t.Errorf("a failed start left %q behind", en.Name())
		}
	}
}

func TestAgentCommandsRefuseUnknownAndMissingArguments(t *testing.T) {
	e := newCmdEnv(t)
	for _, args := range [][]string{
		{"agent-list"},
		{"agent-list", "--profile", "NOT-HEX!"},
		{"agent-list", "--profile", testProfile, "--bogus", "x"},
		{"agent-stop", "--profile", testProfile},
		{"agent-collect", "--profile", testProfile, "--id", "abcdefgh1"},
		{"agent-start"},
	} {
		if r := e.run(t, "", args...); r.code != 2 {
			t.Errorf("%v: code %d %q", args, r.code, r.err)
		}
	}
}

func TestABrokerWhoseProcessIdIsReusedIsCollectedAndStoppable(t *testing.T) {
	e := newCmdEnv(t)
	// A broker directory whose recorded pid is alive (this test process) but nothing listens:
	// the pid was reused after the broker died.
	root := filepath.Dir(e.dir(testProfile, "x"))
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"reusedpid1", "reusedpid2"} {
		d := e.dir(testProfile, id)
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
		// A crash leaves its socket file behind with nothing listening.
		ln, err := net.Listen("unix", filepath.Join(d, brokerSocketName))
		if err != nil {
			t.Fatal(err)
		}
		ln.(*net.UnixListener).SetUnlinkOnClose(false)
		ln.Close()
		meta := fmt.Sprintf(`{"id":%q,"pid":%d,"profileHash":%q}`, id, os.Getpid(), testProfile)
		for name, body := range map[string]string{"meta.json": meta, "key": "k"} {
			if err := os.WriteFile(filepath.Join(d, name), []byte(body), 0o600); err != nil {
				t.Fatal(err)
			}
		}
	}
	if r := e.run(t, "", "agent-stop", "--profile", testProfile, "--id", "reusedpid1"); r.code != 0 {
		t.Fatalf("stop: %d %q", r.code, r.err)
	}
	if r := e.run(t, "", "agent-collect", "--profile", testProfile); r.code != 0 || !strings.Contains(r.out, "reusedpid2") {
		t.Fatalf("collect: %d %q %q", r.code, r.out, r.err)
	}
	for _, id := range []string{"reusedpid1", "reusedpid2"} {
		if _, err := os.Lstat(e.dir(testProfile, id)); !os.IsNotExist(err) {
			t.Errorf("%s was left", id)
		}
	}
}

func TestABrokerThatIsStoppingIsNeverRemovedFromUnderIt(t *testing.T) {
	e := newCmdEnv(t)
	root := filepath.Dir(e.dir(testProfile, "x"))
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	// A live pid, a key and meta, but no socket: a broker that has closed its listener and
	// is waiting for its binary to end.
	d := e.dir(testProfile, "stopping01")
	if err := os.Mkdir(d, 0o700); err != nil {
		t.Fatal(err)
	}
	meta := fmt.Sprintf(`{"id":"stopping01","pid":%d,"profileHash":%q}`, os.Getpid(), testProfile)
	for name, body := range map[string]string{"meta.json": meta, "key": "k"} {
		if err := os.WriteFile(filepath.Join(d, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if r := e.run(t, "", "agent-collect", "--profile", testProfile); r.code != 0 || strings.Contains(r.out, "stopping01") {
		t.Fatalf("collect took a stopping broker: %d %q", r.code, r.out)
	}
	if _, err := os.Lstat(d); err != nil {
		t.Fatalf("the directory of a stopping broker was removed: %v", err)
	}
}

func TestAgentListCarriesRootAndTitle(t *testing.T) {
	e := newCmdEnv(t)
	e.reap(t, "titlebrk1")
	spec := testSpec(e.proj)
	spec.Title = "Fix the build"
	raw, _ := json.Marshal(spec)
	if r := e.run(t, string(raw), "agent-start", "--id", "titlebrk1"); r.code != 0 {
		t.Fatalf("agent-start: %+v", r)
	}
	got := e.list(t, testProfile)
	real, _ := filepath.EvalSymlinks(spec.ProjectRoot) // the helper lists the resolved root
	if len(got) != 1 || got[0].Title != "Fix the build" || got[0].Root != real {
		t.Fatalf("agent-list: %+v (want root %q)", got, real)
	}
}

func TestAgentSpecRefusesABadTitle(t *testing.T) {
	e := newCmdEnv(t)
	for name, title := range map[string]string{"control": "a\nb", "long": strings.Repeat("x", 201)} {
		spec := testSpec(e.proj)
		spec.Title = title
		raw, _ := json.Marshal(spec)
		if r := e.run(t, string(raw), "agent-start", "--id", "badtitle1"); r.code == 0 || !strings.Contains(r.err, "title is not valid") {
			t.Fatalf("%s: %+v", name, r)
		}
	}
}

func TestAgentSessionRecordsTheHarnessSessionId(t *testing.T) {
	e := newCmdEnv(t)
	e.start(t, "sessbrk01")
	r := e.run(t, "", "agent-session", "--profile", testProfile, "--id", "sessbrk01", "--session", "thread-abc-123")
	if r.code != 0 || !strings.Contains(r.out, `"ok":true`) {
		t.Fatalf("agent-session: %+v", r)
	}
	if got := e.list(t, testProfile); len(got) != 1 || got[0].SessionID != "thread-abc-123" {
		t.Fatalf("agent-list after: %+v", got)
	}
	// Nothing else about the session changed, and a bad id, an unknown broker and
	// another profile change nothing.
	for _, args := range [][]string{
		{"agent-session", "--profile", testProfile, "--id", "sessbrk01", "--session", "bad id!"},
		{"agent-session", "--profile", testProfile, "--id", "sessbrk01"},
		{"agent-session", "--profile", testProfile, "--id", "nosuchbrk1", "--session", "thread-abc-124"},
		{"agent-session", "--profile", otherProfile, "--id", "sessbrk01", "--session", "thread-abc-125"},
		{"agent-stop", "--profile", testProfile, "--id", "sessbrk01", "--session", "thread-abc-126"},
	} {
		if r := e.run(t, "", args...); r.code == 0 {
			t.Fatalf("%v succeeded: %+v", args, r)
		}
	}
	got := e.list(t, testProfile)
	if len(got) != 1 || got[0].SessionID != "thread-abc-123" || got[0].Harness != "claude" || !got[0].Live {
		t.Fatalf("agent-list after refusals: %+v", got)
	}
}
