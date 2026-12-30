package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"reflect"
	"slices"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// Placeholders only: no real session, host or path of a probe run.
const (
	testGrokSession = "7d3c2b1a-0f9e-4d8c-b7a6-5e4d3c2b1a09"
	testGrokPending = "pending-0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b"
	testGrokChild   = "c0ffee00-1111-4222-8333-444455556666"
	testGrokTask    = "call-00000000-aaaa-4bbb-8ccc-dddddddddddd-3\nfc_00000000-0000-0000-0000-000000000000_1"
)

func grokSpec(root, session string) agentSpec {
	return agentSpec{Harness: "grok", ProjectRoot: root, Dir: root, SessionID: session, ProjectID: "p1", ProfileHash: testProfile}
}

// runGrokStub is a fake grok: a scripted ACP server with grok 2.0.31's recorded shapes (placeholder
// content). It records its argv, environment and every line it read.
func runGrokStub() {
	logf, _ := os.OpenFile(os.Getenv("AC_STUB_LOG"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	var mu sync.Mutex
	out := bufio.NewWriter(os.Stdout)
	emit := func(format string, a ...any) {
		mu.Lock()
		fmt.Fprintf(out, format+"\n", a...)
		out.Flush()
		mu.Unlock()
	}
	logLine := func(s string) {
		mu.Lock()
		fmt.Fprintln(logf, s)
		mu.Unlock()
	}
	if p := os.Getenv("AC_STUB_ARGS"); p != "" {
		_ = os.WriteFile(p, []byte(strings.Join(os.Args[1:], "\n")+"\n"), 0o600)
	}
	if p := os.Getenv("AC_STUB_ENVFILE"); p != "" {
		_ = os.WriteFile(p, []byte(strings.Join(os.Environ(), "\n")+"\n"), 0o600)
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM)
	go func() {
		for range sig {
			logLine("SIGTERM")
			os.Exit(0)
		}
	}()
	sid := testGrokSession
	tasks := map[string]bool{}
	subs := map[string]bool{}
	var parked []string
	note := func(u string) {
		emit(`{"jsonrpc":"2.0","method":"_x.ai/session_notification","params":{"sessionId":"%s","update":%s}}`, sid, u)
	}
	taskID, _ := json.Marshal(testGrokTask)
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1<<20), 4<<20)
	for sc.Scan() {
		l := sc.Text()
		logLine(l)
		var m struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		_ = json.Unmarshal([]byte(l), &m)
		id := string(m.ID)
		switch m.Method {
		case "initialize":
			meta := `,"_meta":{"agentVersion":"2.0.31"}`
			switch v := os.Getenv("AC_STUB_VERSION"); v {
			case "":
			case "none":
				meta = ""
			default:
				meta = `,"_meta":{"agentVersion":"` + v + `"}`
			}
			emit(`{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true,"sessionCapabilities":{"list":{}}}%s}}`, id, meta)
		case "session/list":
			page := `{"sessions":[]}`
			if p := os.Getenv("AC_STUB_LIST"); p != "" {
				raw, _ := os.ReadFile(p)
				page = strings.TrimSpace(string(raw))
			}
			emit(`{"jsonrpc":"2.0","id":%s,"result":%s}`, id, page)
		case "session/new":
			emit(`{"jsonrpc":"2.0","id":%s,"result":{"sessionId":"%s","modes":{"currentModeId":"default","availableModes":[{"id":"default","name":"Agent"},{"id":"plan","name":"Plan"},{"id":"ask","name":"Ask"}]}}}`, id, sid)
		case "session/load":
			emit(`{"jsonrpc":"2.0","id":%s,"result":{"modes":{"currentModeId":"default"}}}`, id)
		case "session/prompt":
			var p struct {
				Prompt []struct {
					Text string `json:"text"`
				} `json:"prompt"`
			}
			_ = json.Unmarshal(m.Params, &p)
			text := ""
			if len(p.Prompt) > 0 {
				text = p.Prompt[0].Text
			}
			emit(`{"jsonrpc":"2.0","method":"_x.ai/queue/changed","params":{"sessionId":"%s","entries":[],"runningPromptId":"client-%s","runningKind":"prompt"}}`, sid, id)
			end := func() {
				note(`{"sessionUpdate":"turn_completed","prompt_id":"client","stop_reason":"end_turn"}`)
				emit(`{"jsonrpc":"2.0","method":"_x.ai/queue/changed","params":{"sessionId":"%s","entries":[],"runningPromptId":null,"runningKind":null}}`, sid)
				emit(`{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"end_turn"}}`, id)
			}
			switch text {
			case "bg":
				tasks[testGrokTask] = true
				emit(`{"jsonrpc":"2.0","method":"_x.ai/task_backgrounded","params":{"sessionId":"%s","update":{"sessionUpdate":"task_backgrounded","task_id":%s,"command":"sleep 100"}}}`, sid, taskID)
				end()
			case "spawn":
				subs[testGrokChild] = true
				note(fmt.Sprintf(`{"sessionUpdate":"subagent_spawned","subagent_id":"%s","child_session_id":"%s"}`, testGrokChild, testGrokChild))
				end()
			case "chatty": // a subagent that writes to its child session every 100 ms, for ever
				subs[testGrokChild] = true
				note(fmt.Sprintf(`{"sessionUpdate":"subagent_spawned","subagent_id":"%s","child_session_id":"%s"}`, testGrokChild, testGrokChild))
				end()
				go func() {
					for {
						time.Sleep(100 * time.Millisecond)
						emit(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"."}}}}`, testGrokChild)
					}
				}()
			case "hang":
				parked = append(parked, id)
			case "selfturn": // ends, then grok starts a turn by itself
				end()
				go func() {
					time.Sleep(100 * time.Millisecond)
					emit(`{"jsonrpc":"2.0","method":"_x.ai/queue/changed","params":{"sessionId":"%s","entries":[],"runningPromptId":"remote-turn-1","runningKind":"prompt"}}`, sid)
					emit(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"<system_notification>done</system_notification>"}}}}`, sid)
				}()
			default:
				end()
			}
		case "session/cancel":
			for _, pid := range parked {
				emit(`{"jsonrpc":"2.0","id":%s,"result":{"stopReason":"cancelled"}}`, pid)
			}
			parked = nil
			note(`{"sessionUpdate":"turn_completed","prompt_id":"x","stop_reason":"cancelled"}`)
			if strings.Contains(l, `"cancelSubagents":true`) {
				for s := range subs {
					delete(subs, s)
					note(fmt.Sprintf(`{"sessionUpdate":"subagent_finished","subagent_id":"%s","child_session_id":"%s","status":"cancelled"}`, s, s))
				}
			}
		case "_x.ai/session/background_work/kill":
			for t := range tasks {
				delete(tasks, t)
				b, _ := json.Marshal(t)
				emit(`{"jsonrpc":"2.0","method":"_x.ai/task_completed","params":{"sessionId":"%s","update":{"sessionUpdate":"task_completed","task_snapshot":{"task_id":%s,"explicitly_killed":true}}}}`, sid, b)
			}
			emit(`{"jsonrpc":"2.0","id":%s,"result":{"killedCount":1,"stopped":{}}}`, id)
		case "_x.ai/task/list":
			var rows []string
			for t := range tasks {
				b, _ := json.Marshal(t)
				rows = append(rows, fmt.Sprintf(`{"task_id":%s,"completed":false}`, b))
			}
			emit(`{"jsonrpc":"2.0","id":%s,"result":{"result":{"tasks":[%s]}}}`, id, strings.Join(rows, ","))
		case "_x.ai/subagent/list_running":
			var rows []string
			for s := range subs {
				rows = append(rows, fmt.Sprintf(`{"subagentId":"%s","childSessionId":"%s"}`, s, s))
			}
			emit(`{"jsonrpc":"2.0","id":%s,"result":{"result":{"subagents":[%s]}}}`, id, strings.Join(rows, ","))
		}
	}
}

// ---- spec, argv, environment (GT3, GT4, GT49) ----

