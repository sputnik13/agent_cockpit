package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

const testPiSession = "0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b"

// fakePi writes a `pi` stand-in into dir: `--version` prints version (and records its environment);
// `--mode rpc` records its arguments and environment, answers get_state with a response that holds
// a model object, echoes any other line as an event, and on "die" writes an error naming a path to
// stderr and exits 1.
func fakePi(t *testing.T, dir, version string) (argsFile, envFile, versionEnv string) {
	t.Helper()
	argsFile, envFile, versionEnv = filepath.Join(dir, "pi.args"), filepath.Join(dir, "pi.env"), filepath.Join(dir, "pi.version-env")
	script := `#!/bin/sh
if [ "$1" = --version ]; then env > '` + versionEnv + `'; printf '%s\n' '` + version + `'; exit 0; fi
for a in "$@"; do printf '%s\n' "$a"; done > '` + argsFile + `'
env > '` + envFile + `'
echo '{"type":"agent_settled","aborted":false}'
while IFS= read -r l; do
  case "$l" in
    *get_state*) echo '{"type":"response","id":"n1-1","command":"get_state","success":true,"data":{"model":{"id":"m","baseUrl":"https://secret.example","headers":{"x-key":"secret"}}}}' ;;
    die) echo 'Error: cannot read /home/someone/.pi/agent/settings.json: bad' >&2; exit 1 ;;
    *) printf '{"type":"event","echo":%s}\n' "$l" ;;
  esac
done
`
	if err := os.WriteFile(filepath.Join(dir, "pi"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return argsFile, envFile, versionEnv
}

func piSpec(root, access string) agentSpec {
	return agentSpec{Harness: "pi", ProjectRoot: root, Dir: root, SessionID: testPiSession, ProjectID: "p1", ProfileHash: testProfile, ToolAccess: access, MinVersion: "1.10.0"}
}

// PT10: the argv is the shared fixture's; the spec is strict about Pi's fields.
func TestPiArgvEqualsTheAdapterFixture(t *testing.T) {
	var fx struct {
		Cases []struct {
			Name       string   `json:"name"`
			ToolAccess string   `json:"toolAccess"`
			SessionID  string   `json:"sessionId"`
			Argv       []string `json:"argv"`
		} `json:"cases"`
	}
	readFixture(t, "../../agent/fixtures/pi-broker-argv.json", &fx)
	if len(fx.Cases) != 2 {
		t.Fatalf("want both levels in the fixture, got %d cases", len(fx.Cases))
	}
	for _, c := range fx.Cases {
		s := piSpec("/w", c.ToolAccess)
		s.SessionID = c.SessionID
		got, err := brokerArgv(s)
		if err != nil || !reflect.DeepEqual(got, c.Argv) {
			t.Errorf("%s\n got %q (%v)\nwant %q", c.Name, got, err, c.Argv)
		}
		if slices.Contains(got, "--session") || slices.Contains(got, "--no-extensions") {
			t.Errorf("%s: a forbidden flag in %q", c.Name, got)
		}
	}
}

func TestPiSpecIsStrict(t *testing.T) {
	ok := func(mut func(m map[string]any)) error {
		raw, _ := json.Marshal(piSpec("/w", piToolsConfigured))
		var m map[string]any
		_ = json.Unmarshal(raw, &m)
		mut(m)
		raw, _ = json.Marshal(m)
		_, err := parseAgentSpec(raw)
		return err
	}
	if err := ok(func(map[string]any) {}); err != nil {
		t.Fatalf("a valid Pi spec was refused: %v", err)
	}
	for name, mut := range map[string]func(map[string]any){
		"no toolAccess":           func(m map[string]any) { delete(m, "toolAccess") },
		"an unknown level":        func(m map[string]any) { m["toolAccess"] = "read-only" },
		"an unknown key":          func(m map[string]any) { m["args"] = []string{"--approve"} },
		"a partial id":            func(m map[string]any) { m["sessionId"] = "0b6f4d2e" },
		"an uppercase id":         func(m map[string]any) { m["sessionId"] = strings.ToUpper(testPiSession) },
		"an id that is an option": func(m map[string]any) { m["sessionId"] = "--session=x" },
		"a resume flag":           func(m map[string]any) { m["resume"] = true },
		"a bypass flag":           func(m map[string]any) { m["allowBypass"] = true },
		"a trust override":        func(m map[string]any) { m["trustKeys"] = []string{"/w"}; m["trustLevel"] = "trusted" },
		"no minVersion":           func(m map[string]any) { delete(m, "minVersion") },
		"a bad minVersion":        func(m map[string]any) { m["minVersion"] = "latest" },
	} {
		if ok(mut) == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	for _, h := range []string{"claude", "codex"} {
		raw, _ := json.Marshal(map[string]any{"harness": h, "projectRoot": "/w", "dir": "/w", "sessionId": testPiSession, "projectId": "p1", "profileHash": testProfile, "toolAccess": piToolsConfigured})
		if _, err := parseAgentSpec(raw); err == nil {
			t.Errorf("%s accepted a Pi field", h)
		}
	}
}

// PT11: the environment of the start and of the version check.
func TestPiEnvironmentDropsLoaderAndOuterSessionVariables(t *testing.T) {
	base := []string{"PATH=/x", "HOME=/h", "NODE_OPTIONS=--require /x", "LD_PRELOAD=/x.so", "DYLD_INSERT_LIBRARIES=/x",
		"AI_AGENT=pi", "PI_CODING_AGENT=1", "PI_SESSION_ID=a", "PI_SESSION_FILE=/f", "PI_PROVIDER=p", "PI_MODEL=m", "PI_REASONING_LEVEL=high",
		"PI_CODING_AGENT_DIR=/h/.pi/agent", "ANTHROPIC_API_KEY=k", "OPENAI_API_KEY=k2"}
	want := []string{"PATH=/x", "HOME=/h", "PI_CODING_AGENT_DIR=/h/.pi/agent", "ANTHROPIC_API_KEY=k", "OPENAI_API_KEY=k2"}
	if got := piEnv(base); !reflect.DeepEqual(got, want) {
		t.Fatalf("pi environment\n got %q\nwant %q", got, want)
	}
	env, err := harnessEnv(piSpec("/w", piToolsConfigured), base)
	if err != nil || !reflect.DeepEqual(env, want) {
		t.Fatalf("the broker's Pi environment: %q %v", env, err)
	}
}

func TestPiVersionCheckRunsUnderTheSameEnvironment(t *testing.T) {
	dir := shortDir(t)
	_, _, versionEnv := fakePi(t, dir, "1.10.0")
	t.Setenv("PATH", dir+":/usr/bin:/bin")
	t.Setenv("NODE_OPTIONS", "--require /evil.js")
	t.Setenv("PI_SESSION_ID", "outer")
	t.Setenv("PI_CODING_AGENT_DIR", "/kept")
	if r := checkPi("1.10.0"); r != "" {
		t.Fatalf("an equal version was refused: %q", r)
	}
	raw, _ := os.ReadFile(versionEnv)
	if s := string(raw); strings.Contains(s, "NODE_OPTIONS") || strings.Contains(s, "PI_SESSION_ID=") || !strings.Contains(s, "PI_CODING_AGENT_DIR=/kept") {
		t.Fatalf("pi --version ran with %q", s)
	}
}

func TestPiVersionCheckComparesNumerically(t *testing.T) {
	for _, c := range []struct {
		have, want string
	}{
		{"1.10.0", ""}, {"1.11.2", ""}, {"2.0.0", ""}, {"v1.10.3-beta", ""},
		{"1.9.9", "pi-refused: too-old 1.9.9 1.10.0"}, {"0.70.0", "pi-refused: too-old 0.70.0 1.10.0"},
		{"pi version unknown", piRefusedUnreadable}, {"", piRefusedUnreadable},
	} {
		dir := shortDir(t)
		fakePi(t, dir, c.have)
		t.Setenv("PATH", dir+":/usr/bin:/bin")
		if got := checkPi("1.10.0"); got != c.want {
			t.Errorf("version %q: got %q, want %q", c.have, got, c.want)
		}
	}
}

// PT12: refused starts say why in fixed words, name no path and leave nothing behind.
func TestPiStartRefusalsHoldNoPathAndLeaveNothingBehind(t *testing.T) {
	cases := []struct {
		name, version, want string
		install, broken     bool
	}{
		{name: "missing", want: piRefusedNotFound},
		{name: "too old", version: "1.8.0", install: true, want: "pi-refused: too-old 1.8.0 1.10.0"},
		{name: "unreadable", version: "garbage", install: true, want: piRefusedUnreadable},
		{name: "cannot run", install: true, broken: true, want: piRefusedUnreadable},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := newCmdEnv(t)
			bin := shortDir(t)
			if c.install {
				fakePi(t, bin, c.version)
			}
			if c.broken { // what a missing node looks like: the launcher cannot run
				_ = os.WriteFile(filepath.Join(bin, "pi"), []byte("#!/nonexistent/node\n"), 0o755)
			}
			raw, _ := json.Marshal(piSpec(e.proj, piToolsConfigured))
			r := e.runPath(t, bin+":/usr/bin:/bin", string(raw), "agent-start", "--id", "pirefuse01")
			if r.code == 0 || !strings.Contains(r.err, c.want) {
				t.Fatalf("code %d err %q, want %q", r.code, r.err, c.want)
			}
			if strings.Contains(r.err, "/") {
				t.Fatalf("the refusal names a path: %q", r.err)
			}
			if _, err := os.Stat(filepath.Dir(e.dir(testProfile, "x"))); err == nil {
				entries, _ := os.ReadDir(filepath.Dir(e.dir(testProfile, "x")))
				if len(entries) > 0 {
					t.Fatalf("a refused start left %d entries behind", len(entries))
				}
			}
		})
	}
}

func TestPiStartRunsTheTypedArgvInTheApprovedDirectory(t *testing.T) {
	for _, access := range []string{piToolsConfigured, piToolsReadOnly} {
		t.Run(access, func(t *testing.T) {
			e := newCmdEnv(t)
			bin := shortDir(t)
			argsFile, envFile, _ := fakePi(t, bin, "1.10.0")
			raw, _ := json.Marshal(piSpec(e.proj, access))
			e.reap(t, "pistart001")
			r := e.runPath(t, bin+":/usr/bin:/bin", string(raw), "agent-start", "--id", "pistart001")
			if r.code != 0 {
				t.Fatalf("agent-start: %d %q", r.code, r.err)
			}
			eventually(t, "pi started", func() bool { _, err := os.Stat(envFile); return err == nil })
			got, _ := os.ReadFile(argsFile)
			want := []string{"--mode", "rpc", "--session-id", testPiSession}
			if access == piToolsReadOnly {
				want = append(want, piReadOnlyArgs...)
			}
			if strings.TrimSpace(string(got)) != strings.Join(want, "\n") {
				t.Fatalf("argv\n%s\nwant %q", got, want)
			}
		})
	}
}

// startPiBroker runs a broker over the fake Pi.
func startPiBroker(t *testing.T) brokerEnv {
	t.Helper()
	bin := shortDir(t)
	fakePi(t, bin, "1.10.0")
	return startTestBroker(t, func(c *brokerConfig) {
		c.Spec = piSpec(c.Spec.Dir, piToolsConfigured)
		c.Binary = filepath.Join(bin, "pi")
	})
}

// PT13: an answer reaches the attached view only and is never stored.
func TestPiAnswersReachTheAttachedViewAndNeverTheRing(t *testing.T) {
	env := startPiBroker(t)
	a := attach(t, env.dir, 0)
	a.expect(t, `1 {"type":"agent_settled","aborted":false}`)
	a.send(`{"type":"get_state","id":"n1-1"}`)
	a.expect(t, `0 {"type":"response","id":"n1-1","command":"get_state","success":true,"data":{"model":{"id":"m","baseUrl":"https://secret.example","headers":{"x-key":"secret"}}}}`)
	a.send(`{"n":2}`)
	a.expect(t, `2 {"type":"event","echo":{"n":2}}`)
	ring, err := os.ReadFile(filepath.Join(env.dir, brokerRingName))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(ring), "secret") || strings.Contains(string(ring), `"response"`) {
		t.Fatalf("the ring holds an answer: %q", ring)
	}
	if !strings.Contains(string(ring), `"echo"`) {
		t.Fatalf("the ring lost an event: %q", ring)
	}
	// A later view never sees the earlier answer.
	b := attach(t, env.dir, 0)
	b.expect(t, `1 {"type":"agent_settled","aborted":false}`)
	b.expect(t, `2 {"type":"event","echo":{"n":2}}`)
	select {
	case l := <-b.lines:
		t.Fatalf("a replay carried %q", l)
	case <-time.After(200 * time.Millisecond):
	}
}

