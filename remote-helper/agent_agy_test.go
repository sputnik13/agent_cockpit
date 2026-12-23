package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// The agy harness on the helper side (docs/proposals/_active_agy-harness.md, package P1): the typed
// spec and its argv and environment, and the broker's ACP proxy. No test runs agy: runAgyStub is a
// stand-in speaking the wire shapes P0 recorded from agy 1.6.1 (JSON-RPC 2.0 lines with `id` last,
// string ids on agy's own requests, a lowercase UUID session id agy makes).

const (
	testAgySession = "325bfd55-a66d-4959-b6b1-533b63671451"
	testAgyPending = "pending-0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b"
	agySessionBody = `"models":{"currentModelId":"m1","availableModels":[{"modelId":"m1","name":"Model One"}]},"modes":{"currentModeId":"default","availableModes":[{"id":"default","name":"Default"},{"id":"accept-edits","name":"Accept edits"},{"id":"plan","name":"Plan"}]},"configOptions":[{"id":"mode","currentValue":"default"}]`
)

// runAgyStub stands in for `agy acp`, run as the test binary itself. It logs every line it reads
// (and SIGTERM) to AC_STUB_LOG. A prompt's text picks what it does: "pong" answers at once, "ask"
// and "question" raise a permission request or a question and end once it is answered, "hang"
// waits for session/cancel, "hangflood N" writes N updates first, "background" ends at once and
// raises a request outside the prompt shortly after.
func runAgyStub() {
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
		wd, _ := os.Getwd()
		_ = os.WriteFile(p, []byte(strings.Join(os.Args[1:], "\n")+"\n--cwd "+wd+"\n"), 0o600)
	}
	if os.Getenv("AC_STUB_DIE") == "1" {
		fmt.Fprintln(os.Stderr, "Error: cannot open /home/someone/.gemini/antigravity-cli/x.db: denied")
		os.Exit(1)
	}
	sig := make(chan os.Signal, 1)
	signal.Notify(sig, syscall.SIGTERM)
	go func() {
		for range sig {
			logLine("SIGTERM")
			if os.Getenv("AC_STUB_IGNORE_TERM") != "1" {
				os.Exit(0)
			}
		}
	}()
	sid := testAgySession
	update := func(u string) {
		emit(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"%s","update":%s}}`, sid, u)
	}
	end := func(id, reason string) {
		emit(`{"jsonrpc":"2.0","result":{"stopReason":"%s","usage":{"totalTokens":3}},"id":%s}`, reason, id)
	}
	var parked []string            // prompts waiting for a cancel
	waiting := map[string]string{} // agy request id -> the prompt it belongs to
	n := 0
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
			emit(`{"jsonrpc":"2.0","result":{"protocolVersion":1,"agentCapabilities":{"loadSession":true},"agentInfo":{"name":"Antigravity ACP Server","version":"1.6.1"}},"id":%s}`, id)
		case "session/new":
			if os.Getenv("AC_STUB_SIGNED_OUT") == "1" {
				emit(`{"jsonrpc":"2.0","error":{"code":-32000,"message":"Authentication required"},"id":%s}`, id)
				continue
			}
			newID := sid
			if v := os.Getenv("AC_STUB_NEW_ID"); v != "" {
				newID = v
			}
			emit(`{"jsonrpc":"2.0","result":{"sessionId":"%s",%s},"id":%s}`, newID, agySessionBody, id)
		case "session/load":
			update(`{"sessionUpdate":"user_message_chunk","content":{"type":"text","text":"earlier"}}`)
			if os.Getenv("AC_STUB_LOAD_FAIL") == "1" {
				emit(`{"jsonrpc":"2.0","error":{"code":-32002,"message":"conversation not found"},"id":%s}`, id)
				continue
			}
			emit(`{"jsonrpc":"2.0","result":{%s},"id":%s}`, agySessionBody, id)
		case "session/set_mode":
			var p struct {
				ModeID string `json:"modeId"`
			}
			_ = json.Unmarshal(m.Params, &p)
			update(fmt.Sprintf(`{"sessionUpdate":"current_mode_update","currentModeId":%q}`, p.ModeID))
			update(fmt.Sprintf(`{"sessionUpdate":"config_option_update","configOptions":[{"id":"mode","currentValue":%q}]}`, p.ModeID))
			emit(`{"jsonrpc":"2.0","result":{},"id":%s}`, id)
		case "session/set_config_option":
			var p struct {
				ConfigID string `json:"configId"`
				Value    string `json:"value"`
			}
			_ = json.Unmarshal(m.Params, &p)
			opts := fmt.Sprintf(`[{"id":%q,"currentValue":%q}]`, p.ConfigID, p.Value)
			update(`{"sessionUpdate":"config_option_update","configOptions":` + opts + `}`)
			emit(`{"jsonrpc":"2.0","result":{"configOptions":%s},"id":%s}`, opts, id)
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
			switch {
			case text == "pong":
				update(`{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"pong"},"messageId":"step-1"}`)
				end(id, "end_turn")
			case text == "ask":
				n++
				rid := fmt.Sprintf(`"%d"`, n)
				waiting[rid] = id
				emit(`{"jsonrpc":"2.0","method":"session/request_permission","params":{"sessionId":"%s","toolCall":{"toolCallId":"c%d","kind":"edit"},"options":[{"optionId":"allow","kind":"allow_once"},{"optionId":"deny","kind":"reject_once"}]},"id":%s}`, sid, n, rid)
			case text == "question":
				n++
				rid := fmt.Sprintf(`"%d"`, n)
				waiting[rid] = id
				emit(`{"jsonrpc":"2.0","method":"elicitation/create","params":{"sessionId":"%s","mode":"form","message":"q","requestedSchema":{"type":"object"}},"id":%s}`, sid, rid)
			case text == "hang":
				parked = append(parked, id)
			case strings.HasPrefix(text, "hangflood "):
				var k int
				fmt.Sscanf(text, "hangflood %d", &k)
				for i := 0; i < k; i++ {
					update(fmt.Sprintf(`{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"%s"},"messageId":"m%d"}`, strings.Repeat("x", 200), i))
				}
				parked = append(parked, id)
			case text == "die": // agy ends in the middle of a turn
				os.Exit(3)
			case text == "bigpong": // an answer over the frame limit, `id` last as agy writes it
				emit(`{"jsonrpc":"2.0","result":{"stopReason":"end_turn","pad":"%s"},"id":%s}`, strings.Repeat("z", maxFrameBytes+10), id)
			case text == "bigask": // a request over the frame limit; its decline ends the turn
				waiting[`"big1"`] = id
				emit(`{"jsonrpc":"2.0","method":"session/request_permission","params":{"sessionId":"%s","pad":"%s"},"id":"big1"}`, sid, strings.Repeat("z", maxFrameBytes+10))
			case text == "background":
				end(id, "end_turn")
				go func() {
					time.Sleep(150 * time.Millisecond)
					emit(`{"jsonrpc":"2.0","method":"session/request_permission","params":{"sessionId":"%s","toolCall":{"toolCallId":"bg","kind":"execute"},"options":[]},"id":"bg1"}`, sid)
				}()
			}
		case "session/cancel":
			if os.Getenv("AC_STUB_IGNORE_CANCEL") == "1" {
				continue
			}
			for _, pid := range parked {
				end(pid, "cancelled")
			}
			for rid, pid := range waiting {
				delete(waiting, rid)
				end(pid, "cancelled")
			}
			parked = nil
		case "":
			if pid, ok := waiting[id]; ok {
				delete(waiting, id)
				update(`{"sessionUpdate":"tool_call_update","toolCallId":"c","status":"completed"}`)
				end(pid, "end_turn")
			}
		}
	}
}

func agySpec(root, session string) agentSpec {
	return agentSpec{Harness: "agy", ProjectRoot: root, Dir: root, SessionID: session, ProjectID: "p1", ProfileHash: testProfile}
}

type agyEnvT struct {
	brokerEnv
	log  string
	root string
}

func startAgyBroker(t *testing.T, session string, extraEnv []string, mutate func(*brokerConfig)) agyEnvT {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	log := filepath.Join(shortDir(t), "stub.log")
	var root string
	env := startTestBroker(t, func(c *brokerConfig) {
		root = c.Spec.Dir
		c.Spec = agySpec(root, session)
		c.Binary = exe
		c.Env = append([]string{"PATH=/usr/bin:/bin", "HOME=/home/someone", "AC_TEST_STUB=agy", "AC_STUB_LOG=" + log}, extraEnv...)
		if mutate != nil {
			mutate(c)
		}
	})
	return agyEnvT{brokerEnv: env, log: log, root: root}
}

// stubLines are the lines the stand-in received ("SIGTERM" for the signal).
func (e agyEnvT) stubLines() []string {
	raw, _ := os.ReadFile(e.log)
	var out []string
	for _, l := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if l != "" {
			out = append(out, l)
		}
	}
	return out
}

func (e agyEnvT) sawMethod(method string) bool {
	for _, l := range e.stubLines() {
		if strings.Contains(l, `"method":"`+method+`"`) {
			return true
		}
	}
	return false
}

type acpMsg struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id"`
	Method  string          `json:"method"`
	Params  json.RawMessage `json:"params"`
	Result  json.RawMessage `json:"result"`
	Error   *struct {
		Code    int    `json:"code"`
		Message string `json:"message"`
	} `json:"error"`
}