func TestGrokArgvEqualsTheSharedFixture(t *testing.T) {
	var fx struct {
		Cases []struct {
			Name      string   `json:"name"`
			SessionID string   `json:"sessionId"`
			Argv      []string `json:"argv"`
			EnvAdded  []string `json:"envAdded"`
		} `json:"cases"`
		Never   []string `json:"neverArgs"`
		Removed []string `json:"removedEnv"`
		Kept    []string `json:"keptEnv"`
		Refused []string `json:"refusedSessionIds"`
	}
	readFixture(t, "../../agent/fixtures/grok-broker-argv.json", &fx)
	if len(fx.Cases) != 2 || len(fx.Refused) == 0 || len(fx.Never) == 0 {
		t.Fatalf("fixture: %+v", fx)
	}
	for _, c := range fx.Cases {
		s := grokSpec("/w", c.SessionID)
		if err := s.validate(); err != nil {
			t.Errorf("%s: refused: %v", c.Name, err)
		}
		got, err := brokerArgv(s)
		if err != nil || !reflect.DeepEqual(got, c.Argv) {
			t.Errorf("%s\n got %q (%v)\nwant %q", c.Name, got, err, c.Argv)
		}
		for _, never := range fx.Never {
			if slices.Contains(got, never) {
				t.Errorf("%s: %s in %q", c.Name, never, got)
			}
		}
		env, _ := harnessEnv(s, nil)
		if !reflect.DeepEqual(env, c.EnvAdded) {
			t.Errorf("%s: added %q, want %q", c.Name, env, c.EnvAdded)
		}
	}
	base := []string{"HOME=/h"}
	for _, k := range fx.Removed {
		base = append(base, k+"=users-own")
	}
	for _, k := range fx.Kept {
		base = append(base, k+"=secret")
	}
	env := grokEnv(base)
	for _, k := range fx.Kept {
		if !slices.Contains(env, k+"=secret") {
			t.Errorf("%s was not kept: %q", k, env)
		}
	}
	for _, k := range fx.Removed {
		if slices.Contains(env, k+"=users-own") {
			t.Errorf("the user's %s reached grok: %q", k, env)
		}
	}
	for _, id := range fx.Refused {
		if err := grokSpec("/w", id).validate(); err == nil {
			t.Errorf("session id %q was accepted", id)
		}
	}
}

func TestGrokSpecIsStrict(t *testing.T) {
	if err := grokSpec("/w", testGrokPending).validate(); err != nil {
		t.Fatalf("a valid grok spec was refused: %v", err)
	}
	for name, mut := range map[string]func(*agentSpec){
		"resume":          func(s *agentSpec) { s.SessionID = testGrokSession; s.Resume = true },
		"allowBypass":     func(s *agentSpec) { s.AllowBypass = true },
		"trust keys":      func(s *agentSpec) { s.TrustKeys = []string{"/w"}; s.TrustLevel = "trusted" },
		"trust level":     func(s *agentSpec) { s.TrustLevel = "trusted" },
		"tool access":     func(s *agentSpec) { s.ToolAccess = piToolsConfigured },
		"minimum version": func(s *agentSpec) { s.MinVersion = "2.0.31" },
		"fork":            func(s *agentSpec) { s.ForkFrom = testGrokSession },
		"session id":      func(s *agentSpec) { s.SessionID = "not-a-uuid-at-all" },
	} {
		s := grokSpec("/w", testGrokPending)
		mut(&s)
		if err := s.validate(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	// An unknown key is refused by the parser, whatever the harness.
	if _, err := parseAgentSpec([]byte(`{"harness":"grok","projectRoot":"/w","dir":"/w","sessionId":"` + testGrokPending + `","projectId":"p","profileHash":"` + testProfile + `","argv":["--yolo"]}`)); err == nil {
		t.Error("a spec with argv was accepted")
	}
	if _, err := parseAgentSpec([]byte(`{"harness":"grok","projectRoot":"/w","dir":"/w","sessionId":"` + testGrokPending + `","projectId":"p","profileHash":"` + testProfile + `","mode":"yolo"}`)); err == nil {
		t.Error("a spec with a mode was accepted")
	}
}

func TestGrokEnvAddsOnlyTheAskVariable(t *testing.T) {
	base := []string{"PATH=/usr/bin", "HOME=/h", "LD_PRELOAD=/x.so", "NODE_OPTIONS=--require=/x", "DYLD_INSERT_LIBRARIES=/y",
		"GROK_AUTO_PERMISSION_MODE=true", "GROK_CONFIG={\"x\":1}", "GROK_CONFIG_PATH=/o.toml", "XAI_API_KEY=k", "GROK_AUTH=a", "OTHER=1"}
	got := grokEnv(base)
	want := []string{"PATH=/usr/bin", "HOME=/h", "XAI_API_KEY=k", "GROK_AUTH=a", "OTHER=1", grokAskEnv}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got  %q\nwant %q", got, want)
	}
	n := 0
	for _, kv := range got {
		if strings.HasPrefix(kv, "GROK_AUTO_PERMISSION_MODE=") {
			n++
		}
	}
	if n != 1 || grokAskEnv != "GROK_AUTO_PERMISSION_MODE=false" {
		t.Fatalf("the Ask variable appears %d times (%s)", n, grokAskEnv)
	}
}

// ---- finding grok (GT38) ----

func TestFindGrokLooksOnlyOnPathAndTheTwoInstallDirectories(t *testing.T) {
	home := shortDir(t)
	elsewhere := shortDir(t)
	t.Setenv("PATH", elsewhere) // no grok there
	write := func(path string, mode os.FileMode) {
		_ = os.MkdirAll(filepath.Dir(path), 0o755)
		if err := os.WriteFile(path, []byte("#!/bin/sh\n"), mode); err != nil {
			t.Fatal(err)
		}
	}
	// A grok anywhere else on the disk is never found.
	write(filepath.Join(home, "bin", "grok"), 0o755)
	write(filepath.Join(home, ".cargo", "bin", "grok"), 0o755)
	write(filepath.Join(elsewhere, "agent"), 0o755)
	if _, _, err := findGrok(home); err != errNoGrok {
		t.Fatalf("found a grok outside the fixed list: %v", err)
	}
	// Not executable, then not regular: skipped.
	write(filepath.Join(home, ".grok", "bin", "grok"), 0o644)
	_ = os.MkdirAll(filepath.Join(home, ".local", "bin", "grok"), 0o755)
	if _, _, err := findGrok(home); err != errNoGrok {
		t.Fatalf("a non-executable or a directory was taken: %v", err)
	}
	// ~/.local/bin is the second place.
	_ = os.Remove(filepath.Join(home, ".local", "bin", "grok"))
	versioned := filepath.Join(home, ".grok", "downloads", "2.0.31", "grok")
	write(versioned, 0o755)
	if err := os.Symlink(versioned, filepath.Join(home, ".local", "bin", "grok")); err != nil {
		t.Fatal(err)
	}
	bin, real, err := findGrok(home)
	wantReal, _ := filepath.EvalSymlinks(versioned)
	if err != nil || bin != filepath.Join(home, ".local", "bin", "grok") || real != wantReal {
		t.Fatalf("got %q %q %v", bin, real, err)
	}
	// ~/.grok/bin comes first once it holds an executable grok.
	_ = os.Chmod(filepath.Join(home, ".grok", "bin", "grok"), 0o755)
	if bin, _, _ := findGrok(home); bin != filepath.Join(home, ".grok", "bin", "grok") {
		t.Fatalf("got %q", bin)
	}
	// PATH comes first of all.
	write(filepath.Join(elsewhere, "grok"), 0o755)
	if bin, _, _ := findGrok(home); bin != filepath.Join(elsewhere, "grok") {
		t.Fatalf("got %q", bin)
	}
	// A HOME that is not absolute adds nothing.
	t.Setenv("PATH", shortDir(t))
	if _, _, err := findGrok("relative/home"); err != errNoGrok {
		t.Fatalf("a relative home was searched: %v", err)
	}
}

// ---- the proxy's grok row (GT5, GT6, GT34) ----

func grokProxy(t *testing.T) (*acpProto, *frameRing, string) {
	t.Helper()
	dir := shortDir(t)
	resolved, _ := filepath.EvalSymlinks(dir)
	return newAcpProto(grokSpec(dir, testGrokSession), ""), newProtoRing(t), resolved
}

func grokReq(id int, method, params string) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":%q,"params":%s}`, id, method, params) + "\n"
}

func TestAcpGrokTableIsPinned(t *testing.T) {
	tb := acpTableFor("grok")
	want := []string{"_x.ai/interject", "_x.ai/interject/withdraw", "_x.ai/session/background_work/kill", "_x.ai/subagent/cancel", "_x.ai/subagent/list_running", "_x.ai/task/kill", "_x.ai/task/list",
		"initialize", "session/cancel", "session/load", "session/new", "session/prompt", "session/set_config_option", "session/set_mode"}
	if got := sortedKeys(tb.forwarded); !reflect.DeepEqual(got, want) {
		t.Errorf("forwarded %v", got)
	}
	if got := sortedKeys(tb.configIDs); !reflect.DeepEqual(got, []string{"model"}) {
		t.Errorf("config ids %v", got)
	}
	if got := sortedKeys(tb.modes); !reflect.DeepEqual(got, []string{"ask", "default", "plan"}) {
		t.Errorf("modes %v", got)
	}
	for m := range tb.extensions {
		if !tb.forwarded[m] || !strings.HasPrefix(m, "_x.ai/") {
			t.Errorf("extension %s is not a forwarded _x.ai/ name", m)
		}
	}
	if got := sortedKeys(tb.agentRequests); !reflect.DeepEqual(got, []string{"session/request_permission"}) {
		t.Errorf("agent requests %v", got)
	}
	// agy's row names none of grok's fields: its behaviour is the one before the tables.
	a := acpTableFor("agy")
	if a.name != "" || a.noForms || a.cancelMeta || a.extensions != nil || a.agentRequests != nil || a.background {
		t.Errorf("agy's row holds a grok field: %+v", a)
	}
}

