package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// Wave A3 (ranks 34, 35, 37): the helper's own short agy runs. No test runs agy: runAgyOneShotStub
// stands in for `agy acp` and `agy usage --json`, run as the test binary itself through an `agy`
// script on PATH. It logs its argv, its directory, its environment's ANTIGRAVITY_ names and every
// line it reads to AC_STUB_LOG.

const testAgyFork = "0d1e2f3a-4b5c-4d6e-8f70-8192a3b4c5d6"

func runAgyOneShotStub() {
	logf, _ := os.OpenFile(os.Getenv("AC_STUB_LOG"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	defer logf.Close()
	wd, _ := os.Getwd()
	fmt.Fprintf(logf, "argv %s\ncwd %s\n", strings.Join(os.Args[1:], " "), wd)
	for _, kv := range os.Environ() {
		if strings.HasPrefix(kv, "ANTIGRAVITY_") {
			fmt.Fprintf(logf, "env %s\n", kv)
		}
	}
	if len(os.Args) >= 2 && os.Args[1] == "usage" {
		raw, _ := os.ReadFile(os.Getenv("AC_STUB_USAGE"))
		os.Stdout.Write(raw)
		fmt.Fprintln(os.Stderr, "signed in as someone@example.com")
		if os.Getenv("AC_STUB_USAGE_FAIL") == "1" {
			os.Exit(3)
		}
		if os.Getenv("AC_STUB_HANG") == "1" {
			time.Sleep(time.Hour)
		}
		return
	}
	out := bufio.NewWriter(os.Stdout)
	emit := func(s string) { fmt.Fprintln(out, s); out.Flush() }
	var pages []json.RawMessage
	if p := os.Getenv("AC_STUB_LIST"); p != "" {
		raw, _ := os.ReadFile(p)
		_ = json.Unmarshal(raw, &pages)
	}
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		line := sc.Text()
		fmt.Fprintf(logf, "line %s\n", line)
		var m struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params struct {
				Cursor string `json:"cursor"`
			} `json:"params"`
		}
		_ = json.Unmarshal([]byte(line), &m)
		if os.Getenv("AC_STUB_HANG") == "1" && m.Method != "initialize" {
			continue
		}
		switch m.Method {
		case "initialize":
			proto, version, caps := "1", "1.6.1", `{"list":{},"fork":{},"load":{}}`
			if v := os.Getenv("AC_STUB_PROTO"); v != "" {
				proto = v
			}
			if v := os.Getenv("AC_STUB_VERSION"); v != "" {
				version = v
			}
			if v := os.Getenv("AC_STUB_CAPS"); v != "" {
				caps = v
			}
			if os.Getenv("AC_STUB_ASK") == "1" {
				emit(`{"jsonrpc":"2.0","method":"session/request_permission","params":{"sessionId":"x"},"id":"agy-1"}`)
				emit(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"x","update":{"sessionUpdate":"x"}}}`)
			}
			emit(fmt.Sprintf(`{"jsonrpc":"2.0","result":{"protocolVersion":%s,"agentInfo":{"name":"agy","version":%q},"agentCapabilities":{"sessionCapabilities":%s}},"id":%s}`, proto, version, caps, m.ID))
		case "session/list":
			i := 0
			if m.Params.Cursor != "" {
				fmt.Sscanf(m.Params.Cursor, "p%d", &i)
			}
			page := json.RawMessage(`{"sessions":[]}`)
			if i < len(pages) {
				var c bytes.Buffer
				_ = json.Compact(&c, pages[i])
				page = c.Bytes()
			}
			emit(fmt.Sprintf(`{"jsonrpc":"2.0","result":%s,"id":%s}`, page, m.ID))
		case "session/fork":
			if code := os.Getenv("AC_STUB_FORK_ERR"); code != "" {
				emit(fmt.Sprintf(`{"jsonrpc":"2.0","error":{"code":%s,"message":"quota for someone@example.com"},"id":%s}`, code, m.ID))
				continue
			}
			id := testAgyFork
			if v := os.Getenv("AC_STUB_FORK_ID"); v != "" {
				id = v
			}
			emit(fmt.Sprintf(`{"jsonrpc":"2.0","result":{"sessionId":%q,"modes":{"currentModeId":"auto"}},"id":%s}`, id, m.ID))
		default:
			emit(fmt.Sprintf(`{"jsonrpc":"2.0","error":{"code":-32601,"message":"no"},"id":%s}`, m.ID))
		}
	}
}

type agyOneShotEnv struct {
	dir, log string
}

// agyOneShotSetup puts the stand-in `agy` on PATH, with the given AC_STUB_* settings, and an outer
// agy session's variables in the environment (which a short agy must not inherit).
func agyOneShotSetup(t *testing.T, env map[string]string) agyOneShotEnv {
	bin := shortDir(t)
	exe, _ := os.Executable()
	log := filepath.Join(bin, "agy.log")
	script := "#!/bin/sh\nAC_TEST_STUB=agyone AC_STUB_LOG='" + log + "' exec '" + exe + "' \"$@\"\n"
	if err := os.WriteFile(filepath.Join(bin, "agy"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":/usr/bin:/bin")
	t.Setenv("ANTIGRAVITY_CSRF_TOKEN", "outer")
	for k, v := range env {
		t.Setenv(k, v)
	}
	dir := shortDir(t)
	return agyOneShotEnv{dir: dir, log: log}
}

func (e agyOneShotEnv) logLines(t *testing.T) []string {
	raw, _ := os.ReadFile(e.log)
	return strings.Split(strings.TrimSpace(string(raw)), "\n")
}

// sent is the methods the stand-in read, in order, with each line's params.
func (e agyOneShotEnv) sent(t *testing.T) (methods []string, params []map[string]any) {
	for _, l := range e.logLines(t) {
		rest, ok := strings.CutPrefix(l, "line ")
		if !ok {
			continue
		}
		var m struct {
			Method string         `json:"method"`
			Params map[string]any `json:"params"`
		}
		if json.Unmarshal([]byte(rest), &m) != nil {
			t.Fatalf("not JSON: %s", rest)
		}
		methods = append(methods, m.Method)
		params = append(params, m.Params)
	}
	return methods, params
}

func writeJSONFile(t *testing.T, v string) string {
	p := filepath.Join(shortDir(t), "f.json")
	if err := os.WriteFile(p, []byte(v), 0o600); err != nil {
		t.Fatal(err)
	}
	return p
}

func runCmd(f func(args []string, out, stderr *bytes.Buffer) int, args ...string) (int, string, string) {
	var out, errb bytes.Buffer
	code := f(args, &out, &errb)
	return code, out.String(), errb.String()
}

func threadsCmd(args []string, out, stderr *bytes.Buffer) int {
	return runAgentThreads(args, out, stderr)
}
func forkCmd(args []string, out, stderr *bytes.Buffer) int  { return runAgentFork(args, out, stderr) }
func usageCmd(args []string, out, stderr *bytes.Buffer) int { return runAgentUsage(args, out, stderr) }

// ---- Earlier sessions ----

func TestAgyThreadsListsOnlyTheDirectorysSessionsThroughSessionList(t *testing.T) {
	dir := shortDir(t)
	root := realPathOf(dir)
	other := "/elsewhere"
	page := fmt.Sprintf(`[{"sessions":[
		{"sessionId":%q,"cwd":%q,"title":"fix the‮ build\u0007\nnow","updatedAt":"2026-12-20T10:00:00Z"},
		{"sessionId":"0a0a0a0a-0b0b-4c0c-8d0d-0e0e0e0e0e0e","cwd":%q,"title":"another dir","updatedAt":"2026-12-21T10:00:00Z"},
		{"sessionId":"NOT-A-UUID","cwd":%q,"title":"bad id","updatedAt":"2026-12-21T10:00:00Z"},
		{"sessionId":"1a1a1a1a-1b1b-4c1c-8d1d-1e1e1e1e1e1e","title":"no cwd","updatedAt":"2026-12-21T10:00:00Z"},
		{"sessionId":%q,"cwd":%q,"updatedAt":1766400000}
	]}]`, testAgySession, root, other, root, testAgyFork, dir)
	e := agyOneShotSetup(t, map[string]string{"AC_STUB_LIST": writeJSONFile(t, page)})
	code, out, errs := runCmd(threadsCmd, "agy", dir)
	if code != 0 {
		t.Fatalf("agent-threads agy = %d %q", code, errs)
	}
	var res struct {
		Sessions []threadInfo `json:"sessions"`
		Actions  []string     `json:"actions"`
	}
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatal(err)
	}
	want := []threadInfo{
		{ID: testAgySession, Title: "fix the build now", UpdatedAt: time.Date(2026, 12, 20, 10, 0, 0, 0, time.UTC).UnixMilli()},
		{ID: testAgyFork, Title: "", UpdatedAt: 1766400000 * 1000},
	}
	if !reflect.DeepEqual(res.Sessions, want) {
		t.Fatalf("sessions %+v\nwant %+v", res.Sessions, want)
	}
	// agy has no archive or delete over ACP: none is offered.
	if res.Actions == nil || len(res.Actions) != 0 {
		t.Fatalf("actions %v", res.Actions)
	}
	methods, params := e.sent(t)
	if !reflect.DeepEqual(methods, []string{"initialize", "session/list"}) {
		t.Fatalf("agy received %v", methods)
	}
	if !reflect.DeepEqual(params[1], map[string]any{"cwd": root}) {
		t.Fatalf("session/list params %v", params[1])
	}
	lines := strings.Join(e.logLines(t), "\n")
	if !strings.Contains(lines, "argv acp\n") || strings.Contains(lines, "dangerously") {
		t.Fatalf("agy argv:\n%s", lines)
	}
	if !strings.Contains(lines, "cwd "+root+"\n") || strings.Contains(lines, "env ANTIGRAVITY_") {
		t.Fatalf("agy's directory or environment:\n%s", lines)
	}
	if !strings.Contains(lines, `"clientCapabilities":{}`) {
		t.Fatalf("initialize offered a client capability:\n%s", lines)
	}
}

func TestAgyThreadsFollowsTheCursorAtMostFivePages(t *testing.T) {
	dir := shortDir(t)
	root := realPathOf(dir)
	var pages []string
	for i := 0; i < 7; i++ {
		pages = append(pages, fmt.Sprintf(`{"sessions":[{"sessionId":"%08d-0000-4000-8000-000000000000","cwd":%q,"title":"s%d","updatedAt":%d}],"nextCursor":"p%d"}`, i, root, i, 1766400000+i, i+1))
	}
	e := agyOneShotSetup(t, map[string]string{"AC_STUB_LIST": writeJSONFile(t, "["+strings.Join(pages, ",")+"]")})
	code, out, errs := runCmd(threadsCmd, "agy", dir)
	if code != 0 {
		t.Fatalf("agent-threads agy = %d %q", code, errs)
	}
	var res struct {
		Sessions []threadInfo `json:"sessions"`
	}
	_ = json.Unmarshal([]byte(out), &res)
	if len(res.Sessions) != agyListPages {
		t.Fatalf("%d sessions, want %d", len(res.Sessions), agyListPages)
	}
	methods, params := e.sent(t)
	if len(methods) != 1+agyListPages || params[2]["cursor"] != "p1" {
		t.Fatalf("agy received %v %v", methods, params)
	}
	// A cursor agy repeats ends the read.
	e2 := agyOneShotSetup(t, map[string]string{"AC_STUB_LIST": writeJSONFile(t, fmt.Sprintf(`[{"sessions":[],"nextCursor":"p1"},{"sessions":[],"nextCursor":"p1"}]`))})
	if code, _, errs := runCmd(threadsCmd, "agy", dir); code != 0 {
		t.Fatalf("agent-threads agy = %d %q", code, errs)
	}
	if methods, _ := e2.sent(t); len(methods) != 3 {
		t.Fatalf("agy received %v", methods)
	}
}

func TestAgyThreadsArchivedIsRefused(t *testing.T) {
	if code, _, _ := runCmd(threadsCmd, "agy", shortDir(t), "archived"); code != 2 {
		t.Fatalf("agent-threads agy archived = %d", code)
	}
}

// A short agy is refused before anything but initialize is sent: another protocol, an agy older
// than the app's floor, or one that does not announce the capability.
func TestAgyOneShotRefusesAnAgyThatCannotDoIt(t *testing.T) {
	cases := map[string]map[string]string{
		"protocol 2":     {"AC_STUB_PROTO": "2"},
		"version 1.5.29": {"AC_STUB_VERSION": "1.5.29"},
		"no version":     {"AC_STUB_VERSION": "dev"},
		"no list":        {"AC_STUB_CAPS": `{"fork":{}}`},
		"list false":     {"AC_STUB_CAPS": `{"list":false}`},
		"list null":      {"AC_STUB_CAPS": `{"list":null}`},
	}
	for name, env := range cases {
		t.Run(name, func(t *testing.T) {
			e := agyOneShotSetup(t, env)
			code, _, errs := runCmd(threadsCmd, "agy", e.dir)
			if code != 1 || !strings.Contains(errs, "agent-threads: this agy") {
				t.Fatalf("agent-threads agy = %d %q", code, errs)
			}
			if methods, _ := e.sent(t); !reflect.DeepEqual(methods, []string{"initialize"}) {
				t.Fatalf("agy received %v", methods)
			}
		})
	}
	t.Run("fork needs fork", func(t *testing.T) {
		e := agyOneShotSetup(t, map[string]string{"AC_STUB_CAPS": `{"list":{}}`})
		if code, _, errs := runCmd(forkCmd, "agy", e.dir, testAgySession); code != 1 || !strings.Contains(errs, "cannot fork") {
			t.Fatalf("agent-fork = %d %q", code, errs)
		}
		if methods, _ := e.sent(t); !reflect.DeepEqual(methods, []string{"initialize"}) {
			t.Fatalf("agy received %v", methods)
		}
	})
}

// agy's own request to the short client is answered "method not found", never left waiting, and
// its notification is dropped; the list goes on.
func TestAgyOneShotAnswersAgysRequestMethodNotFound(t *testing.T) {
	e := agyOneShotSetup(t, map[string]string{"AC_STUB_ASK": "1"})
	if code, _, errs := runCmd(threadsCmd, "agy", e.dir); code != 0 {
		t.Fatalf("agent-threads agy = %d %q", code, errs)
	}
	var answered bool
	for _, l := range e.logLines(t) {
		if strings.HasPrefix(l, "line ") && strings.Contains(l, `"id":"agy-1"`) && strings.Contains(l, `"code":-32601`) && !strings.Contains(l, `"method"`) {
			answered = true
		}
	}
	if !answered {
		t.Fatalf("agy's request was not answered:\n%s", strings.Join(e.logLines(t), "\n"))
	}
}

func TestAgyOneShotSendsOnlyItsOwnMethods(t *testing.T) {
	e := agyOneShotSetup(t, nil)
	for _, m := range []string{"session/new", "session/load", "session/prompt", "session/set_mode", "session/set_config_option", "authenticate", "session/resume"} {
		err := agyOneShot(e.dir, "list", func(call agyCaller) error {
			_, err := call(m, map[string]any{})
			return err
		})
		if err == nil || !strings.Contains(err.Error(), "does not send") {
			t.Fatalf("%s: %v", m, err)
		}
	}
	for _, l := range e.logLines(t) {
		if strings.HasPrefix(l, "line ") && !strings.Contains(l, `"method":"initialize"`) && strings.Contains(l, `"method"`) {
			t.Fatalf("agy received %s", l)
		}
	}
}

func TestAgyOneShotEndsWithinItsTimeLimit(t *testing.T) {
	old := agyOneShotTimeout
	agyOneShotTimeout = 300 * time.Millisecond
	t.Cleanup(func() { agyOneShotTimeout = old })
	e := agyOneShotSetup(t, map[string]string{"AC_STUB_HANG": "1"})
	start := time.Now()
	code, _, errs := runCmd(threadsCmd, "agy", e.dir)
	if code != 1 || !strings.Contains(errs, "did not answer in time") || time.Since(start) > 10*time.Second {
		t.Fatalf("agent-threads agy = %d %q after %v", code, errs, time.Since(start))
	}
}

func TestAgyOneShotWithoutAgyOnPath(t *testing.T) {
	t.Setenv("PATH", shortDir(t))
	code, _, errs := runCmd(threadsCmd, "agy", shortDir(t))
	if code != 1 || !strings.Contains(errs, "agy was not found") {
		t.Fatalf("agent-threads agy = %d %q", code, errs)
	}
}

// ---- Fork ----

func TestAgyForkSendsOnlySessionForkAndPrintsTheNewID(t *testing.T) {
	e := agyOneShotSetup(t, nil)
	root := realPathOf(e.dir)
	code, out, errs := runCmd(forkCmd, "agy", e.dir, testAgySession)
	if code != 0 {
		t.Fatalf("agent-fork = %d %q", code, errs)
	}
	var res map[string]any
	if json.Unmarshal([]byte(out), &res) != nil || !reflect.DeepEqual(res, map[string]any{"ok": true, "sessionId": testAgyFork}) {
		t.Fatalf("agent-fork printed %q", out)
	}
	methods, params := e.sent(t)
	if !reflect.DeepEqual(methods, []string{"initialize", "session/fork"}) {
		t.Fatalf("agy received %v", methods)
	}
	// Exactly the session, the resolved directory and no MCP server: no mode, no config option, no _meta.
	if !reflect.DeepEqual(params[1], map[string]any{"sessionId": testAgySession, "cwd": root, "mcpServers": []any{}}) {
		t.Fatalf("session/fork params %v", params[1])
	}
	lines := strings.Join(e.logLines(t), "\n")
	if !strings.Contains(lines, "argv acp\n") || strings.Contains(lines, "dangerously") || strings.Contains(lines, "set_mode") {
		t.Fatalf("agy:\n%s", lines)
	}
}

func TestAgyForkRefusesAnAnswerItCannotUse(t *testing.T) {
	for name, id := range map[string]string{"the source's id": testAgySession, "not a uuid": "fork-1", "upper case": strings.ToUpper(testAgyFork)} {
		t.Run(name, func(t *testing.T) {
			e := agyOneShotSetup(t, map[string]string{"AC_STUB_FORK_ID": id})
			code, out, errs := runCmd(forkCmd, "agy", e.dir, testAgySession)
			if code != 1 || out != "" || !strings.Contains(errs, "does not accept") {
				t.Fatalf("agent-fork = %d %q %q", code, out, errs)
			}
		})
	}
}

// agy's refusal is told by its code: its message (which may name the account) never leaves the helper.
func TestAgyForkTellsAgysRefusalByItsCodeOnly(t *testing.T) {
	for code, want := range map[string]string{"-32002": "does not have this conversation", "-32000": "not signed in", "-32099": "code -32099"} {
		e := agyOneShotSetup(t, map[string]string{"AC_STUB_FORK_ERR": code})
		c, out, errs := runCmd(forkCmd, "agy", e.dir, testAgySession)
		if c != 1 || out != "" || !strings.Contains(errs, want) || strings.Contains(errs, "example.com") {
			t.Fatalf("%s: agent-fork = %d %q %q", code, c, out, errs)
		}
	}
}

func TestAgyForkArguments(t *testing.T) {
	dir := shortDir(t)
	for _, args := range [][]string{{"claude", dir, testAgySession}, {"agy", dir, "pending-" + testAgySession}, {"agy", dir}, {"agy", "rel", testAgySession}, {"agy", dir, testAgySession, "x"}} {
		if code, _, _ := runCmd(forkCmd, args...); code != 2 {
			t.Fatalf("agent-fork %v = %d", args, code)
		}
	}
}

// ---- Plan limits ----

const agyUsageSample = `{"conversation_id":"c-123","account":"someone@example.com","groups":[
	{"name":"Gemini Models","weekly":{"remaining_fraction":0.75,"reset_time":"2026-12-29T00:00:00Z"},"5h":{"remaining_fraction":0.5,"reset_time":"2026-12-22T15:00:00Z"}},
	{"name":"Claude and GPT models","models":["claude-sonnet",{"id":"gpt-x"}],"weekly":{"remaining_fraction":1.2},"5h":{"remaining_fraction":-1,"reset_time":1766415600}},
	{"name":"Empty","weekly":{"used":3}}
]}`

func TestAgyUsagePrintsOnlyTheFigures(t *testing.T) {
	e := agyOneShotSetup(t, map[string]string{"AC_STUB_USAGE": writeJSONFile(t, agyUsageSample)})
	code, out, errs := runCmd(usageCmd, "agy")
	if code != 0 {
		t.Fatalf("agent-usage = %d %q", code, errs)
	}
	var res struct {
		OK     bool            `json:"ok"`
		Groups []agyUsageGroup `json:"groups"`
	}
	if err := json.Unmarshal([]byte(out), &res); err != nil {
		t.Fatal(err)
	}
	want := []agyUsageGroup{
		{Name: "Gemini Models", Models: []string{}, FiveHour: &agyWindow{0.5, time.Date(2026, 12, 22, 15, 0, 0, 0, time.UTC).Unix()}, Weekly: &agyWindow{0.75, time.Date(2026, 12, 29, 0, 0, 0, 0, time.UTC).Unix()}},
		{Name: "Claude and GPT models", Models: []string{"claude-sonnet", "gpt-x"}, FiveHour: &agyWindow{0, 1766415600}, Weekly: &agyWindow{1, 0}},
		// A group with no window is kept: it counts as a group main may not pick another one for.
		{Name: "Empty", Models: []string{}},
	}
	if !res.OK || !reflect.DeepEqual(res.Groups, want) {
		t.Fatalf("groups %s", out)
	}
	// Nothing else agy printed leaves the helper: no account, no conversation id.
	if strings.Contains(out, "example.com") || strings.Contains(out, "c-123") || strings.Contains(errs, "example.com") {
		t.Fatalf("printed %q %q", out, errs)
	}
	lines := strings.Join(e.logLines(t), "\n")
	if !strings.Contains(lines, "argv usage --json\n") || strings.Contains(lines, "env ANTIGRAVITY_") {
		t.Fatalf("agy:\n%s", lines)
	}
	// It ran in an empty directory of its own, removed after.
	var cwd string
	for _, l := range e.logLines(t) {
		if c, ok := strings.CutPrefix(l, "cwd "); ok {
			cwd = c
		}
	}
	if !strings.Contains(filepath.Base(cwd), "cockpit-agy-usage-") {
		t.Fatalf("ran in %q", cwd)
	}
	if _, err := os.Stat(cwd); !os.IsNotExist(err) {
		t.Fatalf("%s is still there", cwd)
	}
}

func TestAgyUsageReadsTheShapesItMayHave(t *testing.T) {
	cases := map[string]struct {
		raw  string
		want []agyUsageGroup
	}{
		"a map of groups": {
			`{"quota":{"Gemini Models":{"weekly":{"remainingFraction":0.25},"five_hour":{"remainingFraction":0.5,"resetTime":"2026-12-22T15:00:00.5Z"}}}}`,
			[]agyUsageGroup{{Name: "Gemini Models", Models: []string{}, FiveHour: &agyWindow{0.5, time.Date(2026, 12, 22, 15, 0, 0, 0, time.UTC).Unix()}, Weekly: &agyWindow{0.25, 0}}},
		},
		"a top-level list with bucket lists": {
			`[{"displayName":"Gemini​ Models","buckets":[{"window":"7d","remaining_fraction":0.1},{"window":"5H","remaining_fraction":0.2,"reset_time":1766415600000}]}]`,
			[]agyUsageGroup{{Name: "Gemini Models", Models: []string{}, FiveHour: &agyWindow{0.2, 1766415600}, Weekly: &agyWindow{0.1, 0}}},
		},
		"a group with no readable window is kept, so the other is not the only one": {
			`{"groups":[{"name":"Gemini Models","weekly":{"remaining_fraction":0.5}},{"name":"Claude and GPT models","weekly":{"remaining_fraction":null}}]}`,
			[]agyUsageGroup{{Name: "Gemini Models", Models: []string{}, Weekly: &agyWindow{0.5, 0}}, {Name: "Claude and GPT models", Models: []string{}}},
		},
		"one group at the top": {
			`{"weekly":{"remaining_fraction":0.9}}`,
			[]agyUsageGroup{{Name: "", Models: []string{}, Weekly: &agyWindow{0.9, 0}}},
		},
	}
	for name, c := range cases {
		t.Run(name, func(t *testing.T) {
			got, err := agyUsageGroupsOf([]byte(c.raw))
			if err != nil || !reflect.DeepEqual(got, c.want) {
				b, _ := json.Marshal(got)
				t.Fatalf("%s %v", b, err)
			}
		})
	}
	for _, raw := range []string{`not json`, `{}`, `{"groups":[{"name":"x","weekly":{"used":1}}]}`, `[]`, `"text"`} {
		if _, err := agyUsageGroupsOf([]byte(raw)); err == nil {
			t.Fatalf("%s read", raw)
		}
	}
	// At most agyUsageGroups groups.
	var many []string
	for i := 0; i < 30; i++ {
		many = append(many, fmt.Sprintf(`{"name":"g%d","weekly":{"remaining_fraction":0.5}}`, i))
	}
	if got, _ := agyUsageGroupsOf([]byte("[" + strings.Join(many, ",") + "]")); len(got) != agyUsageGroups {
		t.Fatalf("%d groups", len(got))
	}
}

func TestAgyUsageFailureSaysNothingOfAgys(t *testing.T) {
	e := agyOneShotSetup(t, map[string]string{"AC_STUB_USAGE": writeJSONFile(t, agyUsageSample), "AC_STUB_USAGE_FAIL": "1"})
	code, out, errs := runCmd(usageCmd, "agy")
	if code != 1 || out != "" || errs != "agent-usage: agy usage failed\n" {
		t.Fatalf("agent-usage = %d %q %q", code, out, errs)
	}
	_ = e
	if code, _, _ := runCmd(usageCmd, "claude"); code != 2 {
		t.Fatalf("agent-usage claude = %d", code)
	}
	if code, _, _ := runCmd(usageCmd); code != 2 {
		t.Fatalf("agent-usage = %d", code)
	}
}

// An output over the cap is refused whole, never parsed from what fitted.
func TestAgyUsageRefusesAnOutputOverItsCap(t *testing.T) {
	big := `{"groups":[{"name":"Gemini","weekly":{"remaining_fraction":0.5}}],"pad":"` + strings.Repeat("x", agyUsageMaxOutput) + `"}`
	agyOneShotSetup(t, map[string]string{"AC_STUB_USAGE": writeJSONFile(t, big)})
	code, out, errs := runCmd(usageCmd, "agy")
	if code != 1 || out != "" || errs != "agent-usage: agy usage printed too much\n" {
		t.Fatalf("agent-usage = %d %q %q", code, out, errs)
	}
}

func TestAgyUsageEndsWithinItsTimeLimit(t *testing.T) {
	old := agyOneShotTimeout
	agyOneShotTimeout = 300 * time.Millisecond
	t.Cleanup(func() { agyOneShotTimeout = old })
	agyOneShotSetup(t, map[string]string{"AC_STUB_USAGE": writeJSONFile(t, agyUsageSample), "AC_STUB_HANG": "1"})
	start := time.Now()
	code, _, errs := runCmd(usageCmd, "agy")
	if code != 1 || !strings.Contains(errs, "did not finish in time") || time.Since(start) > 10*time.Second {
		t.Fatalf("agent-usage = %d %q after %v", code, errs, time.Since(start))
	}
}

// The commands are dispatched by name, and the login PATH resolves agy for each (main's spawn).
func TestAgyOneShotCommandsAreDispatched(t *testing.T) {
	for _, name := range []string{"agent-fork", "agent-usage"} {
		var out, errb bytes.Buffer
		code, ok := agentInvocation([]string{"helper", name}, strings.NewReader(""), &out, &errb)
		if !ok || code != 2 || !strings.Contains(errb.String(), "usage: "+name) {
			t.Fatalf("%s: %v %d %q", name, ok, code, errb.String())
		}
	}
}