// msg reads the next line, a frame ("<seq> <json>") or a direct line ("0 <json>").
func (a attached) msg(t *testing.T) (uint64, acpMsg) {
	t.Helper()
	seq, rest := seqOf(t, a.next(t))
	var m acpMsg
	if err := json.Unmarshal([]byte(rest), &m); err != nil {
		t.Fatalf("not a JSON line: %q", rest)
	}
	return seq, m
}

func (a attached) expectMethod(t *testing.T, method string) (uint64, acpMsg) {
	t.Helper()
	seq, m := a.msg(t)
	if m.Method != method {
		t.Fatalf("got %s (seq %d) %s, want %s", m.Method, seq, m.Params, method)
	}
	return seq, m
}

// expectAnswer reads a direct answer to id.
func (a attached) expectAnswer(t *testing.T, id string) acpMsg {
	t.Helper()
	seq, m := a.msg(t)
	if seq != 0 || string(m.ID) != id || m.Method != "" {
		t.Fatalf("got seq %d %+v (params %s), want the answer to %s", seq, m, m.Params, id)
	}
	return m
}

func (a attached) expectRefused(t *testing.T, id string, code int) {
	t.Helper()
	m := a.expectAnswer(t, id)
	if m.Error == nil || m.Error.Code != code {
		t.Fatalf("answer to %s: %+v, want error %d", id, m, code)
	}
}

func (a attached) quiet(t *testing.T, d time.Duration) {
	t.Helper()
	select {
	case l, ok := <-a.lines:
		if ok {
			t.Fatalf("unexpected line %q", l)
		}
	case <-time.After(d):
	}
}

type stateParams struct {
	Attach       uint64            `json:"attach"`
	AsOf         uint64            `json:"asOf"`
	SessionID    string            `json:"sessionId"`
	Prompts      []json.RawMessage `json:"prompts"`
	Pending      []json.RawMessage `json:"pending"`
	LoadInFlight bool              `json:"loadInFlight"`
	NewInFlight  bool              `json:"newInFlight"`
	Ready        json.RawMessage   `json:"ready"`
	DataDir      string            `json:"dataDir"`
	ConfigIDs    []string          `json:"configIds"`
}

func (a attached) state(t *testing.T) stateParams {
	t.Helper()
	seq, m := a.expectMethod(t, acpSessionState)
	if seq != 0 {
		t.Fatalf("the session state came as frame %d, want a direct line", seq)
	}
	var s stateParams
	if err := json.Unmarshal(m.Params, &s); err != nil {
		t.Fatal(err)
	}
	return s
}

const agyInit = `{"jsonrpc":"2.0","id":%d,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"elicitation":{"form":{}}},"clientInfo":{"name":"c","version":"0"}}}`

func agyNew(id int, cwd string) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"session/new","params":{"cwd":%q,"mcpServers":[]}}`, id, cwd)
}

func agyLoad(id int, session, cwd string) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"session/load","params":{"sessionId":%q,"cwd":%q,"mcpServers":[]}}`, id, session, cwd)
}