func TestAcpGrokRefusesEveryMethodOutsideItsRow(t *testing.T) {
	sid := testGrokSession
	for _, method := range []string{"authenticate", "session/resume", "session/fork", "session/list", "session/close", "session/set_model",
		"fs/read_text_file", "fs/write_text_file", "terminal/create", "_x.ai/auth/login", "_x.ai/fs/index", "_x.ai/git/status", "_x.ai/terminal/create",
		"_x.ai/search/files", "_x.ai/session/info", "_x.ai/account/usage", "_x.ai/session/background_work/check", "_x.ai/session/background_work/wait",
		"x.ai/task/list", "_x.ai/task/List", "_x.ai/tasks/list", "_x.ai/session/fork", "_x.ai/compact_conversation", "_cockpit/prompt_started"} {
		p, ring, _ := grokProxy(t)
		f, r := p.fromClient(1, []byte(grokReq(9, method, `{"sessionId":"`+sid+`"}`)), ring)
		if f != nil || len(r) != 1 || !strings.Contains(string(r[0].line), `"code":-32601`) {
			t.Errorf("%s: forwarded %q", method, f)
		}
	}
}

func TestAcpGrokExtensionsGoOnlyWithTheirExactKeys(t *testing.T) {
	sid := testGrokSession
	tid, _ := json.Marshal(testGrokTask)
	running := func(p *acpProto, ring *frameRing) {
		p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_x.ai/task_backgrounded","params":{"sessionId":"`+sid+`","update":{"sessionUpdate":"task_backgrounded","task_id":`+string(tid)+`}}}`), ring, 1)
		p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_x.ai/session_notification","params":{"sessionId":"`+sid+`","update":{"sessionUpdate":"subagent_spawned","subagent_id":"`+testGrokChild+`","child_session_id":"`+testGrokChild+`"}}}`), ring, 1)
	}
	for name, c := range map[string]struct {
		method, params string
		ok             bool
	}{
		"task list":                  {"_x.ai/task/list", `{"sessionId":"` + sid + `"}`, true},
		"subagent list":              {"_x.ai/subagent/list_running", `{"sessionId":"` + sid + `"}`, true},
		"task kill":                  {"_x.ai/task/kill", `{"sessionId":"` + sid + `","taskId":` + string(tid) + `}`, true},
		"subagent cancel":            {"_x.ai/subagent/cancel", `{"sessionId":"` + sid + `","subagentId":"` + testGrokChild + `"}`, true},
		"background kill":            {"_x.ai/session/background_work/kill", `{"sessionId":"` + sid + `"}`, true},
		"withdraw":                   {"_x.ai/interject/withdraw", `{"sessionId":"` + sid + `","interjectionId":"steer-0001"}`, true},
		"an extra key":               {"_x.ai/task/list", `{"sessionId":"` + sid + `","all":true}`, false},
		"_meta":                      {"_x.ai/task/list", `{"sessionId":"` + sid + `","_meta":{}}`, false},
		"a missing key":              {"_x.ai/task/kill", `{"sessionId":"` + sid + `"}`, false},
		"a task grok never reported": {"_x.ai/task/kill", `{"sessionId":"` + sid + `","taskId":"other"}`, false},
		"a subagent not running":     {"_x.ai/subagent/cancel", `{"sessionId":"` + sid + `","subagentId":"other"}`, false},
		"another session":            {"_x.ai/task/list", `{"sessionId":"` + testAgySession + `"}`, false},
		"a key in another case":      {"_x.ai/task/list", `{"SessionId":"` + sid + `"}`, false},
		"a number for an id":         {"_x.ai/interject/withdraw", `{"sessionId":"` + sid + `","interjectionId":7}`, false},
		"a bad interjection id":      {"_x.ai/interject/withdraw", `{"sessionId":"` + sid + `","interjectionId":"a b"}`, false},
		"interject while idle":       {"_x.ai/interject", `{"sessionId":"` + sid + `","interjectionId":"steer-0001","text":"x"}`, false},
	} {
		p, ring, _ := grokProxy(t)
		running(p, ring)
		f, r := p.fromClient(1, []byte(grokReq(9, c.method, c.params)), ring)
		if c.ok {
			if f == nil || len(r) != 0 {
				t.Errorf("%s: refused %v", name, r)
				continue
			}
			var m acpMsg
			_ = json.Unmarshal(f, &m)
			if m.Method != c.method || strings.Contains(string(m.Params), "_meta") || !strings.Contains(string(m.Params), `"sessionId":"`+sid+`"`) {
				t.Errorf("%s: forwarded %s", name, f)
			}
		} else if f != nil || len(r) != 1 {
			t.Errorf("%s: forwarded %q", name, f)
		}
	}
	// Send now while a prompt runs: exact keys, the text as sent.
	p, ring, _ := grokProxy(t)
	if f, _ := p.fromClient(1, []byte(grokReq(4, "session/prompt", `{"sessionId":"`+sid+`","prompt":[{"type":"text","text":"go"}]}`)), ring); f == nil {
		t.Fatal("the prompt was refused")
	}
	f, r := p.fromClient(1, []byte(grokReq(5, "_x.ai/interject", `{"sessionId":"`+sid+`","interjectionId":"steer-0001","text":"also this"}`)), ring)
	if f == nil || len(r) != 0 || !strings.Contains(string(f), `"text":"also this"`) || !strings.Contains(string(f), `"interjectionId":"steer-0001"`) {
		t.Fatalf("interject during a turn: %q %v", f, r)
	}
}

func TestAcpGrokMetaPerMethod(t *testing.T) {
	sid := testGrokSession
	cancel := func(params string) []byte {
		p, ring, _ := grokProxy(t)
		f, _ := p.fromClient(1, []byte(`{"jsonrpc":"2.0","method":"session/cancel","params":`+params+`}`+"\n"), ring)
		return f
	}
	for name, c := range map[string]struct {
		params string
		want   string // "" = dropped
	}{
		"no _meta is Interrupt's false":  {`{"sessionId":"` + sid + `"}`, `"cancelSubagents":false`},
		"false":                          {`{"sessionId":"` + sid + `","_meta":{"cancelSubagents":false}}`, `"cancelSubagents":false`},
		"true":                           {`{"sessionId":"` + sid + `","_meta":{"cancelSubagents":true}}`, `"cancelSubagents":true`},
		"a string":                       {`{"sessionId":"` + sid + `","_meta":{"cancelSubagents":"true"}}`, ""},
		"another key":                    {`{"sessionId":"` + sid + `","_meta":{"cancelSubagents":false,"cancelTrigger":"x"}}`, ""},
		"rewindIfNoOutput":               {`{"sessionId":"` + sid + `","_meta":{"rewindIfNoOutput":true}}`, ""},
		"an empty _meta":                 {`{"sessionId":"` + sid + `","_meta":{}}`, ""},
		"a key in another case":          {`{"sessionId":"` + sid + `","_meta":{"CancelSubagents":true}}`, ""},
		"another session":                {`{"sessionId":"` + testAgySession + `"}`, ""},
		"an extra top-level key":         {`{"sessionId":"` + sid + `","reason":"x"}`, ""},
		"a duplicate key":                {`{"sessionId":"` + sid + `","_meta":{"cancelSubagents":false,"cancelSubagents":true}}`, ""},
		"_meta that is not an object":    {`{"sessionId":"` + sid + `","_meta":true}`, ""},
		"a null value for the boolean":   {`{"sessionId":"` + sid + `","_meta":{"cancelSubagents":null}}`, ""},
		"a nested object for the switch": {`{"sessionId":"` + sid + `","_meta":{"cancelSubagents":{}}}`, ""},
	} {
		f := cancel(c.params)
		switch {
		case c.want == "" && f != nil:
			t.Errorf("%s: forwarded %s", name, f)
		case c.want != "" && string(f) != `{"jsonrpc":"2.0","method":"session/cancel","params":{"_meta":{`+c.want+`},"sessionId":"`+sid+`"}}`+"\n":
			t.Errorf("%s: forwarded %q, want %s and nothing else", name, f, c.want)
		}
	}
	// session/new and session/load: no _meta at all (Auto is not offered: autoMode never; yoloMode never).
	for _, meta := range []string{`{"autoMode":true}`, `{"autoMode":false}`, `{"yoloMode":true}`, `{"yoloMode":false}`, `{}`} {
		p, ring, dir := grokProxy(t)
		f, r := p.fromClient(1, []byte(grokReq(2, "session/load", `{"sessionId":"`+sid+`","cwd":"`+dir+`","mcpServers":[],"_meta":`+meta+`}`)), ring)
		if f != nil || len(r) != 1 || !strings.Contains(string(r[0].line), `"code":-32014`) {
			t.Errorf("load with _meta %s: forwarded %q", meta, f)
		}
		p2 := newAcpProto(grokSpec(dir, testGrokPending), "")
		f, r = p2.fromClient(1, []byte(grokReq(2, "session/new", `{"cwd":"`+dir+`","mcpServers":[],"_meta":`+meta+`}`)), ring)
		if f != nil || len(r) != 1 || !strings.Contains(string(r[0].line), `"code":-32014`) {
			t.Errorf("new with _meta %s: forwarded %q", meta, f)
		}
	}
	// agy's row lets no _meta through: its cancel is rebuilt with the session only.
	ap := newAcpProto(agySpec(shortDir(t), testAgySession), "")
	f, _ := ap.fromClient(1, []byte(`{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"`+testAgySession+`","_meta":{"cancelSubagents":true}}}`+"\n"), newProtoRing(t))
	if f != nil {
		t.Errorf("agy forwarded a cancel with _meta: %s", f)
	}
}