func TestPiExitCarriesStderrsFirstLineWithoutPaths(t *testing.T) {
	env := startPiBroker(t)
	a := attach(t, env.dir, 0)
	a.expect(t, `1 {"type":"agent_settled","aborted":false}`)
	a.send("die")
	a.expect(t, `2 {"type":"broker_exit","stderr":"Error: cannot read [path] bad"}`)
	a.expect(t, "exit 1")
}

func TestCleanStderrLineClipsAndRemovesPaths(t *testing.T) {
	if got := cleanStderrLine("open ~/x and C:\\y and /z/w ok"); got != "open [path] and [path] and [path] ok" {
		t.Fatalf("got %q", got)
	}
	if got := cleanStderrLine(strings.Repeat("é", 500)); len([]rune(got)) != maxStderrLine+3 {
		t.Fatalf("not clipped: %d", len([]rune(got)))
	}
}

// piSessionFile writes a session file in Pi's format: a header, then entries linked by parentId.
func piSessionFile(t *testing.T, dir, cwd, id string, entries []string) string {
	t.Helper()
	path := filepath.Join(dir, "2026-12-19T10-00-00-000Z_"+id+".jsonl")
	lines := []string{fmt.Sprintf(`{"type":"session","version":3,"id":%q,"timestamp":"2026-12-19T10:00:00.000Z","cwd":%q}`, id, cwd)}
	lines = append(lines, entries...)
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func piEntry(id, parent, role, text string) string {
	p := "null"
	if parent != "" {
		p = fmt.Sprintf("%q", parent)
	}
	if role == "" { // an entry that is not a message
		return fmt.Sprintf(`{"type":"model_change","id":%q,"parentId":%s,"provider":"x","modelId":"y"}`, id, p)
	}
	return fmt.Sprintf(`{"type":"message","id":%q,"parentId":%s,"timestamp":"2026-12-19T10:00:01.000Z","message":{"role":%q,"content":[{"type":"text","text":%q}]}}`, id, p, role, text)
}

func runPiHistoryCmd(t *testing.T, args ...string) (int, map[string]any, string) {
	t.Helper()
	var out, errb strings.Builder
	code := runAgentHistory(append([]string{"pi"}, args...), &out, &errb)
	var m map[string]any
	_ = json.Unmarshal([]byte(out.String()), &m)
	return code, m, out.String() + errb.String()
}

// PT14: the newest messages of the chain, within the budgets; every check on the path.
func TestPiHistoryReadsTheChainOfAFileWrittenInPisFormat(t *testing.T) {
	proj := realPathOf(shortDir(t))
	sessions := shortDir(t)
	path := piSessionFile(t, sessions, proj, testPiSession, []string{
		piEntry("a1", "", "", ""),
		piEntry("u1", "a1", "user", "hello"),
		piEntry("x1", "u1", "assistant", "abandoned branch"),
		piEntry("s1", "u1", "assistant", "hi"),
		piEntry("t1", "s1", "toolResult", "ran"),
		piEntry("u2", "t1", "user", "again"),
	})
	code, m, raw := runPiHistoryCmd(t, proj, testPiSession, path)
	if code != 0 {
		t.Fatalf("code %d: %s", code, raw)
	}
	var ids, types []string
	for _, x := range m["messages"].([]any) {
		msg := x.(map[string]any)
		ids = append(ids, msg["uuid"].(string))
		types = append(types, msg["type"].(string))
	}
	if strings.Join(ids, ",") != "u1,s1,t1,u2" || strings.Join(types, ",") != "user,assistant,toolResult,user" || m["total"].(float64) != 4 {
		t.Fatalf("messages %v %v total %v", ids, types, m["total"])
	}
}

func TestPiHistoryKeepsTheNewestWithinTheMessageBudget(t *testing.T) {
	proj := realPathOf(shortDir(t))
	var entries []string
	parent := ""
	for i := range historyMessages + 50 {
		id := fmt.Sprintf("m%03d", i)
		entries = append(entries, piEntry(id, parent, "user", "x"))
		parent = id
	}
	path := piSessionFile(t, shortDir(t), proj, testPiSession, entries)
	code, m, raw := runPiHistoryCmd(t, proj, testPiSession, path)
	msgs, _ := m["messages"].([]any)
	if code != 0 || len(msgs) != historyMessages || m["total"].(float64) != float64(historyMessages+50) {
		t.Fatalf("code %d kept %d total %v: %.300s", code, len(msgs), m["total"], raw)
	}
	if last := msgs[len(msgs)-1].(map[string]any)["uuid"]; last != fmt.Sprintf("m%03d", historyMessages+49) {
		t.Fatalf("the newest message is %v", last)
	}
}

func TestPiHistoryRefusesAnUntrustedPath(t *testing.T) {
	proj := realPathOf(shortDir(t))
	other := realPathOf(shortDir(t))
	sessions := shortDir(t)
	good := piSessionFile(t, sessions, proj, testPiSession, []string{piEntry("u1", "", "user", "hello")})
	if code, _, raw := runPiHistoryCmd(t, proj, testPiSession, good); code != 0 {
		t.Fatalf("the good file was refused: %s", raw)
	}
	link := filepath.Join(sessions, "link_"+testPiSession+".jsonl")
	if err := os.Symlink(good, link); err != nil {
		t.Fatal(err)
	}
	wrongName := filepath.Join(sessions, "x_"+strings.Repeat("0", 8)+".jsonl")
	_ = os.WriteFile(wrongName, []byte("{}"), 0o600)
	otherID := "11111111-2222-4333-8444-555555555555"
	otherDir := shortDir(t)
	wrongID := piSessionFile(t, otherDir, proj, otherID, nil)
	renamed := filepath.Join(otherDir, "r_"+testPiSession+".jsonl")
	if err := os.Rename(wrongID, renamed); err != nil {
		t.Fatal(err)
	}
	wrongCwd := piSessionFile(t, shortDir(t), other, testPiSession, nil)
	noHeader := filepath.Join(shortDir(t), "h_"+testPiSession+".jsonl")
	_ = os.WriteFile(noHeader, []byte(piEntry("u1", "", "user", "x")+"\n"), 0o600)
	dirAsFile := filepath.Join(shortDir(t), "d_"+testPiSession+".jsonl")
	_ = os.Mkdir(dirAsFile, 0o700)

	for name, path := range map[string]string{
		"relative":             "sessions/x_" + testPiSession + ".jsonl",
		"not clean":            sessions + "/../" + filepath.Base(sessions) + "/" + filepath.Base(good),
		"a link":               link,
		"a wrong name":         wrongName,
		"another session's id": renamed,
		"another directory":    wrongCwd,
		"no header":            noHeader,
		"not a regular file":   dirAsFile,
	} {
		code, m, raw := runPiHistoryCmd(t, proj, testPiSession, path)
		if code != 1 || m["error"] != historyUnreadable {
			t.Errorf("%s: code %d answer %s", name, code, raw)
		}
		if reason, _ := m["reason"].(string); strings.Contains(reason, "/") {
			t.Errorf("%s: the reason names a path: %q", name, reason)
		}
	}
	missing := filepath.Join(sessions, "gone_"+testPiSession+".jsonl")
	if code, m, raw := runPiHistoryCmd(t, proj, testPiSession, missing); code != 1 || m["error"] != historyNoSession {
		t.Errorf("a missing file: %s", raw)
	}
	if code, _, _ := runPiHistoryCmd(t, proj, "not-a-uuid", good); code != 2 {
		t.Errorf("a bad id: code %d", code)
	}
}

func TestPiHistoryRefusesAFileOfAnotherUser(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root owns every file it can chown")
	}
	// No file of another user can carry the session's name in a test, so the check that
	// openPiSession runs is shown on a root-owned regular file.
	st, err := os.Stat("/etc/hosts")
	if err != nil {
		t.Skip("no root-owned file to check against")
	}
	if fail := ownRegularFile(st); fail == nil || !strings.Contains(fail.reason, "another user") {
		t.Fatalf("a root-owned file passed the owner check: %v", fail)
	}
}
