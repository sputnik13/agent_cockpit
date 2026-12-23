package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

// runCodexStub is a stand-in for `codex app-server`, run as the test binary itself. It
// logs every line it reads to AC_STUB_LOG and answers a few methods, one line at a time.
func runCodexStub() {
	logf, _ := os.OpenFile(os.Getenv("AC_STUB_LOG"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	out := bufio.NewWriter(os.Stdout)
	emit := func(format string, a ...any) {
		fmt.Fprintf(out, format+"\n", a...)
		out.Flush()
	}
	var parked []json.RawMessage
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		l := sc.Text()
		fmt.Fprintln(logf, l)
		var m struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params json.RawMessage `json:"params"`
		}
		_ = json.Unmarshal([]byte(l), &m)
		params := string(m.Params)
		if params == "" {
			params = "null"
		}
		switch {
		case m.Method == "initialize":
			emit(`{"id":%s,"result":{"userAgent":"stub"}}`, m.ID)
		case m.Method == "ping":
			emit(`{"id":%s,"result":{"pong":%s}}`, m.ID, params)
		case m.Method == "ask": // an approval first, then the answer to the request
			emit(`{"id":7001,"method":"item/approval","params":{"x":1}}`)
			emit(`{"id":%s,"result":"asked"}`, m.ID)
		case m.Method == "note": // a notification first, then the answer
			emit(`{"method":"note","params":{"n":1}}`)
			emit(`{"id":%s,"result":"noted"}`, m.ID)
		case m.Method == "noteafter": // the answer first, then a notification
			emit(`{"id":%s,"result":"noted"}`, m.ID)
			emit(`{"method":"note","params":{"n":2}}`)
		case m.Method == "park": // answered only when a client sends `release`
			parked = append(parked, m.ID)
		case m.Method == "release":
			for _, id := range parked {
				emit(`{"id":%s,"result":"parked-done"}`, id)
			}
			parked = nil
		case m.Method == "" && string(m.ID) == "7001":
			emit(`{"method":"answered","params":{"id":7001}}`)
		case m.Method == "huge": // a response over the frame cap, id first
			fmt.Fprintf(out, `{"id":%s,"result":"`, m.ID)
			chunk := strings.Repeat("x", 1<<20)
			for i := 0; i < 17; i++ {
				out.WriteString(chunk)
			}
			emit(`"}`)
		case m.Method == "quit":
			os.Exit(0)
		}
	}
}

type codexEnvT struct {
	brokerEnv
	log string
}

func startCodexBroker(t *testing.T, mutate func(*brokerConfig)) codexEnvT {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	log := filepath.Join(shortDir(t), "stub.log")
	env := startTestBroker(t, func(c *brokerConfig) {
		c.Spec.Harness = "codex"
		c.Binary = exe
		c.Env = []string{"PATH=/usr/bin:/bin", "AC_TEST_STUB=codex", "AC_STUB_LOG=" + log}
		if mutate != nil {
			mutate(c)
		}
	})
	return codexEnvT{brokerEnv: env, log: log}
}

// stubLines are the lines the stub binary has received, parsed.
func (e codexEnvT) stubLines(t *testing.T) []map[string]json.RawMessage {
	t.Helper()
	raw, _ := os.ReadFile(e.log)
	var out []map[string]json.RawMessage
	for _, l := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		if l == "" {
			continue
		}
		var m map[string]json.RawMessage
		if err := json.Unmarshal([]byte(l), &m); err != nil {
			t.Fatalf("the binary received a line that is not a JSON object: %q", l)
		}
		out = append(out, m)
	}
	return out
}

func (e codexEnvT) count(t *testing.T, method string) int {
	n := 0
	for _, m := range e.stubLines(t) {
		if string(m["method"]) == `"`+method+`"` {
			n++
		}
	}
	return n
}

const initLine = `{"id":%d,"method":"initialize","params":{"clientInfo":{"name":"c%d"}}}`