func TestAcpGrokInitializeOffersNoCapability(t *testing.T) {
	for caps, ok := range map[string]bool{
		`{}`: true,
		`{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false}`: true,
		`{"elicitation":{"form":{}}}`:                                          false,
		`{"terminal":true}`:                                                    false,
		`{"fs":{"readTextFile":true}}`:                                         false,
		`{"_meta":{"terminal_output":true}}`:                                   false,
	} {
		p, ring, _ := grokProxy(t)
		f, r := p.fromClient(1, []byte(grokReq(1, "initialize", `{"protocolVersion":1,"clientCapabilities":`+caps+`}`)), ring)
		if ok != (f != nil) {
			t.Errorf("%s: forwarded %q replies %v", caps, f, r)
		}
		if !ok && (len(r) != 1 || !strings.Contains(string(r[0].line), "grok")) {
			t.Errorf("%s: the refusal does not name grok: %v", caps, r)
		}
	}
	// agy's own check is unchanged: form questions pass.
	if _, r := checkInitialize(json.RawMessage(`{"protocolVersion":1,"clientCapabilities":{"elicitation":{"form":{}}}}`)); r != nil {
		t.Errorf("agy's form questions refused: %v", r.why)
	}
}

func TestAcpGrokAnswersAnyAgentRequestButPermissionAtOnce(t *testing.T) {
	sid := testGrokSession
	for _, method := range []string{"_x.ai/mcp/elicit", "cursor/create_plan", "_x.ai/plan/create", "elicitation/create", "fs/read_text_file", "terminal/create"} {
		p, ring, _ := grokProxy(t)
		p.fromClient(1, []byte(grokReq(4, "session/prompt", `{"sessionId":"`+sid+`","prompt":[{"type":"text","text":"go"}]}`)), ring)
		before := ring.nextSeq()
		d, back := p.fromServer([]byte(`{"jsonrpc":"2.0","id":"r1","method":"`+method+`","params":{"sessionId":"`+sid+`"}}`), ring, 1)
		if len(d) != 0 || len(back) != 1 || !strings.Contains(string(back[0]), `"code":-32601`) && !strings.Contains(string(back[0]), "cancel") || ring.nextSeq() != before {
			t.Errorf("%s: directs %v back %q ring moved %v", method, d, back, ring.nextSeq() != before)
		}
	}
	p, ring, _ := grokProxy(t)
	p.fromClient(1, []byte(grokReq(4, "session/prompt", `{"sessionId":"`+sid+`","prompt":[{"type":"text","text":"go"}]}`)), ring)
	if _, back := p.fromServer([]byte(`{"jsonrpc":"2.0","id":"r1","method":"session/request_permission","params":{"sessionId":"`+sid+`","toolCall":{"toolCallId":"c"},"options":[]}}`), ring, 1); len(back) != 0 {
		t.Errorf("a permission request was declined: %q", back)
	}
}

// ---- background set, child sessions, turns grok starts by itself (GT35, GT37, GT44, GT45) ----

func ringText(t *testing.T, ring *frameRing) string {
	t.Helper()
	frames, _, _, _, err := ring.since(0)
	if err != nil {
		t.Fatal(err)
	}
	var b strings.Builder
	for _, f := range frames {
		b.Write(f.Line)
		b.WriteByte('\n')
	}
	return b.String()
}

func TestAcpGrokDropsAndCountsFramesOfAnUnknownSession(t *testing.T) {
	p, ring, _ := grokProxy(t)
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"aaaaaaaa-0000-4000-8000-000000000000","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"x"}}}}`), ring, 1)
	if ringText(t, ring) != "" || p.grok.dropped != 1 {
		t.Fatalf("an unknown session's frame reached the ring: %q", ringText(t, ring))
	}
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_x.ai/session_notification","params":{"sessionId":"`+testGrokSession+`","update":{"sessionUpdate":"subagent_spawned","subagent_id":"s1","child_session_id":"`+testGrokChild+`"}}}`), ring, 1)
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"`+testGrokChild+`","update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"child"}}}}`), ring, 1)
	if !strings.Contains(ringText(t, ring), `"text":"child"`) || p.grok.dropped != 1 {
		t.Fatalf("a child's frame was not forwarded: %q", ringText(t, ring))
	}
	// A frame of no session (grok's global notices) passes.
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_x.ai/models/update","params":{"models":[]}}`), ring, 1)
	if !strings.Contains(ringText(t, ring), "_x.ai/models/update") {
		t.Fatal("a global notice was dropped")
	}
	if !strings.Contains(string(p.stateLine(1, ring)), `"dropped":1`) {
		t.Fatalf("the state line does not count it: %s", p.stateLine(1, ring))
	}
}