func agyPrompt(id int, text string) string {
	return fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"session/prompt","params":{"sessionId":%q,"prompt":[{"type":"text","text":%q}]}}`, id, testAgySession, text)
}

const agyCancel = `{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"` + testAgySession + `"}}`

// agyOpen is a fresh view's handshake and a new session: the state line, initialize, session/new
// with its session-ready frame (seq 1).
func agyOpen(t *testing.T, e agyEnvT) attached {
	t.Helper()
	a := attach(t, e.dir, 0)
	a.state(t)
	a.send(fmt.Sprintf(agyInit, 1))
	a.expectAnswer(t, "1")
	a.send(agyNew(2, e.root))
	if seq, _ := a.expectMethod(t, acpSessionReady); seq != 1 {
		t.Fatalf("session ready is frame %d, want 1", seq)
	}
	if m := a.expectAnswer(t, "2"); !strings.Contains(string(m.Result), testAgySession) {
		t.Fatalf("session/new answer: %s", m.Result)
	}
	return a
}

// AT11: the argv is the shared fixture's for every case, the flag only with allowBypass.
func TestAgyArgvEqualsTheSharedFixture(t *testing.T) {
	var fx struct {
		Cases []struct {
			Name        string   `json:"name"`
			AllowBypass bool     `json:"allowBypass"`
			SessionID   string   `json:"sessionId"`
			Argv        []string `json:"argv"`
		} `json:"cases"`
		Refused []string `json:"refusedSessionIds"`
	}
	readFixture(t, "../../agent/fixtures/agy-broker-argv.json", &fx)
	if len(fx.Cases) != 3 || len(fx.Refused) == 0 {
		t.Fatalf("fixture: %d cases, %d refused ids", len(fx.Cases), len(fx.Refused))
	}
	for _, c := range fx.Cases {
		s := agySpec("/w", c.SessionID)
		s.AllowBypass = c.AllowBypass
		if err := s.validate(); err != nil {
			t.Errorf("%s: refused: %v", c.Name, err)
		}
		got, err := brokerArgv(s)
		if err != nil || !reflect.DeepEqual(got, c.Argv) {
			t.Errorf("%s\n got %q (%v)\nwant %q", c.Name, got, err, c.Argv)
		}
		for _, never := range []string{"login", "--login", "--add-dir", "--agent", "--ide-mcp-port", "--log-file", "--disable-telemetry", "--process-per-session", "--sandbox"} {
			if slices.Contains(got, never) {
				t.Errorf("%s: %s in %q", c.Name, never, got)
			}
		}
		if slices.Contains(got, agySkipPermissions) != c.AllowBypass {
			t.Errorf("%s: the skip flag is %v with allowBypass %v", c.Name, !c.AllowBypass, c.AllowBypass)
		}
	}
	for _, id := range fx.Refused {
		if err := agySpec("/w", id).validate(); err == nil {
			t.Errorf("session id %q was accepted", id)
		}
	}
}

func TestAgySpecIsStrict(t *testing.T) {
	good := agySpec("/w", testAgyPending)
	if err := good.validate(); err != nil {
		t.Fatalf("a valid agy spec was refused: %v", err)
	}
	for name, mut := range map[string]func(*agentSpec){
		"resume":          func(s *agentSpec) { s.SessionID = testAgySession; s.Resume = true },
		"trust keys":      func(s *agentSpec) { s.TrustKeys = []string{"/w"}; s.TrustLevel = "trusted" },
		"trust level":     func(s *agentSpec) { s.TrustLevel = "trusted" },
		"tool access":     func(s *agentSpec) { s.ToolAccess = piToolsConfigured },
		"minimum version": func(s *agentSpec) { s.MinVersion = "1.5.30" },
		"fork":            func(s *agentSpec) { s.ForkFrom = testAgySession },
		"claude-style id": func(s *agentSpec) { s.SessionID = "abcdefgh-1234" },
		"option as id":    func(s *agentSpec) { s.SessionID = "--dangerously-skip-permissions" },
	} {
		s := good
		mut(&s)
		if err := s.validate(); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	base := `{"harness":"agy","projectRoot":"/p","dir":"/p","sessionId":"` + testAgySession + `","projectId":"x","profileHash":"0123456789abcdef"`
	s, err := parseAgentSpec([]byte(base + `,"allowBypass":true}`))
	if err != nil || !s.AllowBypass {
		t.Fatalf("agy with allowBypass: %v %+v", err, s)
	}
	for name, raw := range map[string]string{
		"an argv field":    base + `,"args":["--dangerously-skip-permissions"]}`,
		"an env field":     base + `,"env":{"GEMINI_API_KEY":"x"}}`,
		"a key in capital": base + `,"AllowBypass":true}`,
	} {
		if _, err := parseAgentSpec([]byte(raw)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	for _, h := range []string{"codex", "pi"} {
		spec := agySpec("/w", testAgySession)
		spec.Harness, spec.AllowBypass = h, true
		if h == "pi" {
			spec.ToolAccess, spec.MinVersion = piToolsConfigured, "1.0.0"
		}
		if err := spec.validate(); err == nil || !strings.Contains(err.Error(), "bypass") {
			t.Errorf("%s with allowBypass: %v", h, err)
		}
	}
}

func TestAgyEnvironmentDropsLoaderAndOuterSessionVariables(t *testing.T) {
	base := []string{"PATH=/x", "HOME=/h", "GEMINI_API_KEY=k", "AGY_CLI_DISABLE_AUTO_UPDATE=true", "GOOGLE_GEMINI_BASE_URL=https://e", "NODE_OPTIONS=--require /x", "LD_PRELOAD=/x.so", "DYLD_INSERT_LIBRARIES=/x.dylib", "BUN_X=1"}
	for name := range agyOuterEnv {
		base = append(base, name+"=outer")
	}
	got, err := harnessEnv(agySpec("/w", testAgyPending), base)
	want := []string{"PATH=/x", "HOME=/h", "GEMINI_API_KEY=k", "AGY_CLI_DISABLE_AUTO_UPDATE=true", "GOOGLE_GEMINI_BASE_URL=https://e"}
	if err != nil || !reflect.DeepEqual(got, want) {
		t.Fatalf("agy environment\n got %q (%v)\nwant %q", got, err, want)
	}
	if len(agyOuterEnv) != 10 {
		t.Fatalf("the outer-session names are the ten P0 recorded, got %d", len(agyOuterEnv))
	}
	for _, c := range []struct {
		env  []string
		want string
	}{
		{[]string{"HOME=/home/u"}, "/home/u/.gemini/antigravity-cli"},
		{[]string{"HOME=/home/u/"}, "/home/u/.gemini/antigravity-cli"},
		{[]string{"HOME=/a", "HOME=/b"}, "/b/.gemini/antigravity-cli"}, // exec keeps the last
		{[]string{"HOME=relative"}, ""},
		{nil, ""},
	} {
		if got := agyDataDir(c.env); got != c.want {
			t.Errorf("data dir of %q = %q, want %q", c.env, got, c.want)
		}
	}
}

// AT9: the four session-state frames go to the ring and the asker still gets its own answer.
func TestAgyRingFramesRecordTheSessionAndTheTurn(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, nil, nil)
	a := attach(t, e.dir, 0)
	st := a.state(t)
	if st.Attach != 1 || st.AsOf != 0 || len(st.Prompts) != 0 || string(st.Ready) != "null" || st.SessionID != "" || st.DataDir != "/home/someone/.gemini/antigravity-cli" {
		t.Fatalf("a fresh broker's state: %+v", st)
	}
	a.send(fmt.Sprintf(agyInit, 1))
	a.expectAnswer(t, "1")
	a.send(agyNew(2, e.root))
	_, ready := a.expectMethod(t, acpSessionReady)
	var rp map[string]json.RawMessage
	_ = json.Unmarshal(ready.Params, &rp)
	if string(rp["sessionId"]) != `"`+testAgySession+`"` || string(rp["method"]) != `"session/new"` || string(rp["attach"]) != "1" || string(rp["id"]) != "2" ||
		!strings.Contains(string(rp["modes"]), "accept-edits") || !strings.Contains(string(rp["models"]), "m1") || !strings.Contains(string(rp["configOptions"]), "mode") {
		t.Fatalf("session ready: %s", ready.Params)
	}
	a.expectAnswer(t, "2")
	a.send(agyPrompt(3, "pong"))
	seq, started := a.expectMethod(t, acpPromptStarted)
	if seq != 2 || !strings.Contains(string(started.Params), `"prompt":[{"type":"text","text":"pong"}]`) || !strings.Contains(string(started.Params), `"attach":1`) || !strings.Contains(string(started.Params), `"id":3`) {
		t.Fatalf("prompt started (%d): %s", seq, started.Params)
	}
	if seq, m := a.msg(t); seq != 3 || m.Method != "session/update" {
		t.Fatalf("frame %d %s", seq, m.Method)
	}
	seq, ended := a.expectMethod(t, acpPromptEnded)
	if seq != 4 || !strings.Contains(string(ended.Params), `"stopReason":"end_turn"`) || !strings.Contains(string(ended.Params), `"id":3`) {
		t.Fatalf("prompt ended (%d): %s", seq, ended.Params)
	}
	if m := a.expectAnswer(t, "3"); !strings.Contains(string(m.Result), "end_turn") || m.JSONRPC != "2.0" {
		t.Fatalf("the asker's answer: %+v", m)
	}
	// A load of the session it holds: the load-started frame, agy's replay, session ready.
	a.send(agyLoad(4, testAgySession, e.root))
	if seq, _ := a.expectMethod(t, acpLoadStarted); seq != 5 {
		t.Fatalf("load started is frame %d", seq)
	}
	a.expectMethod(t, "session/update")
	_, ready = a.expectMethod(t, acpSessionReady)
	if !strings.Contains(string(ready.Params), `"method":"session/load"`) || !strings.Contains(string(ready.Params), testAgySession) {
		t.Fatalf("session ready after a load: %s", ready.Params)
	}
	a.expectAnswer(t, "4")
	// Every line agy received is JSON-RPC 2.0.
	for _, l := range e.stubLines() {
		if !strings.HasPrefix(l, `{"jsonrpc":"2.0",`) {
			t.Errorf("agy received a line without the jsonrpc field: %s", l)
		}
	}
}

// AT9: a view that attaches after the asker left sees the turn end, and never the asker's answer.
func TestAgyALaterViewSeesTheTurnEndOfAnotherViewsPrompt(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, nil, nil)
	a := agyOpen(t, e)
	a.send(agyPrompt(3, "hang"))
	if seq, _ := a.expectMethod(t, acpPromptStarted); seq != 2 {
		t.Fatalf("prompt started is frame %d", seq)
	}
	a.conn.Close()

	b := attach(t, e.dir, 2)
	st := b.state(t)
	if st.Attach != 2 || len(st.Prompts) != 1 || !strings.Contains(string(st.Prompts[0]), `"attach":1`) || !strings.Contains(string(st.Prompts[0]), `"seq":2`) || st.SessionID != testAgySession {
		t.Fatalf("a running turn is not in the state: %+v", st)
	}
	b.send(agyCancel)
	_, ended := b.expectMethod(t, acpPromptEnded)
	if !strings.Contains(string(ended.Params), `"stopReason":"cancelled"`) || !strings.Contains(string(ended.Params), `"attach":1`) {
		t.Fatalf("prompt ended: %s", ended.Params)
	}
	b.quiet(t, 200*time.Millisecond) // the answer went to the view that asked, which is gone
	c := attach(t, e.dir, 3)
	if st := c.state(t); len(st.Prompts) != 0 {
		t.Fatalf("the ended prompt is still open: %+v", st)
	}
}

// AT10: initialize goes to agy once; two views can use the same request id.
func TestAgyInitializeIsCachedAndRequestIdsAreRewritten(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, nil, nil)
	a := agyOpen(t, e)
	a.send(agyPrompt(7, "hang"))
	a.expectMethod(t, acpPromptStarted)
	b := attach(t, e.dir, 2) // replaces a
	b.state(t)
	b.send(fmt.Sprintf(agyInit, 1))
	if m := b.expectAnswer(t, "1"); !strings.Contains(string(m.Result), "Antigravity ACP Server") {
		t.Fatalf("cached initialize: %s", m.Result)
	}
	b.send(agyCancel)
	b.expectMethod(t, acpPromptEnded)
	b.send(agyPrompt(7, "pong")) // the same id as a's prompt
	b.expectMethod(t, acpPromptStarted)
	b.expectMethod(t, "session/update")
	b.expectMethod(t, acpPromptEnded)
	b.expectAnswer(t, "7")
	n, ids := 0, map[string]bool{}
	for _, l := range e.stubLines() {
		var m acpMsg
		_ = json.Unmarshal([]byte(l), &m)
		if m.Method == "initialize" {
			n++
		}
		if m.Method != "" && len(m.ID) > 0 {
			if ids[string(m.ID)] {
				t.Errorf("agy saw request id %s twice", m.ID)
			}
			ids[string(m.ID)] = true
		}
	}
	if n != 1 {
		t.Fatalf("agy saw %d initialize requests, want 1", n)
	}
}

// AT10, A9: agy's request during a prompt waits for a later view, and is dropped once answered or
// once the turn ends.
func TestAgyARequestDuringAPromptIsReplayedUntilAnsweredOrTheTurnEnds(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, nil, nil)
	a := agyOpen(t, e)
	a.send(agyPrompt(3, "ask"))
	a.expectMethod(t, acpPromptStarted)
	if seq, _ := a.expectMethod(t, "session/request_permission"); seq != 3 {
		t.Fatalf("the request is frame %d", seq)
	}
	a.conn.Close()

	b := attach(t, e.dir, 3) // saw the request already: the broker replays it
	b.state(t)
	if seq, m := b.expectMethod(t, "session/request_permission"); seq != 0 || string(m.ID) != `"1"` {
		t.Fatalf("replay: %d %s", seq, m.ID)
	}
	b.send(`{"jsonrpc":"2.0","id":"1","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}`)
	if seq, m := b.expectMethod(t, acpRequestAnswered); seq != 4 || string(m.Params) != `{"attach":2,"id":"1"}` {
		t.Fatalf("the answered frame: %d %s", seq, m.Params)
	}
	b.expectMethod(t, "session/update")
	b.expectMethod(t, acpPromptEnded)
	if !e.sawMethod("session/prompt") || !slices.Contains(e.stubLines(), `{"jsonrpc":"2.0","id":"1","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}`) {
		t.Fatalf("the answer did not reach agy: %q", e.stubLines())
	}
	c := attach(t, e.dir, 3) // answered: not replayed, and the ring says so
	if st := c.state(t); len(st.Pending) != 0 {
		t.Fatalf("an answered request is still pending: %s", st.Pending)
	}
	c.expectMethod(t, acpRequestAnswered)
	c.expectMethod(t, "session/update")
	c.expectMethod(t, acpPromptEnded)
	c.quiet(t, 150*time.Millisecond)

	// A request the turn's end settles: cancelled with it, then never replayed, and a late answer
	// does not reach agy.
	c.send(agyPrompt(4, "question"))
	c.expectMethod(t, acpPromptStarted)
	_, q := c.expectMethod(t, "elicitation/create")
	c.send(agyCancel)
	c.expectMethod(t, acpPromptEnded)
	d := attach(t, e.dir, 9)
	d.state(t)
	d.quiet(t, 150*time.Millisecond)
	before := len(e.stubLines())
	d.send(fmt.Sprintf(`{"jsonrpc":"2.0","id":%s,"result":{"action":"accept","content":{}}}`, q.ID))
	d.send(agyPrompt(5, "pong")) // the stub is sequential: once this is answered the rest is logged
	d.expectMethod(t, acpPromptStarted)
	d.expectMethod(t, "session/update")
	d.expectMethod(t, acpPromptEnded)
	lines := e.stubLines()[before:]
	if len(lines) != 1 || !strings.Contains(lines[0], `"session/prompt"`) {
		t.Fatalf("a settled request's answer reached agy: %q", lines)
	}
}

// AT10, proposal item 5: a request raised while no prompt is open is shown to the attached view
// only, and declined (cancelled) when no view is attached or when that view leaves unanswered.
func TestAgyARequestOutsideAPromptIsShownOnceAndDeclined(t *testing.T) {
	const declined = `{"jsonrpc":"2.0","id":"bg1","result":{"outcome":{"outcome":"cancelled"}}}`
	t.Run("shown to the attached view, declined when it leaves", func(t *testing.T) {
		e := startAgyBroker(t, testAgyPending, nil, nil)
		a := agyOpen(t, e)
		a.send(agyPrompt(3, "background"))
		a.expectMethod(t, acpPromptStarted)
		a.expectMethod(t, acpPromptEnded)
		a.expectAnswer(t, "3")
		if seq, m := a.expectMethod(t, "session/request_permission"); seq != 0 || string(m.ID) != `"bg1"` {
			t.Fatalf("the request came as frame %d %s, want a direct line", seq, m.ID)
		}
		if slices.Contains(e.stubLines(), declined) {
			t.Fatal("declined while the view was attached")
		}
		a.conn.Close()
		eventually(t, "the request is declined", func() bool { return slices.Contains(e.stubLines(), declined) })
		b := attach(t, e.dir, 0) // never replayed, and not in the ring
		b.state(t)
		for i := 0; i < 3; i++ {
			b.msg(t)
		}
		b.quiet(t, 150*time.Millisecond)
	})
	t.Run("no view attached", func(t *testing.T) {
		e := startAgyBroker(t, testAgyPending, nil, nil)
		a := agyOpen(t, e)
		a.send(agyPrompt(3, "background"))
		a.expectMethod(t, acpPromptStarted)
		a.expectMethod(t, acpPromptEnded)
		a.expectAnswer(t, "3")
		a.conn.Close()
		eventually(t, "the request is declined", func() bool { return slices.Contains(e.stubLines(), declined) })
	})
	t.Run("an answer from the view goes to agy instead", func(t *testing.T) {
		e := startAgyBroker(t, testAgyPending, nil, nil)
		a := agyOpen(t, e)
		a.send(agyPrompt(3, "background"))
		for i := 0; i < 3; i++ {
			a.msg(t)
		}
		a.expectMethod(t, "session/request_permission")
		answer := `{"jsonrpc":"2.0","id":"bg1","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}`
		a.send(answer)
		eventually(t, "the answer reaches agy", func() bool { return slices.Contains(e.stubLines(), answer) })
		a.conn.Close()
		time.Sleep(150 * time.Millisecond)
		if slices.Contains(e.stubLines(), declined) {
			t.Fatal("an answered request was declined as well")
		}
	})
}

// AT22: session/load is refused while a prompt is open, and agy never sees it.
func TestAgyLoadIsRefusedWhileAPromptIsOpen(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, nil, nil)
	a := agyOpen(t, e)
	a.send(agyPrompt(3, "hang"))
	a.expectMethod(t, acpPromptStarted)
	a.send(agyLoad(4, testAgySession, e.root))
	a.expectRefused(t, "4", acpErrBusy)
	a.send(`{"jsonrpc":"2.0","id":5,"method":"session/resume","params":{"sessionId":"` + testAgySession + `","cwd":"` + e.root + `"}}`)
	a.expectRefused(t, "5", acpErrNotForwarded)
	if e.sawMethod("session/load") || e.sawMethod("session/resume") {
		t.Fatal("a load or resume reached agy while a prompt was open")
	}
	a.send(agyCancel)
	a.expectMethod(t, acpPromptEnded)
	a.expectAnswer(t, "3")
	a.send(agyLoad(6, testAgySession, e.root))
	a.expectMethod(t, acpLoadStarted)
}