func TestCodexArgvEqualsTheAdapterFixture(t *testing.T) {
	var fx struct {
		Cases []struct {
			Name  string   `json:"name"`
			Keys  []string `json:"keys"`
			Level string   `json:"level"`
			Argv  []string `json:"argv"`
		} `json:"cases"`
	}
	readFixture(t, "../../agent/fixtures/codex-broker-argv.json", &fx)
	if len(fx.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range fx.Cases {
		s := agentSpec{Harness: "codex", TrustKeys: c.Keys, TrustLevel: c.Level}
		if got := codexArgv(s); !reflect.DeepEqual(got, c.Argv) {
			t.Errorf("%s\n got %q\nwant %q", c.Name, got, c.Argv)
		}
	}
	if env := codexEnv([]string{"PATH=/x", "NODE_OPTIONS=--require /x", "CODEX_HOME=/h"}); !reflect.DeepEqual(env, []string{"PATH=/x", "CODEX_HOME=/h"}) {
		t.Errorf("codex environment: %v", env)
	}
}

func TestASecondClientGetsTheCachedInitializeAndTheBinarySeesOne(t *testing.T) {
	env := startCodexBroker(t, nil)
	a := attach(t, env.dir, 0)
	a.send(fmt.Sprintf(initLine, 1, 1))
	a.expect(t, `0 {"id":1,"result":{"userAgent":"stub"}}`)
	a.send(`{"method":"initialized"}`)

	b := attach(t, env.dir, 0) // replaces a
	b.send(fmt.Sprintf(initLine, 5, 2))
	b.expect(t, `0 {"id":5,"result":{"userAgent":"stub"}}`)
	b.send(`{"method":"initialized"}`)
	b.send(`{"id":6,"method":"ping","params":1}`) // the stub is sequential: once this is answered the rest is logged
	b.expect(t, `0 {"id":6,"result":{"pong":1}}`)
	if n := env.count(t, "initialize"); n != 1 {
		t.Errorf("the binary saw %d initialize requests, want 1", n)
	}
	if n := env.count(t, "initialized"); n != 1 {
		t.Errorf("the binary saw %d initialized notifications, want 1", n)
	}
}

func TestTwoClientsCanUseTheSameRequestIdAndAReplacedClientGetsNoAnswer(t *testing.T) {
	env := startCodexBroker(t, nil)
	a := attach(t, env.dir, 0)
	a.send(`{"id":1,"method":"park"}`)
	a.send(`{"id":2,"method":"ping","params":"a"}`)
	a.expect(t, `0 {"id":2,"result":{"pong":"a"}}`) // the park request is in the binary by now

	b := attach(t, env.dir, 0) // replaces a
	b.send(`{"method":"release"}`)
	b.send(`{"id":1,"method":"ping","params":"b"}`) // b's id 1 is not a's id 1
	b.expect(t, `0 {"id":1,"result":{"pong":"b"}}`) // and a's late answer was not handed to b first
	ids := map[string]bool{}
	for _, m := range env.stubLines(t) {
		if id, ok := m["id"]; ok {
			if ids[string(id)] {
				t.Errorf("the binary saw request id %s twice", id)
			}
			ids[string(id)] = true
		}
	}
}

func TestAnApprovalNotYetAnsweredIsReplayedOnceToALaterClient(t *testing.T) {
	env := startCodexBroker(t, nil)
	a := attach(t, env.dir, 0)
	a.send(`{"id":1,"method":"ask"}`)
	a.expect(t, `1 {"id":7001,"method":"item/approval","params":{"x":1}}`)
	a.expect(t, `0 {"id":1,"result":"asked"}`)
	a.conn.Close()

	// Seen up to frame 1 already: the approval is not in what the ring has to send, so the
	// broker replays it.
	b := attach(t, env.dir, 1)
	b.expect(t, `0 {"id":7001,"method":"item/approval","params":{"x":1}}`)
	b.send(`{"id":7001,"result":{"decision":"accept"}}`)
	b.expect(t, `2 {"method":"answered","params":{"id":7001}}`)

	// Answered: nothing is replayed to the next client.
	c := attach(t, env.dir, 2)
	c.send(`{"id":9,"method":"ping","params":0}`)
	c.expect(t, `0 {"id":9,"result":{"pong":0}}`)
}

func TestAnUnansweredApprovalIsNotDeliveredTwiceToAClientThatReadsFromTheStart(t *testing.T) {
	env := startCodexBroker(t, nil)
	a := attach(t, env.dir, 0)
	a.send(`{"id":1,"method":"ask"}`)
	a.expect(t, `1 {"id":7001,"method":"item/approval","params":{"x":1}}`)
	a.expect(t, `0 {"id":1,"result":"asked"}`)

	b := attach(t, env.dir, 0)
	b.expect(t, `1 {"id":7001,"method":"item/approval","params":{"x":1}}`) // from the ring, once
	b.send(`{"id":2,"method":"ping","params":0}`)
	b.expect(t, `0 {"id":2,"result":{"pong":0}}`) // a replay would have come before this
}

func TestAResponseKeepsItsPlaceAmongTheFramesAroundIt(t *testing.T) {
	env := startCodexBroker(t, nil)
	a := attach(t, env.dir, 0)
	a.send(`{"id":1,"method":"note"}`)
	a.expect(t, `1 {"method":"note","params":{"n":1}}`) // the notification came first
	a.expect(t, `0 {"id":1,"result":"noted"}`)
	a.send(`{"id":2,"method":"noteafter"}`)
	a.expect(t, `0 {"id":2,"result":"noted"}`) // the answer came first
	a.expect(t, `2 {"method":"note","params":{"n":2}}`)
}

func TestLinesThatAreNotRequestsNeverReachTheBinary(t *testing.T) {
	env := startCodexBroker(t, nil)
	a := attach(t, env.dir, 0)
	for _, l := range []string{`not json`, `[1,2]`, `{"id":3}`, `{"id":4,"result":1}`, `{"id":7001,"result":"no such request yet"}`, `{}`} {
		a.send(l)
	}
	a.send(`{"id":5,"method":"ping","params":0}`)
	a.expect(t, `0 {"id":5,"result":{"pong":0}}`)
	for _, m := range env.stubLines(t) {
		if _, ok := m["method"]; !ok {
			t.Errorf("a line without a method reached the binary: %v", m)
		}
	}
	if n := len(env.stubLines(t)); n != 1 {
		t.Errorf("the binary saw %d lines, want 1", n)
	}
}

func TestInitializeStateInTheProtocolLayer(t *testing.T) {
	ring, err := newFrameRing(filepath.Join(shortDir(t), "ring"), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	p := newCodexProto()
	fwd, _ := p.fromClient(1, []byte(`{"id":"x","method":"initialize"}`+"\n"), ring)
	if fwd == nil {
		t.Fatal("the first initialize was not forwarded")
	}
	var sent rpcLine
	if json.Unmarshal(fwd, &sent) != nil || string(sent.ID) != "1" {
		t.Fatalf("the id was not rewritten: %s", fwd)
	}
	if fwd2, _ := p.fromClient(2, []byte(`{"id":9,"method":"initialize"}`+"\n"), ring); fwd2 != nil {
		t.Fatal("a second initialize while one is in flight reached the binary")
	}
	// An error is delivered to both and not cached: the next initialize goes to the binary.
	d := p.fromServer([]byte(`{"id":1,"error":{"code":-1,"message":"no"}}`), ring)
	if len(d) != 2 || !strings.Contains(string(d[0].line), `"id":"x"`) || !strings.Contains(string(d[1].line), `"id":9`) {
		t.Fatalf("both waiters should get the error under their own ids: %v", d)
	}
	fwd3, _ := p.fromClient(3, []byte(`{"id":1,"method":"initialize"}`+"\n"), ring)
	if fwd3 == nil || !strings.Contains(string(fwd3), `"id":2`) {
		t.Fatalf("a failed initialize was cached: %s", fwd3)
	}
	// A result is cached and delivered to everyone waiting.
	p.fromClient(4, []byte(`{"id":7,"method":"initialize"}`+"\n"), ring)
	d = p.fromServer([]byte(`{"id":2,"result":{"v":1}}`), ring)
	if len(d) != 2 {
		t.Fatalf("want both waiters answered, got %v", d)
	}
	if fwd4, rep := p.fromClient(5, []byte(`{"id":8,"method":"initialize"}`+"\n"), ring); fwd4 != nil || len(rep) != 1 || string(rep[0].line) != `{"id":8,"result":{"v":1}}` {
		t.Fatalf("not answered from the cache: %q %v", fwd4, rep)
	}
	// initialized goes to the binary once.
	if f, _ := p.fromClient(1, []byte(`{"method":"initialized"}`+"\n"), ring); f == nil {
		t.Fatal("initialized was not forwarded")
	}
	if f, _ := p.fromClient(2, []byte(`{"method":"initialized"}`+"\n"), ring); f != nil {
		t.Fatal("a second initialized reached the binary")
	}
}

func TestBrokerBackpressureNeverLeavesAProtocolStepWithoutItsLine(t *testing.T) {
	// A full queue refuses the line before the protocol layer sees it, so `initialized`
	// is never recorded as sent for a line that was dropped.
	env := startCodexBroker(t, nil)
	env.b.queued.Store(maxQueuedBytes) // the budget for waiting lines is used up
	a := attach(t, env.dir, 0)
	a.send(`{"method":"initialized"}`)
	deadline := time.After(5 * time.Second)
	for {
		select {
		case _, ok := <-a.lines:
			if !ok {
				env.b.proto.mu.Lock()
				sent := env.b.proto.initializedSent
				env.b.proto.mu.Unlock()
				if sent {
					t.Fatal("initialized was marked sent although its line was dropped")
				}
				return
			}
		case <-deadline:
			t.Fatal("the client was not dropped")
		}
	}
}

func newProtoRing(t *testing.T) *frameRing {
	t.Helper()
	ring, err := newFrameRing(filepath.Join(shortDir(t), "ring"), 1<<20)
	if err != nil {
		t.Fatal(err)
	}
	return ring
}

func TestAServerResolvedApprovalIsNotReplayed(t *testing.T) {
	ring, p := newProtoRing(t), newCodexProto()
	p.fromServer([]byte(`{"id":7001,"method":"item/approval","params":{}}`), ring)
	p.fromServer([]byte(`{"id":"abc","method":"item/approval","params":{}}`), ring)
	if got := p.replay(1, 0, 2); len(got) != 2 {
		t.Fatalf("both are pending: %v", got)
	}
	// The server settles both itself (an interrupt) and says so.
	p.fromServer([]byte(`{"method":"serverRequest/resolved","params":{"requestId":7001}}`), ring)
	p.fromServer([]byte(`{"method":"serverRequest/resolved","params":{"requestId":"abc"}}`), ring)
	if got := p.replay(1, 0, 10); len(got) != 0 {
		t.Fatalf("a resolved approval would be shown again: %v", got)
	}
	if len(p.pending) != 0 || len(p.pendingKeys) != 0 {
		t.Fatalf("pending leaked: %v %v", p.pending, p.pendingKeys)
	}
}

func TestReplayCoversOnlyTheRequestedSequenceRange(t *testing.T) {
	ring, p := newProtoRing(t), newCodexProto()
	for i := 1; i <= 3; i++ {
		p.fromServer([]byte(fmt.Sprintf(`{"id":%d,"method":"item/approval"}`, 7000+i)), ring)
	}
	got := p.replay(5, 1, 2) // a gap swallowed frames 2..2 only
	if len(got) != 1 || !strings.Contains(string(got[0].line), `"id":7002`) || got[0].after != 2 || got[0].attach != 5 {
		t.Fatalf("range replay: %v", got)
	}
}

func TestAnOversizedResponseFailsOnlyTheRequestThatAskedForIt(t *testing.T) {
	ring, p := newProtoRing(t), newCodexProto()
	p.fromClient(4, []byte(`{"id":"mine","method":"thread/read"}`+"\n"), ring) // broker id 1
	// A response whose start names the id, then is cut off.
	d := p.failOversize([]byte(`{"id":1,"result":{"big":"xxxxxxxx`), ring)
	if len(d) != 1 || d[0].attach != 4 || !strings.Contains(string(d[0].line), `"id":"mine"`) || !strings.Contains(string(d[0].line), "too large") {
		t.Fatalf("the asker was not told: %v", d)
	}
	if len(p.asked) != 0 {
		t.Fatalf("the asked entry leaked: %v", p.asked)
	}
	// A server request, an unknown id, or garbage is not ours to answer.
	p.fromClient(4, []byte(`{"id":2,"method":"x"}`+"\n"), ring) // broker id 2
	for _, in := range []string{`{"id":2,"method":"item/approval","params":{"x":"yyyy`, `{"id":99,"result":{"x":"z`, `not json`} {
		if d := p.failOversize([]byte(in), ring); len(d) != 0 {
			t.Fatalf("%q answered %v", in, d)
		}
	}
	if len(p.asked) != 1 {
		t.Fatalf("an unrelated request was failed: %v", p.asked)
	}
}

func TestAnOversizedResponseIsAnErrorForTheAskerNotAHang(t *testing.T) {
	env := startCodexBroker(t, nil)
	a := attach(t, env.dir, 0)
	a.send(`{"id":"h","method":"huge"}`)
	a.expect(t, `0 {"id":"h","error":{"code":-32000,"message":"the response was too large"}}`)
	a.send(`{"id":2,"method":"ping","params":0}`) // and the session carries on
	a.expect(t, `0 {"id":2,"result":{"pong":0}}`)
}