func TestAcpGrokSelfStartedTurn(t *testing.T) {
	sid := testGrokSession
	queue := func(run string) []byte {
		return []byte(`{"jsonrpc":"2.0","method":"_x.ai/queue/changed","params":{"sessionId":"` + sid + `","entries":[],"runningPromptId":` + run + `,"runningKind":"prompt"}}`)
	}
	turnDone := []byte(`{"jsonrpc":"2.0","method":"_x.ai/session_notification","params":{"sessionId":"` + sid + `","update":{"sessionUpdate":"turn_completed","prompt_id":"task-completed-x","stop_reason":"end_turn"}}}`)
	notice := []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"` + sid + `","update":{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"<system_notification>x</system_notification>"}}}}`)
	idle := []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"` + sid + `","update":{"sessionUpdate":"available_commands_update","availableCommands":[]}}}`)

	t.Run("with a view: framed, busy, the load guard holds, nothing cancelled", func(t *testing.T) {
		p, ring, dir := grokProxy(t)
		if _, back := p.fromServer(idle, ring, 1); len(back) != 0 || p.busy() {
			t.Fatal("an idle update started a turn")
		}
		if _, back := p.fromServer(queue(`"remote-turn-1"`), ring, 1); len(back) != 0 {
			t.Fatalf("a watched turn was cancelled: %q", back)
		}
		if !p.busy() || !strings.Contains(ringText(t, ring), acpSelfTurnStarted) || !strings.Contains(ringText(t, ring), `"stopped":false`) {
			t.Fatalf("not framed as running: %s", ringText(t, ring))
		}
		if !strings.Contains(string(p.stateLine(1, ring)), `"selfTurn":true`) {
			t.Fatal("the state line does not say a turn runs")
		}
		_, r := p.fromClient(1, []byte(grokReq(3, "session/load", `{"sessionId":"`+sid+`","cwd":"`+dir+`","mcpServers":[]}`)), ring)
		if len(r) != 1 || !strings.Contains(string(r[0].line), `"code":-32010`) {
			t.Fatalf("a load during grok's own turn: %v", r)
		}
		// Interrupt reaches grok with cancelSubagents false.
		if f, _ := p.fromClient(1, []byte(`{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"`+sid+`"}}`+"\n"), ring); !strings.Contains(string(f), `"cancelSubagents":false`) {
			t.Fatalf("Interrupt: %s", f)
		}
		p.fromServer(turnDone, ring, 1)
		if p.busy() || !strings.Contains(ringText(t, ring), acpSelfTurnEnded) {
			t.Fatal("the turn did not end at turn_completed")
		}
	})
	t.Run("detected by an update with no queue frame", func(t *testing.T) {
		p, ring, _ := grokProxy(t)
		p.fromServer(notice, ring, 1)
		if !p.busy() {
			t.Fatal("grok's own notice did not start a turn")
		}
		p.fromServer(queue("null"), ring, 1)
		if p.busy() {
			t.Fatal("an empty queue did not end it")
		}
	})
	t.Run("an update of an earlier call starts no turn (what grok sends after a load of a session with a background command)", func(t *testing.T) {
		p, ring, _ := grokProxy(t)
		late := []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"` + sid + `","update":{"sessionUpdate":"tool_call_update","toolCallId":"call-bg","status":"completed","rawOutput":{"type":"BackgroundTaskStarted"}}}}`)
		if _, back := p.fromServer(late, ring, 0); len(back) != 0 || p.busy() || strings.Contains(ringText(t, ring), acpSelfTurnStarted) {
			t.Fatalf("a late tool_call_update read as grok's own turn (cancel: %q): %s", back, ringText(t, ring))
		}
		if !strings.Contains(ringText(t, ring), "call-bg") {
			t.Fatal("the update itself was not forwarded")
		}
		// A NEW call still starts one.
		fresh := []byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"` + sid + `","update":{"sessionUpdate":"tool_call","toolCallId":"call-2","title":"run"}}}`)
		if p.fromServer(fresh, ring, 1); !p.busy() {
			t.Fatal("a new tool call did not start a turn")
		}
	})
	t.Run("Interrupt ends a turn of grok's own at once, with no turn_completed; its next output counts it again", func(t *testing.T) {
		p, ring, _ := grokProxy(t)
		p.fromServer(notice, ring, 1)
		if !p.busy() {
			t.Fatal("grok's own notice did not start a turn")
		}
		f, _ := p.fromClient(1, []byte(`{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"`+sid+`"}}`+"\n"), ring)
		if !strings.Contains(string(f), `"cancelSubagents":false`) {
			t.Fatalf("Interrupt was not forwarded: %s", f)
		}
		if p.busy() || strings.Count(ringText(t, ring), acpSelfTurnEnded) != 1 {
			t.Fatalf("the turn still counts after Interrupt: %s", ringText(t, ring))
		}
		// A cancel grok would not take (another session's) ends nothing.
		p.fromServer(notice, ring, 1)
		if f, _ := p.fromClient(1, []byte(`{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"other"}}`+"\n"), ring); f != nil || !p.busy() {
			t.Fatalf("a dropped cancel ended the turn: %s", f)
		}
		// grok's own end is then the only end, once.
		p.fromServer(turnDone, ring, 1)
		if p.busy() || strings.Count(ringText(t, ring), acpSelfTurnEnded) != 2 {
			t.Fatalf("turn_completed did not end it once: %s", ringText(t, ring))
		}
	})
	t.Run("Interrupt of a client prompt leaves the proxy's turn state alone", func(t *testing.T) {
		p, ring, _ := grokProxy(t)
		p.fromClient(1, []byte(grokReq(4, "session/prompt", `{"sessionId":"`+sid+`","prompt":[{"type":"text","text":"go"}]}`)), ring)
		p.fromClient(1, []byte(`{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"`+sid+`"}}`+"\n"), ring)
		if strings.Contains(ringText(t, ring), acpSelfTurnEnded) || !p.busy() {
			t.Fatalf("a client prompt's Interrupt was read as the end of a turn of grok's own: %s", ringText(t, ring))
		}
	})
	t.Run("with no view: cancelled at once, the turn only, and told to the next view", func(t *testing.T) {
		p, ring, _ := grokProxy(t)
		_, back := p.fromServer(queue(`"remote-turn-2"`), ring, 0)
		if len(back) != 1 || !strings.Contains(string(back[0]), `"method":"session/cancel"`) || !strings.Contains(string(back[0]), `"cancelSubagents":false`) {
			t.Fatalf("not cancelled: %q", back)
		}
		if !strings.Contains(ringText(t, ring), `"stopped":true`) {
			t.Fatal("the ring does not say it was stopped")
		}
		if _, back := p.fromServer(notice, ring, 0); len(back) != 0 {
			t.Fatalf("cancelled twice: %q", back)
		}
		if s := string(p.stateLine(1, ring)); !strings.Contains(s, `"selfTurnsStopped":1`) {
			t.Fatalf("the next view is not told: %s", s)
		}
		if s := string(p.stateLine(1, ring)); !strings.Contains(s, `"selfTurnsStopped":0`) {
			t.Fatalf("told twice: %s", s)
		}
	})
	t.Run("not while a client prompt is open, nor during a load", func(t *testing.T) {
		p, ring, dir := grokProxy(t)
		p.fromClient(1, []byte(grokReq(4, "session/prompt", `{"sessionId":"`+sid+`","prompt":[{"type":"text","text":"go"}]}`)), ring)
		if _, back := p.fromServer(queue(`"client-4"`), ring, 0); len(back) != 0 || p.grok.selfTurn {
			t.Fatal("a client prompt's queue frame read as grok's own turn")
		}
		p2 := newAcpProto(grokSpec(dir, sid), "")
		ring2 := newProtoRing(t)
		p2.fromClient(1, []byte(grokReq(3, "session/load", `{"sessionId":"`+sid+`","cwd":"`+dir+`","mcpServers":[]}`)), ring2)
		if _, back := p2.fromServer(notice, ring2, 0); len(back) != 0 || p2.grok.selfTurn {
			t.Fatal("a load's replay read as grok's own turn")
		}
	})
}

func TestAcpGrokBackgroundSet(t *testing.T) {
	sid := testGrokSession
	tid, _ := json.Marshal(testGrokTask)
	p, ring, _ := grokProxy(t)
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_x.ai/task_backgrounded","params":{"sessionId":"`+sid+`","update":{"sessionUpdate":"task_backgrounded","task_id":`+string(tid)+`}}}`), ring, 1)
	if !p.busy() || !p.grok.tasks[testGrokTask] {
		t.Fatal("a background task is not counted")
	}
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_x.ai/session_notification","params":{"sessionId":"`+sid+`","update":{"sessionUpdate":"subagent_spawned","subagent_id":"s1","child_session_id":"`+testGrokChild+`"}}}`), ring, 1)
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_x.ai/task_completed","params":{"sessionId":"`+sid+`","update":{"sessionUpdate":"task_completed","task_snapshot":{"task_id":`+string(tid)+`}}}}`), ring, 1)
	if !p.busy() {
		t.Fatal("a running subagent is not counted")
	}
	st := string(p.stateLine(1, ring))
	if !strings.Contains(st, `"subagentId":"s1"`) || !strings.Contains(st, `"childSessionId":"`+testGrokChild+`"`) || !strings.Contains(st, `"level":"ask"`) {
		t.Fatalf("state line: %s", st)
	}
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_x.ai/session_notification","params":{"sessionId":"`+sid+`","update":{"sessionUpdate":"subagent_finished","subagent_id":"s1","child_session_id":"`+testGrokChild+`","status":"completed"}}}`), ring, 1)
	if p.busy() {
		t.Fatal("the set did not empty")
	}
	// A load's replay of a spawn routes the child's frames but runs nothing.
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_x.ai/session/update","params":{"sessionId":"`+sid+`","update":{"sessionUpdate":"subagent_spawned","subagent_id":"s2","child_session_id":"c2"}}}`), ring, 1)
	if p.busy() || p.grok.children["c2"] != "s2" {
		t.Fatal("a replayed spawn counted as running work")
	}
	// After a load answers, the proxy asks grok's live lists; their answers replace the set.
	dir := p.dir
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_x.ai/task_backgrounded","params":{"sessionId":"`+sid+`","update":{"sessionUpdate":"task_backgrounded","task_id":"stale"}}}`), ring, 1)
	p.fromClient(1, []byte(grokReq(3, "session/load", `{"sessionId":"`+sid+`","cwd":"`+dir+`","mcpServers":[]}`)), ring)
	_, back := p.fromServer([]byte(`{"jsonrpc":"2.0","id":1,"result":{"modes":{}}}`), ring, 1)
	if len(back) != 2 || !strings.Contains(string(back[0]), "_x.ai/task/list") || !strings.Contains(string(back[1]), "_x.ai/subagent/list_running") {
		t.Fatalf("no true-up after the load: %q", back)
	}
	var ids []string
	for _, l := range back {
		var m acpMsg
		_ = json.Unmarshal(l, &m)
		ids = append(ids, string(m.ID))
	}
	d, _ := p.fromServer([]byte(`{"jsonrpc":"2.0","id":`+ids[0]+`,"result":{"result":{"tasks":[{"task_id":"live","completed":false},{"task_id":"old","completed":true}]}}}`), ring, 1)
	d2, _ := p.fromServer([]byte(`{"jsonrpc":"2.0","id":`+ids[1]+`,"result":{"result":{"subagents":[]}}}`), ring, 1)
	if len(d)+len(d2) != 0 {
		t.Fatal("the proxy's own answers reached a view")
	}
	if got := sortedKeys(p.grok.tasks); !reflect.DeepEqual(got, []string{"live"}) {
		t.Fatalf("tasks after the true-up: %v", got)
	}
	// grok exits: its background work is gone with it.
	p.agyExited(ring)
	if p.busy() {
		t.Fatal("busy after grok exited")
	}
}