func TestAgyProxyRefusesASecondLoadInFlightAndASecondSession(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgyPending), "")
	fwd := func(line string) ([]byte, []directMsg) { return p.fromClient(1, []byte(line+"\n"), ring) }
	refused := func(name string, line string, code int) {
		t.Helper()
		f, r := fwd(line)
		if f != nil || len(r) != 1 || !strings.Contains(string(r[0].line), fmt.Sprintf(`"code":%d`, code)) {
			t.Fatalf("%s: forwarded %q replies %v, want error %d", name, f, r, code)
		}
	}
	refused("a load before the broker holds a session", agyLoad(1, testAgySession, dir), acpErrSession)
	if f, _ := fwd(agyNew(2, dir)); f == nil {
		t.Fatal("session/new was not forwarded")
	}
	refused("a second new while one is in flight", agyNew(3, dir), acpErrSession)
	refused("a load while new is in flight", agyLoad(3, testAgySession, dir), acpErrBusy)
	p.fromServer([]byte(`{"jsonrpc":"2.0","result":{"sessionId":"`+testAgySession+`"},"id":1}`), ring, 1)
	if p.boundSession() != testAgySession {
		t.Fatal("the session was not bound by agy's answer")
	}
	refused("a second new once a session is held", agyNew(4, dir), acpErrSession)
	refused("a load of another session", agyLoad(5, "aaaaaaaa-1a3c-4e5f-8a9b-0c1d2e3f4a5b", dir), acpErrSession)
	if f, _ := fwd(agyLoad(6, testAgySession, dir)); f == nil {
		t.Fatal("a load of the held session was not forwarded")
	}
	refused("a second load in flight", agyLoad(7, testAgySession, dir), acpErrBusy)
	if !strings.Contains(string(p.stateLine(1, ring)), `"loadInFlight":true`) {
		t.Fatalf("the state does not show the load: %s", p.stateLine(1, ring))
	}
	p.fromServer([]byte(`{"jsonrpc":"2.0","error":{"code":-32002,"message":"not found"},"id":2}`), ring, 1)
	if strings.Contains(string(p.stateLine(1, ring)), `"loadInFlight":true`) {
		t.Fatal("a failed load is still in flight")
	}

	// A restore names agy's session at launch: no new session, only a load of that one.
	r := newAcpProto(agySpec(dir, testAgySession), "")
	if f, rep := r.fromClient(1, []byte(agyNew(1, dir)), ring); f != nil || len(rep) != 1 {
		t.Fatal("a restored broker started a new session")
	}
	if f, _ := r.fromClient(1, []byte(agyLoad(2, testAgySession, dir)), ring); f == nil {
		t.Fatal("a restored broker refused to load its session")
	}

	// session/new answered with an id that is not agy's UUID form binds nothing.
	q := newAcpProto(agySpec(dir, testAgyPending), "")
	q.fromClient(1, []byte(agyNew(9, dir)), ring)
	d, _ := q.fromServer([]byte(`{"jsonrpc":"2.0","result":{"sessionId":"../../x"},"id":1}`), ring, 1)
	if len(d) != 1 || !strings.Contains(string(d[0].line), fmt.Sprint(acpErrSession)) || q.boundSession() != "" {
		t.Fatalf("a bad session id was taken: %v %q", d, q.boundSession())
	}
}