func TestAcpGrokHoldsARunningSubagentsRequest(t *testing.T) {
	sid := testGrokSession
	spawn := []byte(`{"jsonrpc":"2.0","method":"_x.ai/session_notification","params":{"sessionId":"` + sid + `","update":{"sessionUpdate":"subagent_spawned","subagent_id":"s1","child_session_id":"` + testGrokChild + `"}}}`)
	ask := func(id string) []byte {
		return []byte(`{"jsonrpc":"2.0","id":"` + id + `","method":"session/request_permission","params":{"sessionId":"` + sid + `","toolCall":{"toolCallId":"c","_meta":{"x.ai/requestingSessionId":"` + testGrokChild + `"}},"options":[{"optionId":"allow-once","kind":"allow_once"}]}}`)
	}
	p, ring, _ := grokProxy(t)
	p.fromServer(spawn, ring, 0)
	// No prompt open, no view: held, not declined.
	if d, back := p.fromServer(ask("r1"), ring, 0); len(back) != 0 || len(d) != 0 {
		t.Fatalf("a running subagent's request was declined: %q", back)
	}
	st := string(p.stateLine(2, ring))
	if !strings.Contains(st, `"child":"`+testGrokChild+`"`) {
		t.Fatalf("not listed as the subagent's: %s", st)
	}
	if got := p.replay(2, 0, ring.nextSeq()-1); len(got) != 1 {
		t.Fatalf("not shown at the next attach: %v", got)
	}
	// A view that detaches leaves it waiting.
	if back := p.detached(2); len(back) != 0 {
		t.Fatalf("declined on detach: %q", back)
	}
	// The subagent ends: declined.
	_, back := p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_x.ai/session_notification","params":{"sessionId":"`+sid+`","update":{"sessionUpdate":"subagent_finished","subagent_id":"s1","child_session_id":"`+testGrokChild+`","status":"completed"}}}`), ring, 0)
	if len(back) != 1 || !strings.Contains(string(back[0]), `"outcome":"cancelled"`) || !strings.Contains(string(back[0]), `"id":"r1"`) {
		t.Fatalf("not declined when the subagent ended: %q", back)
	}
	if len(p.pending) != 0 || !strings.Contains(ringText(t, ring), acpRequestAnswered) {
		t.Fatal("still pending")
	}
	// A request kept through a prompt's end while its subagent runs.
	p2, ring2, _ := grokProxy(t)
	p2.fromServer(spawn, ring2, 1)
	p2.fromClient(1, []byte(grokReq(4, "session/prompt", `{"sessionId":"`+sid+`","prompt":[{"type":"text","text":"go"}]}`)), ring2)
	p2.fromServer(ask("r2"), ring2, 1)
	p2.fromServer([]byte(`{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}`), ring2, 1)
	if len(p2.pending) != 1 {
		t.Fatal("the subagent's request was dropped with the prompt")
	}
	// A request naming a session the proxy does not know is declined.
	p3, ring3, _ := grokProxy(t)
	p3.fromClient(1, []byte(grokReq(4, "session/prompt", `{"sessionId":"`+sid+`","prompt":[{"type":"text","text":"go"}]}`)), ring3)
	if _, back := p3.fromServer([]byte(`{"jsonrpc":"2.0","id":"r3","method":"session/request_permission","params":{"sessionId":"bbbbbbbb-0000-4000-8000-000000000000","toolCall":{},"options":[]}}`), ring3, 1); len(back) != 1 {
		t.Fatalf("a foreign session's request was not declined: %q", back)
	}
}

// The approval option rule at the proxy (GT9): a view's answer to grok's permission request goes to
// grok only when it selects an option of kind allow_once or reject_once, or allow-edits-session by
// its exact id, or is cancelled; any other answer is dropped and the request still waits. A selected
// allow-edits-session is told in the state line.
func TestAcpGrokAnswersOnlyByTheApprovalRule(t *testing.T) {
	sid := testGrokSession
	sets := [][2]string{
		{`[{"optionId":"always-allow","kind":"allow_always"},{"optionId":"allow-once","kind":"allow_once"},{"optionId":"reject-once","kind":"reject_once"},{"optionId":"reject-always","kind":"reject_always"}]`, "always-allow,reject-always"},
		{`[{"optionId":"allow-edits-session","kind":"allow_always"},{"optionId":"allow-once","kind":"allow_once"},{"optionId":"reject-once","kind":"reject_once"}]`, ""},
		{`[{"optionId":"allow-once","kind":"allow_once"},{"optionId":"allow-always","kind":"allow_always"},{"optionId":"reject-once","kind":"reject_once"}]`, "allow-always"},
		{`[{"optionId":"allow-edits-session","kind":"reject_always"},{"optionId":"x","kind":"other"},{"optionId":"allow-once","kind":"allow_once"}]`, "allow-edits-session,x"},
		// A persisting id is refused by its id even when grok labels it a one-time kind.
		{`[{"optionId":"always-allow","kind":"allow_once"},{"optionId":"allow-always","kind":"allow_once"},{"optionId":"reject-always","kind":"reject_once"},{"optionId":"allow-once","kind":"allow_once"}]`, "always-allow,allow-always,reject-always"},
	}
	for i, set := range sets {
		p, ring, _ := grokProxy(t)
		p.fromClient(1, []byte(grokReq(4, "session/prompt", `{"sessionId":"`+sid+`","prompt":[{"type":"text","text":"go"}]}`)), ring)
		ask := func(id string) {
			p.fromServer([]byte(`{"jsonrpc":"2.0","id":"`+id+`","method":"session/request_permission","params":{"sessionId":"`+sid+`","toolCall":{"toolCallId":"c"},"options":`+set[0]+`}}`), ring, 1)
		}
		answer := func(id, result string) []byte {
			fwd, _ := p.fromClient(1, []byte(`{"jsonrpc":"2.0","id":"`+id+`","result":`+result+`}`), ring)
			return fwd
		}
		n := 0
		for _, bad := range strings.Split(set[1], ",") {
			if bad == "" {
				continue
			}
			n++
			id := fmt.Sprintf("b%d", n)
			ask(id)
			if fwd := answer(id, `{"outcome":{"outcome":"selected","optionId":"`+bad+`"}}`); fwd != nil {
				t.Fatalf("set %d: %s was sent to grok: %s", i, bad, fwd)
			}
			if _, waits := p.pending[acpIDKey(json.RawMessage(`"`+id+`"`))]; !waits {
				t.Fatalf("set %d: the request no longer waits after a refused %s", i, bad)
			}
		}
		ask("e")
		for _, odd := range []string{`{"outcome":{"outcome":"selected","optionId":"allow-once","extra":1}}`, `{"outcome":{"outcome":"selected"}}`, `{"outcome":"selected"}`, `{"outcome":{"outcome":"cancelled"},"x":1}`,
			`{"outcome":{"outcome":"cancelled","optionId":"allow-once"}}`, `{"outcome":{"outcome":"cancelled","x":null}}`} {
			if fwd := answer("e", odd); fwd != nil {
				t.Fatalf("set %d: %s was sent", i, odd)
			}
		}
		if fwd := answer("e", `{"outcome":{"outcome":"selected","optionId":"allow-once"}}`); fwd == nil {
			t.Fatalf("set %d: allow-once was not sent", i)
		}
		ask("c")
		if fwd := answer("c", `{"outcome":{"outcome":"cancelled"}}`); fwd == nil {
			t.Fatalf("set %d: cancelled was not sent", i)
		}
		if i == 1 {
			if strings.Contains(string(p.stateLine(1, ring)), `"editsSession":true`) {
				t.Fatal("editsSession before it was chosen")
			}
			ask("s")
			if fwd := answer("s", `{"outcome":{"outcome":"selected","optionId":"allow-edits-session"}}`); fwd == nil {
				t.Fatal("allow-edits-session was not sent")
			}
			if !strings.Contains(string(p.stateLine(1, ring)), `"editsSession":true`) {
				t.Fatal("the state line does not tell allow-edits-session")
			}
		}
	}
}

// Two options with one id: the proxy cannot tell which one an answer means, so it forwards only a
// cancel (the adapter cancels such a request itself).
func TestAcpGrokDuplicateOptionIDsForwardOnlyACancel(t *testing.T) {
	sid := testGrokSession
	p, ring, _ := grokProxy(t)
	p.fromClient(1, []byte(grokReq(4, "session/prompt", `{"sessionId":"`+sid+`","prompt":[{"type":"text","text":"go"}]}`)), ring)
	set := `[{"optionId":"allow-once","kind":"allow_once"},{"optionId":"allow-once","kind":"allow_always"},{"optionId":"reject-once","kind":"reject_once"}]`
	ask := func(id string) {
		p.fromServer([]byte(`{"jsonrpc":"2.0","id":"`+id+`","method":"session/request_permission","params":{"sessionId":"`+sid+`","toolCall":{"toolCallId":"c"},"options":`+set+`}}`), ring, 1)
	}
	ask("d1")
	for _, opt := range []string{"allow-once", "reject-once"} {
		if fwd, _ := p.fromClient(1, []byte(`{"jsonrpc":"2.0","id":"d1","result":{"outcome":{"outcome":"selected","optionId":"`+opt+`"}}}`), ring); fwd != nil {
			t.Fatalf("%s was sent for a request with a duplicate option id: %s", opt, fwd)
		}
	}
	if fwd, _ := p.fromClient(1, []byte(`{"jsonrpc":"2.0","id":"d1","result":{"outcome":{"outcome":"cancelled"}}}`), ring); fwd == nil {
		t.Fatal("the cancel was not sent")
	}
}