// The session's directory is the broker's own (the helper's directory check holds over the
// protocol too), and no MCP server or extra directory is passed.
func TestAgySessionRequestsAreBoundToTheBrokersDirectory(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	other := shortDir(t)
	if err := os.Symlink(dir, filepath.Join(other, "link")); err != nil {
		t.Fatal(err)
	}
	for name, c := range map[string]struct {
		line string
		ok   bool
	}{
		"its directory":              {agyNew(1, dir), true},
		"its directory by a symlink": {agyNew(1, filepath.Join(other, "link")), true},
		"another directory":          {agyNew(1, other), false},
		"a relative directory":       {agyNew(1, "proj"), false},
		"an unclean directory":       {agyNew(1, dir+"/../"+filepath.Base(dir)), false},
		"MCP servers":                {fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":%q,"mcpServers":[{"name":"x","command":"/bin/sh","args":[]}]}}`, dir), false},
		"extra directories":          {fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":%q,"mcpServers":[],"additionalDirectories":["/"]}}`, dir), false},
		"no params":                  {`{"jsonrpc":"2.0","id":1,"method":"session/new"}`, false},
		"a load elsewhere":           {agyLoad(1, testAgySession, other), false},
	} {
		p := newAcpProto(agySpec(dir, testAgySession), "")
		if strings.Contains(c.line, "session/new") {
			p = newAcpProto(agySpec(dir, testAgyPending), "")
		}
		f, r := p.fromClient(1, []byte(c.line+"\n"), ring)
		if (f != nil) != c.ok {
			t.Errorf("%s: forwarded %v, want %v (%v)", name, f != nil, c.ok, r)
		}
	}
}

// AT33: methods outside the adapter's list never reach agy.
func TestAgyProxyForwardsOnlyTheAdaptersMethods(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, nil, nil)
	a := agyOpen(t, e)
	refused := []string{"authenticate", "logout", "session/fork", "session/close", "session/resume", "session/list", "session/set_model",
		"fs/read_text_file", "fs/write_text_file", "terminal/create", "terminal/output", "_cockpit/session_state", "session/cancel"}
	for i, m := range refused {
		id := 100 + i
		a.send(fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":%q,"params":{"sessionId":%q}}`, id, m, testAgySession))
		a.expectRefused(t, fmt.Sprint(id), acpErrNotForwarded)
	}
	for _, m := range []string{"fs/write_text_file", "authenticate", "$/cancel_request", "initialized"} {
		a.send(fmt.Sprintf(`{"jsonrpc":"2.0","method":%q,"params":{}}`, m))
	}
	a.send(agyPrompt(3, "pong")) // the stub is sequential: once this is answered the rest is logged
	a.expectMethod(t, acpPromptStarted)
	a.expectMethod(t, "session/update")
	a.expectMethod(t, acpPromptEnded)
	a.expectAnswer(t, "3")
	var methods []string
	for _, l := range e.stubLines() {
		var m acpMsg
		_ = json.Unmarshal([]byte(l), &m)
		methods = append(methods, m.Method)
	}
	if !reflect.DeepEqual(methods, []string{"initialize", "session/new", "session/prompt"}) {
		t.Fatalf("agy received %q", methods)
	}
	// set_mode and cancel do reach agy.
	a.send(`{"jsonrpc":"2.0","id":4,"method":"session/set_mode","params":{"sessionId":"` + testAgySession + `","modeId":"plan"}}`)
	a.expectMethod(t, "session/update")
	a.expectMethod(t, "session/update")
	a.expectAnswer(t, "4")
	// set_config_option reaches agy only for the model and the thinking level (wave A1, rank 29).
	a.send(`{"jsonrpc":"2.0","id":5,"method":"session/set_config_option","params":{"sessionId":"` + testAgySession + `","configId":"mode","value":"auto"}}`)
	a.expectRefused(t, "5", acpErrParams)
	a.send(`{"jsonrpc":"2.0","id":6,"method":"session/set_config_option","params":{"sessionId":"` + testAgySession + `","configId":"thought_level","value":"high"}}`)
	a.expectMethod(t, "session/update")
	a.expectAnswer(t, "6")
	for _, l := range e.stubLines() {
		if strings.Contains(l, `"configId":"mode"`) {
			t.Fatalf("agy received a mode through the config option: %s", l)
		}
	}
}

func TestAgyInitializeOfferingFileSystemTerminalOrTerminalSignInIsRefused(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, nil, nil)
	a := attach(t, e.dir, 0)
	a.state(t)
	for i, caps := range []string{
		`{"fs":{"readTextFile":true}}`,
		`{"fs":{"readTextFile":false,"writeTextFile":true}}`,
		`{"terminal":true}`,
		`{"_meta":{"terminal-auth":true}}`,
		`{"fs":"yes"}`,
	} {
		a.send(fmt.Sprintf(`{"jsonrpc":"2.0","id":%d,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":%s}}`, i+10, caps))
		a.expectRefused(t, fmt.Sprint(i+10), acpErrCapability)
	}
	a.send(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false,"elicitation":{"form":{}}}}}`)
	a.expectAnswer(t, "1")
	if n := len(e.stubLines()); n != 1 {
		t.Fatalf("agy saw %d lines, want the one acceptable initialize", n)
	}
}

// AT22: the ring evicted "prompt started" and "session ready": the state line on attach and after a
// live gap still says a turn runs, with the session's modes and options.
func TestAgyStateLineRestoresARunningTurnAfterAGap(t *testing.T) {
	// The hook is set before any broker goroutine exists and cleared after the broker stopped
	// (cleanups run last-registered first); flood arms it.
	var flood atomic.Bool
	var once sync.Once
	var target *broker
	attachExitHook = func(br *broker, cursor uint64) {
		if !flood.Load() || br != target || cursor < 43 { // past the flood: the set_mode update below
			return
		}
		once.Do(func() {
			for i := 0; i < 60; i++ {
				_, _ = br.ring.append([]byte(fmt.Sprintf(`{"jsonrpc":"2.0","method":"session/update","params":{"n":%d,"pad":"%s"}}`, i, strings.Repeat("y", 100))))
			}
		})
	}
	t.Cleanup(func() { attachExitHook = nil })
	e := startAgyBroker(t, testAgyPending, nil, func(c *brokerConfig) { c.RingMax = 3000 })
	target = e.b
	a := agyOpen(t, e)
	a.send(agyPrompt(3, "hangflood 40"))
	eventually(t, "the flood is in the ring", func() bool { return e.b.ring.nextSeq() >= 43 })
	a.conn.Close()

	check := func(b attached) {
		t.Helper()
		st := b.state(t)
		if len(st.Prompts) != 1 || !strings.Contains(string(st.Prompts[0]), `"seq":2`) || st.AsOf < 42 ||
			!strings.Contains(string(st.Ready), `"accept-edits"`) || !strings.Contains(string(st.Ready), `"configOptions"`) || st.SessionID != testAgySession {
			t.Fatalf("state after a gap: %+v ready %s", st, st.Ready)
		}
	}
	b := attach(t, e.dir, 0)
	if !b.rep.Gap {
		t.Fatalf("no gap: %+v", b.rep)
	}
	if l := b.next(t); !strings.HasPrefix(l, "gap ") {
		t.Fatalf("got %q, want the gap line", l)
	}
	check(b)
	b.conn.Close()

	// A live view that falls behind eviction gets the state again right after its gap line.
	flood.Store(true)
	c := attach(t, e.dir, 0)
	c.next(t) // the attach's own gap line
	c.state(t)
	c.send(`{"jsonrpc":"2.0","id":9,"method":"session/set_mode","params":{"sessionId":"` + testAgySession + `","modeId":"plan"}}`)
	for {
		l := c.next(t)
		if strings.HasPrefix(l, "gap ") {
			break
		}
	}
	check(c)
}

// AT23: an unattached broker with an open prompt is not reaped while agy is silent, up to the
// separate bound; with no open prompt the idle period applies.
func TestAgyAnOpenPromptCountsAsActivityUpToItsBound(t *testing.T) {
	quick := startAgyBroker(t, testAgyPending, nil, func(c *brokerConfig) { c.Idle = 200 * time.Millisecond; c.OpenPromptMaxIdle = 1500 * time.Millisecond })
	a := agyOpen(t, quick)
	a.conn.Close()
	select {
	case <-quick.b.finished:
	case <-time.After(3 * time.Second):
		t.Fatal("an idle broker with no open prompt was not reaped at its idle period")
	}

	held := startAgyBroker(t, testAgyPending, nil, func(c *brokerConfig) { c.Idle = 200 * time.Millisecond; c.OpenPromptMaxIdle = 1500 * time.Millisecond })
	b := agyOpen(t, held)
	b.send(agyPrompt(3, "hang"))
	b.expectMethod(t, acpPromptStarted)
	b.conn.Close()
	start := time.Now()
	select {
	case <-held.b.stopped:
		t.Fatalf("reaped after %v with a prompt open", time.Since(start))
	case <-time.After(900 * time.Millisecond):
	}
	select {
	case <-held.b.finished:
	case <-time.After(4 * time.Second):
		t.Fatal("a broker holding an open prompt was never reaped at the bound")
	}
	lines := held.stubLines()
	ci, ti := slices.Index(lines, agyCancel), slices.Index(lines, "SIGTERM")
	if ci < 0 || ti < 0 || ci > ti {
		t.Fatalf("want session/cancel before SIGTERM: %q", lines)
	}
}

// AT25: agy keeps the default stop wait; a stop with a prompt open cancels it and waits for its
// answer before SIGTERM; a stop with none cancels nothing.
func TestAgyStopCancelsAnOpenPromptFirstWithTheDefaultStopWait(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, nil, func(c *brokerConfig) { c.StopWait = 0 })
	if e.b.cfg.StopWait != stopGrace || stopGrace != 2*time.Second {
		t.Fatalf("agy's stop wait is %v, want the default %v", e.b.cfg.StopWait, stopGrace)
	}
	a := agyOpen(t, e)
	a.send(agyPrompt(3, "hang"))
	a.expectMethod(t, acpPromptStarted)
	e.b.stop()
	lines := e.stubLines()
	ci, ti := slices.Index(lines, agyCancel), slices.Index(lines, "SIGTERM")
	if ci < 0 || ti < 0 || ci > ti {
		t.Fatalf("want session/cancel before SIGTERM: %q", lines)
	}
	if e.b.acp.promptOpen() {
		t.Fatal("the prompt's answer was not waited for")
	}
	if _, err := os.Stat(filepath.Join(filepath.Dir(e.dir), "broker01"+stopRecordSuffix)); err == nil {
		t.Fatal("a stop that ended in time left a stop record")
	}

	idle := startAgyBroker(t, testAgyPending, nil, nil)
	agyOpen(t, idle).conn.Close()
	idle.b.stop()
	if slices.Contains(idle.stubLines(), agyCancel) {
		t.Fatal("a stop with no open prompt sent session/cancel")
	}
}

// Once a stop has begun, no client line reaches agy, also from a view that attaches during the
// wait for the cancelled prompt's answer (a new prompt there would start a turn the stop then kills).
func TestAgyNoClientLineReachesAgyOnceAStopHasBegun(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, []string{"AC_STUB_IGNORE_CANCEL=1"}, func(c *brokerConfig) { c.StopWait = 1500 * time.Millisecond })
	a := agyOpen(t, e)
	a.send(agyPrompt(3, "hang"))
	a.expectMethod(t, acpPromptStarted)
	stopped := make(chan struct{})
	go func() { e.b.stop(); close(stopped) }()
	deadline := time.Now().Add(3 * time.Second)
	for !slices.Contains(e.stubLines(), agyCancel) {
		if time.Now().After(deadline) {
			t.Fatal("the stop sent no session/cancel")
		}
		time.Sleep(10 * time.Millisecond)
	}
	b := attach(t, e.dir, 0)
	b.state(t)
	b.send(`{"jsonrpc":"2.0","id":7,"method":"session/set_mode","params":{"sessionId":"` + testAgySession + `","modeId":"plan"}}`)
	time.Sleep(300 * time.Millisecond)
	<-stopped
	for _, l := range e.stubLines() {
		if strings.Contains(l, "session/set_mode") {
			t.Fatalf("a line sent after the stop began reached agy: %s", l)
		}
	}
}

// AT25: a stop that had to SIGKILL agy is recorded; agent-list reports it, agent-collect removes an
// old one.
func TestAgyAStopThatReachesSIGKILLIsRecorded(t *testing.T) {
	e := startAgyBroker(t, testAgySession, []string{"AC_STUB_IGNORE_TERM=1", "AC_STUB_IGNORE_CANCEL=1"}, func(c *brokerConfig) { c.StopWait = 300 * time.Millisecond })
	a := attach(t, e.dir, 0)
	a.state(t)
	a.send(fmt.Sprintf(agyInit, 1))
	a.expectAnswer(t, "1")
	a.send(agyPrompt(3, "hang"))
	a.expectMethod(t, acpPromptStarted)
	e.b.stop()
	root := filepath.Dir(e.dir)
	recs := listStopRecords(root, testProfile)
	if len(recs) != 1 || recs[0].ID != "broker01" || recs[0].Harness != "agy" || recs[0].SessionID != testAgySession || !recs[0].Killed || recs[0].ProjectID != "p1" {
		t.Fatalf("stop records: %+v", recs)
	}
	if st, err := os.Stat(filepath.Join(root, "broker01"+stopRecordSuffix)); err != nil || st.Mode().Perm() != 0o600 {
		t.Fatalf("the record file: %v %v", err, st)
	}
	if got := listStopRecords(root, otherProfile); len(got) != 0 {
		t.Fatalf("another profile sees the record: %+v", got)
	}
	// Not a record: a symlink, a name that is not a broker id, a record that names another id.
	_ = os.Symlink(filepath.Join(root, "broker01"+stopRecordSuffix), filepath.Join(root, "linked01"+stopRecordSuffix))
	_ = os.WriteFile(filepath.Join(root, "bad id"+stopRecordSuffix), []byte(`{"id":"bad id","profileHash":"`+testProfile+`"}`), 0o600)
	_ = os.WriteFile(filepath.Join(root, "other001"+stopRecordSuffix), []byte(`{"id":"broker01","profileHash":"`+testProfile+`"}`), 0o600)
	if got := listStopRecords(root, testProfile); len(got) != 1 {
		t.Fatalf("records: %+v", got)
	}
	pruneStopRecords(root, testProfile, time.Now().Add(-time.Hour))
	if got := listStopRecords(root, testProfile); len(got) != 1 {
		t.Fatal("a fresh record was pruned")
	}
	pruneStopRecords(root, testProfile, time.Now().Add(time.Hour))
	if got := listStopRecords(root, testProfile); len(got) != 0 {
		t.Fatalf("an old record was kept: %+v", got)
	}
}

// The session id the metadata records (what the single-writer lookup reads) is the one agy holds.
func TestAgyOnlyTheHeldSessionIsRecorded(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, nil, nil)
	if rep := e.b.setSession(testAgySession); rep.OK {
		t.Fatal("a session id was recorded before agy named one")
	}
	a := agyOpen(t, e)
	defer a.conn.Close()
	for _, id := range []string{"aaaaaaaa-1a3c-4e5f-8a9b-0c1d2e3f4a5b", "pending-" + testAgySession, "abcdefgh-1234"} {
		if rep := e.b.setSession(id); rep.OK {
			t.Errorf("%s was recorded", id)
		}
	}
	if rep := e.b.setSession(testAgySession); !rep.OK {
		t.Fatalf("the held session was refused: %+v", rep)
	}
	raw, _ := os.ReadFile(filepath.Join(e.dir, brokerMetaName))
	var m brokerMeta
	if json.Unmarshal(raw, &m) != nil || m.SessionID != testAgySession || m.DataDir != "/home/someone/.gemini/antigravity-cli" {
		t.Fatalf("metadata: %s", raw)
	}
}

func TestAgyFramesOnlyTheProxyMayWriteAreNotPassedOn(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	d, back := p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_cockpit/prompt_ended","params":{"stopReason":"end_turn"}}`), ring, 1)
	if len(d) != 0 || len(back) != 0 || ring.nextSeq() != 1 {
		t.Fatal("a forged notification reached the ring")
	}
	d, back = p.fromServer([]byte(`{"jsonrpc":"2.0","method":"_cockpit/session_state","params":{},"id":"f1"}`), ring, 1)
	if len(d) != 0 || len(back) != 1 || !strings.Contains(string(back[0]), `"id":"f1"`) || !strings.Contains(string(back[0]), "-32601") || ring.nextSeq() != 1 {
		t.Fatalf("a forged request: %v %q", d, back)
	}
}

func TestAgyAnOversizedAnswerEndsItsPrompt(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	p.fromClient(4, []byte(agyPrompt(9, "x")), ring) // broker id 1
	if d, back := p.failOversize([]byte(`{"jsonrpc":"2.0","result":{"stopReason":"end_turn","x":"yyyy`), []byte(`yyyy"}}`+"\n"), ring); len(d) != 0 || len(back) != 0 || !p.promptOpen() {
		t.Fatal("an answer whose id was cut off was matched")
	}
	d, _ := p.failOversize([]byte(`{"jsonrpc":"2.0","id":1,"result":{"x":"yyyy`), nil, ring)
	if len(d) != 1 || d[0].attach != 4 || !strings.Contains(string(d[0].line), `"id":9`) || !strings.Contains(string(d[0].line), "too large") || p.promptOpen() {
		t.Fatalf("the asker was not told, or the prompt stayed open: %v", d)
	}
	frames, _, _, _, _ := ring.since(1)
	if len(frames) != 1 || !strings.Contains(string(frames[0].Line), acpPromptEnded) || !strings.Contains(string(frames[0].Line), `"error"`) {
		t.Fatalf("no prompt-ended frame: %v", frames)
	}
}

func TestAgyExitCarriesStderrsFirstLineWithoutPaths(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, []string{"AC_STUB_DIE=1"}, nil)
	a := attach(t, e.dir, 0)
	a.state(t)
	a.expect(t, `1 {"type":"broker_exit","stderr":"Error: cannot open [path] denied"}`)
	a.expect(t, "exit 1")
}