// After a load the proxy's own true-up replaces the set from grok's live lists, and the replaced set
// reaches the view as a background frame in the ring (the view's rows are trued up from it).
func TestAcpGrokTrueUpWritesTheBackgroundFrame(t *testing.T) {
	sid := testGrokSession
	p, ring, _ := grokProxy(t)
	p.fromClient(1, []byte(grokReq(3, "session/load", `{"sessionId":"`+sid+`","cwd":"`+p.dir+`","mcpServers":[]}`)), ring)
	_, back := p.fromServer([]byte(`{"jsonrpc":"2.0","id":1,"result":{"modes":{}}}`), ring, 1)
	if len(back) != 2 {
		t.Fatalf("no true-up: %q", back)
	}
	var ids []string
	for _, l := range back {
		var m acpMsg
		_ = json.Unmarshal(l, &m)
		ids = append(ids, string(m.ID))
	}
	before := ringText(t, ring)
	if strings.Contains(before, acpGrokBackground) {
		t.Fatal("a background frame before grok's lists answered")
	}
	p.fromServer([]byte(`{"jsonrpc":"2.0","id":`+ids[1]+`,"result":{"result":{"subagents":[{"subagentId":"s1","childSessionId":"`+testGrokChild+`"}]}}}`), ring, 1)
	text := ringText(t, ring)
	if !strings.Contains(text, acpGrokBackground) || !strings.Contains(text, `"subagentId":"s1"`) {
		t.Fatalf("the replaced set is not in the ring: %s", text)
	}
	// A failed list writes nothing.
	n := strings.Count(ringText(t, ring), acpGrokBackground)
	p.fromServer([]byte(`{"jsonrpc":"2.0","id":`+ids[0]+`,"error":{"code":-32603,"message":"no"}}`), ring, 1)
	if strings.Count(ringText(t, ring), acpGrokBackground) != n {
		t.Fatal("a failed list wrote a background frame")
	}
}

// ---- the broker with a fake grok (GT33, GT37, GT38, GT49) ----

func startGrokBroker(t *testing.T, mutate func(*brokerConfig)) agyEnvT {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	log := filepath.Join(shortDir(t), "stub.log")
	var root string
	env := startTestBroker(t, func(c *brokerConfig) {
		root = c.Spec.Dir
		c.Spec = grokSpec(root, testGrokSession)
		c.Binary = exe
		c.Env = []string{"PATH=/usr/bin:/bin", "HOME=/home/someone", "AC_TEST_STUB=grok", "AC_STUB_LOG=" + log}
		if mutate != nil {
			mutate(c)
		}
	})
	return agyEnvT{brokerEnv: env, log: log, root: root}
}

func grokOpen(t *testing.T, e agyEnvT) attached {
	t.Helper()
	a := attach(t, e.dir, 0)
	a.state(t)
	a.send(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}`)
	a.expectAnswer(t, "1")
	return a
}

func grokPromptLine(id int, text string) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"session/prompt","params":{"sessionId":%q,"prompt":[{"type":"text","text":%q}]}}`, id, testGrokSession, text)
}

func TestGrokBrokerStopSendsStopAllFirst(t *testing.T) {
	e := startGrokBroker(t, nil)
	a := grokOpen(t, e)
	a.send(grokPromptLine(2, "bg"))
	eventually(t, "the background task is counted", func() bool { return e.b.acp.busy() })
	a.send(grokPromptLine(3, "spawn"))
	eventually(t, "the turns ended", func() bool { return !e.b.acp.promptOpen() })
	e.b.stop()
	lines := e.stubLines()
	cancelAt, killAt, termAt := -1, -1, -1
	for i, l := range lines {
		switch {
		case strings.Contains(l, `"method":"session/cancel"`) && strings.Contains(l, `"cancelSubagents":true`) && cancelAt < 0:
			cancelAt = i
		case strings.Contains(l, `"method":"_x.ai/session/background_work/kill"`) && killAt < 0:
			killAt = i
		case l == "SIGTERM" && termAt < 0:
			termAt = i
		}
	}
	if cancelAt < 0 || killAt <= cancelAt || (termAt >= 0 && termAt <= killAt) {
		t.Fatalf("order: cancel %d kill %d term %d\n%s", cancelAt, killAt, termAt, strings.Join(lines, "\n"))
	}
}

func TestGrokBrokerBackgroundWorkKeepsItAliveUpToItsBound(t *testing.T) {
	e := startGrokBroker(t, func(c *brokerConfig) {
		c.Idle = 1 * time.Second
		c.OpenPromptMaxIdle = time.Hour // agy's bound: never grok's
	})
	a := grokOpen(t, e)
	a.send(grokPromptLine(2, "bg"))
	eventually(t, "the background task is counted", func() bool { return e.b.acp.busy() && !e.b.acp.promptOpen() })
	left := time.Now()
	a.conn.Close()
	time.Sleep(500 * time.Millisecond) // inside the bound: the background work keeps grok
	select {
	case <-e.b.finished:
		t.Fatal("the broker stopped before its bound while background work ran")
	default:
	}
	select {
	case <-e.b.finished:
	case <-time.After(5 * time.Second):
		t.Fatal("the broker outlived its bound")
	}
	if since := time.Since(left); since < 900*time.Millisecond {
		t.Fatalf("stopped %v after the view left, before the bound", since)
	}
	if !e.sawMethod("_x.ai/session/background_work/kill") {
		t.Fatal("the bound's stop did not send Stop all")
	}
	recs := listStopRecords(filepath.Dir(e.dir), testProfile)
	if len(recs) != 1 || recs[0].Reason != stopReasonBackgroundBound || recs[0].Harness != "grok" {
		t.Fatalf("stop records: %+v", recs)
	}
}

// OQ13's bound is hard: a subagent that keeps writing never extends it, since the bound counts from
// the last detach and not from grok's output.
func TestGrokBrokerChattySubagentDoesNotOutliveTheBound(t *testing.T) {
	e := startGrokBroker(t, func(c *brokerConfig) {
		c.Idle = 1 * time.Second
	})
	a := grokOpen(t, e)
	a.send(grokPromptLine(2, "chatty"))
	eventually(t, "the subagent is counted", func() bool { return e.b.acp.busy() && !e.b.acp.promptOpen() })
	a.conn.Close()
	select {
	case <-e.b.finished:
	case <-time.After(6 * time.Second):
		t.Fatal("a chatty subagent kept the broker past its bound")
	}
	if !e.sawMethod("_x.ai/session/background_work/kill") {
		t.Fatal("the bound's stop did not send Stop all")
	}
	recs := listStopRecords(filepath.Dir(e.dir), testProfile)
	if len(recs) != 1 || recs[0].Reason != stopReasonBackgroundBound {
		t.Fatalf("stop records: %+v", recs)
	}
}

// A view that attaches again starts the bound afresh: it counts from the LAST view's leaving.
func TestGrokBrokerBoundCountsFromTheLastDetach(t *testing.T) {
	e := startGrokBroker(t, func(c *brokerConfig) {
		c.Idle = 1 * time.Second
	})
	a := grokOpen(t, e)
	a.send(grokPromptLine(2, "chatty"))
	eventually(t, "the subagent is counted", func() bool { return e.b.acp.busy() && !e.b.acp.promptOpen() })
	a.conn.Close()
	time.Sleep(700 * time.Millisecond)
	b := attach(t, e.dir, 0)
	b.state(t)
	time.Sleep(200 * time.Millisecond)
	left := time.Now()
	b.conn.Close()
	select {
	case <-e.b.finished:
	case <-time.After(6 * time.Second):
		t.Fatal("the broker outlived its bound")
	}
	if since := time.Since(left); since < 900*time.Millisecond {
		t.Fatalf("stopped %v after the last view left: the bound counted from the first", since)
	}
}

func TestGrokBrokerEmptySetFollowsTheOrdinaryIdleRule(t *testing.T) {
	e := startGrokBroker(t, func(c *brokerConfig) {
		c.Idle = 200 * time.Millisecond
		c.OpenPromptMaxIdle = time.Hour
	})
	a := grokOpen(t, e)
	a.send(grokPromptLine(2, "pong"))
	eventually(t, "the turn ended", func() bool { return !e.b.acp.promptOpen() })
	a.conn.Close()
	select {
	case <-e.b.finished:
	case <-time.After(5 * time.Second):
		t.Fatal("an idle grok broker was not stopped")
	}
	if recs := listStopRecords(filepath.Dir(e.dir), testProfile); len(recs) != 0 {
		t.Fatalf("an ordinary idle stop left a record: %+v", recs)
	}
}

func TestGrokBrokerCancelsATurnGrokStartsWithNoView(t *testing.T) {
	e := startGrokBroker(t, nil)
	a := grokOpen(t, e)
	a.send(grokPromptLine(2, "selfturn"))
	eventually(t, "the turn ended", func() bool { return !e.b.acp.promptOpen() })
	a.conn.Close()
	eventually(t, "grok's own turn was cancelled", func() bool {
		for _, l := range e.stubLines() {
			if strings.Contains(l, `"method":"session/cancel"`) && strings.Contains(l, `"cancelSubagents":false`) {
				return true
			}
		}
		return false
	})
	b := attach(t, e.dir, 0)
	var s struct {
		SelfTurnsStopped int `json:"selfTurnsStopped"`
	}
	_, m := b.expectMethod(t, acpSessionState)
	_ = json.Unmarshal(m.Params, &s)
	if s.SelfTurnsStopped != 1 {
		t.Fatalf("the next view is not told: %s", m.Params)
	}
}

func TestGrokStartFindsTheInstalledGrokAndRecordsIt(t *testing.T) {
	e := newCmdEnv(t)
	exe, _ := os.Executable()
	install := filepath.Join(e.base, ".grok", "bin")
	versioned := filepath.Join(e.base, ".grok", "downloads", "2.0.31")
	_ = os.MkdirAll(install, 0o755)
	_ = os.MkdirAll(versioned, 0o755)
	argsFile, envFile, log := filepath.Join(e.base, "grok.args"), filepath.Join(e.base, "grok.env"), filepath.Join(e.base, "grok.log")
	script := "#!/bin/sh\nenv > '" + envFile + "'\nAC_TEST_STUB=grok AC_STUB_LOG='" + log + "' AC_STUB_ARGS='" + argsFile + "' exec '" + exe + "' \"$@\"\n"
	if err := os.WriteFile(filepath.Join(versioned, "grok"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(versioned, "grok"), filepath.Join(install, "grok")); err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(grokSpec(e.proj, testGrokPending))
	e.reap(t, "grokstart1")
	shell, _ := markerShell(t)
	envMap := map[string]string{"SHELL": shell, "HOME": e.base, "PATH": "/usr/bin:/bin", "AC_TEST_BROKER_BASE": e.base,
		"GROK_AUTO_PERMISSION_MODE": "true", "GROK_CONFIG_PATH": "/o.toml", "LD_PRELOAD": "/x.so", "XAI_API_KEY": "users-own"}
	cmd := childCmd(t, "helper-0.1.0-test", []string{"agent-start", "--id", "grokstart1"}, envMap, "")
	cmd.Stdin = strings.NewReader(string(raw))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("agent-start: %v %s", err, out)
	}
	eventually(t, "grok started", func() bool { _, err := os.Stat(argsFile); return err == nil })
	got, _ := os.ReadFile(argsFile)
	if string(got) != "agent\nstdio\n" {
		t.Fatalf("argv %q", got)
	}
	envRaw, _ := os.ReadFile(envFile)
	var grokVars []string
	for _, l := range strings.Split(string(envRaw), "\n") {
		if strings.HasPrefix(l, "GROK_") {
			grokVars = append(grokVars, l)
		}
	}
	sort.Strings(grokVars)
	if !reflect.DeepEqual(grokVars, []string{"GROK_AUTO_PERMISSION_MODE=false"}) || strings.Contains(string(envRaw), "LD_PRELOAD") || !strings.Contains(string(envRaw), "XAI_API_KEY=users-own") {
		t.Fatalf("grok's environment:\n%s", envRaw)
	}
	var m brokerMeta
	mraw, _ := os.ReadFile(filepath.Join(e.dir(testProfile, "grokstart1"), brokerMetaName))
	wantReal, _ := filepath.EvalSymlinks(filepath.Join(versioned, "grok"))
	if json.Unmarshal(mraw, &m) != nil || m.Binary != wantReal || m.Harness != "grok" {
		t.Fatalf("meta: %s (want binary %s)", mraw, wantReal)
	}
}

// An older helper (this build's default case) refuses grok by name: checked for every exhaustive
// switch of the helper through the spec.
func TestGrokIsNotAPassThroughHarness(t *testing.T) {
	s := grokSpec("/w", testGrokPending)
	if _, err := brokerArgv(s); err != nil {
		t.Fatal(err)
	}
	if acpTableFor("grok") == acpNoTable {
		t.Fatal("grok has no ACP row")
	}
}

// ---- earlier sessions (agent-threads grok) ----

func grokOneShotSetup(t *testing.T, env map[string]string) (dir, args, envFile, log string) {
	t.Helper()
	bin := shortDir(t)
	exe, _ := os.Executable()
	log, args, envFile = filepath.Join(bin, "grok.log"), filepath.Join(bin, "grok.args"), filepath.Join(bin, "grok.env")
	script := "#!/bin/sh\nAC_TEST_STUB=grok AC_STUB_LOG='" + log + "' AC_STUB_ARGS='" + args + "' AC_STUB_ENVFILE='" + envFile + "' exec '" + exe + "' \"$@\"\n"
	if err := os.WriteFile(filepath.Join(bin, "grok"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":/usr/bin:/bin")
	t.Setenv("GROK_AUTO_PERMISSION_MODE", "true")
	for k, v := range env {
		t.Setenv(k, v)
	}
	return shortDir(t), args, envFile, log
}

func TestGrokThreadsListsTheDirectorysSessionsAtAsk(t *testing.T) {
	dir := shortDir(t)
	root := realPathOf(dir)
	page := fmt.Sprintf(`{"sessions":[{"sessionId":%q,"cwd":%q,"title":"fix it","updatedAt":"2026-12-20T10:00:00Z"},{"sessionId":"0a0a0a0a-0b0b-4c0c-8d0d-0e0e0e0e0e0e","cwd":"/elsewhere","title":"other"},{"sessionId":"NOT-A-UUID","cwd":%q},{"sessionId":%q,"cwd":%q}]}`, testGrokSession, root, root, testGrokChild, root)
	_, argsFile, envFile, log := grokOneShotSetup(t, map[string]string{"AC_STUB_LIST": writeJSONFile(t, page)})
	code, out, errs := runCmd(threadsCmd, "grok", dir)
	if code != 0 {
		t.Fatalf("agent-threads grok = %d %q", code, errs)
	}
	var res struct {
		Sessions []threadInfo `json:"sessions"`
		Actions  []string     `json:"actions"`
	}
	if json.Unmarshal([]byte(out), &res) != nil || len(res.Sessions) != 2 || res.Sessions[0].ID != testGrokSession || len(res.Actions) != 0 {
		t.Fatalf("listing: %s", out)
	}
	got, _ := os.ReadFile(argsFile)
	if string(got) != "agent\nstdio\n" {
		t.Fatalf("argv %q", got)
	}
	envRaw, _ := os.ReadFile(envFile)
	if !strings.Contains(string(envRaw), "GROK_AUTO_PERMISSION_MODE=false") || strings.Contains(string(envRaw), "GROK_AUTO_PERMISSION_MODE=true") {
		t.Fatalf("not started at Ask:\n%s", envRaw)
	}
	raw, _ := os.ReadFile(log)
	for _, l := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		var m acpMsg
		_ = json.Unmarshal([]byte(l), &m)
		if m.Method != "initialize" && m.Method != "session/list" {
			t.Fatalf("the one-shot sent %q", l)
		}
	}
}

func TestGrokThreadsRefusesAnOlderOrUnnamedVersion(t *testing.T) {
	for _, v := range []string{"2.0.30", "none", "garbage", "1.9.99"} {
		t.Run(v, func(t *testing.T) {
			dir, _, _, _ := grokOneShotSetup(t, map[string]string{"AC_STUB_VERSION": v})
			code, _, errs := runCmd(threadsCmd, "grok", dir)
			if code != 1 || !strings.Contains(errs, "this grok is older than 2.0.31, or names no version") {
				t.Fatalf("agent-threads grok = %d %q", code, errs)
			}
		})
	}
	t.Run("missing", func(t *testing.T) {
		t.Setenv("PATH", shortDir(t))
		t.Setenv("HOME", shortDir(t))
		code, _, errs := runCmd(threadsCmd, "grok", shortDir(t))
		if code != 1 || !strings.Contains(errs, "grok was not found on this host") {
			t.Fatalf("agent-threads grok = %d %q", code, errs)
		}
	})
}