// The helper starts agy through agent-start as it would on a host: `agy` found on the PATH, the
// typed argv, the approved directory, the environment without loader or outer-session variables;
// agent-list reports the level and the data directory, agent-session the held session.
func TestAgyStartRunsTheTypedArgvInTheApprovedDirectory(t *testing.T) {
	for _, bypass := range []bool{false, true} {
		t.Run(fmt.Sprint("allowBypass=", bypass), func(t *testing.T) {
			e := newCmdEnv(t)
			bin := shortDir(t)
			exe, _ := os.Executable()
			argsFile, envFile, log := filepath.Join(bin, "agy.args"), filepath.Join(bin, "agy.env"), filepath.Join(bin, "agy.log")
			script := "#!/bin/sh\nenv > '" + envFile + "'\nAC_TEST_STUB=agy AC_STUB_LOG='" + log + "' AC_STUB_ARGS='" + argsFile + "' exec '" + exe + "' \"$@\"\n"
			if err := os.WriteFile(filepath.Join(bin, "agy"), []byte(script), 0o755); err != nil {
				t.Fatal(err)
			}
			spec := agySpec(e.proj, testAgyPending)
			spec.AllowBypass = bypass
			raw, _ := json.Marshal(spec)
			e.reap(t, "agystart1")
			shell, _ := markerShell(t)
			envMap := map[string]string{"SHELL": shell, "HOME": e.base, "PATH": bin + ":/usr/bin:/bin", "AC_TEST_BROKER_BASE": e.base, "ANTIGRAVITY_CSRF_TOKEN": "outer", "ANTIGRAVITY_LS_ADDRESS": "127.0.0.1:1", "LD_PRELOAD": "/x.so", "GEMINI_API_KEY": "users-own"}
			run := func(stdin string, args ...string) helperRun {
				cmd := childCmd(t, "helper-0.1.0-test", args, envMap, "")
				var out, errb bytes.Buffer
				cmd.Stdin, cmd.Stdout, cmd.Stderr = strings.NewReader(stdin), &out, &errb
				err := cmd.Run()
				return helperRun{out: out.String(), err: errb.String(), code: exitCode(t, err)}
			}
			if r := run(string(raw), "agent-start", "--id", "agystart1"); r.code != 0 {
				t.Fatalf("agent-start: %d %q", r.code, r.err)
			}
			eventually(t, "agy started", func() bool { _, err := os.Stat(argsFile); return err == nil })
			got, _ := os.ReadFile(argsFile)
			want := "acp\n"
			if bypass {
				want = "acp\n--dangerously-skip-permissions\n"
			}
			resolved, _ := filepath.EvalSymlinks(e.proj)
			if string(got) != want+"--cwd "+resolved+"\n" {
				t.Fatalf("argv and directory\n%s\nwant %q in %s", got, want, resolved)
			}
			envRaw, _ := os.ReadFile(envFile)
			if strings.Contains(string(envRaw), "ANTIGRAVITY_") || strings.Contains(string(envRaw), "LD_PRELOAD") || !strings.Contains(string(envRaw), "GEMINI_API_KEY=users-own") {
				t.Fatalf("agy's environment:\n%s", envRaw)
			}

			dir := e.dir(testProfile, "agystart1")
			a := attach(t, dir, 0)
			a.state(t)
			a.send(fmt.Sprintf(agyInit, 1))
			a.expectAnswer(t, "1")
			a.send(agyNew(2, resolved))
			a.expectMethod(t, acpSessionReady)
			a.expectAnswer(t, "2")
			if r := run("", "agent-session", "--profile", testProfile, "--id", "agystart1", "--session", testAgySession); r.code != 0 {
				t.Fatalf("agent-session: %d %q", r.code, r.err)
			}
			r := run("", "agent-list", "--profile", testProfile)
			var res struct {
				Brokers     []listedBroker `json:"brokers"`
				StopRecords []stopRecord   `json:"stopRecords"`
			}
			if r.code != 0 || json.Unmarshal([]byte(r.out), &res) != nil || !strings.Contains(r.out, `"stopRecords":[]`) {
				t.Fatalf("agent-list: %d %q", r.code, r.out)
			}
			wantDir := filepath.Join(e.base, ".gemini", "antigravity-cli")
			if len(res.Brokers) != 1 || res.Brokers[0].Harness != "agy" || res.Brokers[0].AllowBypass != bypass || res.Brokers[0].DataDir != wantDir || res.Brokers[0].SessionID != testAgySession || !res.Brokers[0].Live {
				t.Fatalf("listing: %+v", res.Brokers)
			}
			a.conn.Close()
			if r := run("", "agent-stop", "--profile", testProfile, "--id", "agystart1"); r.code != 0 {
				t.Fatalf("agent-stop: %d %q", r.code, r.err)
			}
		})
	}
}

// agy has no history reader in the helper (its history is its own session/load), no archived
// list and no rename: each refuses it by name. Its session list is agent_agy_oneshot_test.go's.
func TestAgyHasNoHelperReaders(t *testing.T) {
	var out, errb bytes.Buffer
	if code := runAgentThreads([]string{"agy", "/tmp", "archived"}, &out, &errb); code != 2 {
		t.Fatalf("agent-threads agy archived = %d", code)
	}
	if code := runAgentHistory([]string{"agy", "/tmp", testAgySession}, &out, &errb); code != 2 {
		t.Fatalf("agent-history agy = %d", code)
	}
}
