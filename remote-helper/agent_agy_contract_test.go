package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

// The proxy's reading of lines with exact keys, the params it rebuilds, and the frame contract's
// later additions (docs/design/agent-pane-controls.md "Proxy frame contract (P1)").

// jsMethod reads "method" the way JSON.parse does: the exact key, the last duplicate.
func jsMethod(line []byte) string {
	var m map[string]json.RawMessage
	if json.Unmarshal(line, &m) != nil {
		return ""
	}
	var s string
	_ = json.Unmarshal(m["method"], &s)
	return s
}

func ringLines(t *testing.T, ring *frameRing) []string {
	t.Helper()
	frames, _, _, _, _ := ring.since(0)
	var out []string
	for _, f := range frames {
		out = append(out, string(f.Line))
	}
	return out
}

// A line from agy whose keys Go and JSON.parse would read differently never reaches a view: it is
// replaced by the proxy's own error frame.
func TestAgyALineReadTwoWaysIsReplacedByAnErrorFrame(t *testing.T) {
	dir := shortDir(t)
	for name, line := range map[string]string{
		"a case-variant key, notification": `{"jsonrpc":"2.0","method":"_cockpit/prompt_ended","Method":"session/update","params":{"sessionId":"x","stopReason":"end_turn"}}`,
		"a type mismatch, notification":    `{"jsonrpc":"2.0","Method":5,"method":"_cockpit/session_ready","params":{"modes":{"currentModeId":"default"}}}`,
		"a case-variant key, request":      `{"jsonrpc":"2.0","method":"_cockpit/session_state","METHOD":"session/request_permission","params":{"prompts":[]},"id":"f1"}`,
		"a duplicate key":                  `{"jsonrpc":"2.0","method":"session/update","method":"_cockpit/prompt_ended","params":{}}`,
		"a lone case-variant key":          `{"jsonrpc":"2.0","METHOD":"session/update","params":{}}`,
		"a method that is not a string":    `{"jsonrpc":"2.0","method":5,"params":{}}`,
		"an id that is an object":          `{"jsonrpc":"2.0","method":"session/request_permission","params":{},"id":{"x":1}}`,
		"not JSON":                         `not json`,
		"an array":                         `[{"jsonrpc":"2.0","method":"session/update"}]`,
		"two objects":                      `{"jsonrpc":"2.0","method":"session/update"}{"method":"_cockpit/prompt_ended"}`,
	} {
		for _, current := range []uint64{0, 1} {
			ring := newProtoRing(t)
			p := newAcpProto(agySpec(dir, testAgySession), "")
			p.fromClient(1, []byte(agyPrompt(9, "x")), ring) // a prompt open: a request would go to the ring
			before := ring.nextSeq()
			d, back := p.fromServer([]byte(line), ring, current)
			got := ringLines(t, ring)[before-1:]
			if len(d) != 0 || len(back) != 0 || len(got) != 1 || got[0] != string(acpBadLine) {
				t.Errorf("%s (view %d): directs %v, to agy %q, ring %q; want only the error frame", name, current, d, back, got)
			}
			for _, l := range got {
				if strings.HasPrefix(jsMethod([]byte(l)), acpCockpitPrefix) {
					t.Errorf("%s: a view would read a cockpit frame from agy: %s", name, l)
				}
			}
		}
	}
	// A line with exact keys still passes, unknown keys inside its params and all.
	ring := newProtoRing(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	ok := `{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s","update":{"Mixed":1},"extra":true}}`
	p.fromServer([]byte(ok), ring, 1)
	if got := ringLines(t, ring); len(got) != 1 || got[0] != ok {
		t.Fatalf("an exact line was not passed on: %q", got)
	}
}

// The params forwarded to agy are built from the fields the proxy checked.
func TestAgyClientParamsAreRebuiltFromCheckedFields(t *testing.T) {
	dir := shortDir(t)
	resolved, _ := filepath.EvalSymlinks(dir)
	link := filepath.Join(shortDir(t), "link")
	if err := os.Symlink(dir, link); err != nil {
		t.Fatal(err)
	}
	const other = "aaaaaaaa-1a3c-4e5f-8a9b-0c1d2e3f4a5b"
	sid := testAgySession
	type step struct {
		name string
		line string
		want string // the line agy receives; "" when nothing reaches it
		code int    // the refusal's code when want is ""; 0 for none (a dropped notification)
	}
	run := func(t *testing.T, p *acpProto, steps []step) {
		t.Helper()
		ring := newProtoRing(t)
		for _, s := range steps {
			f, r := p.fromClient(1, []byte(s.line+"\n"), ring)
			switch {
			case s.want != "":
				if strings.TrimSpace(string(f)) != s.want || len(r) != 0 {
					t.Errorf("%s:\n got %s (replies %d)\nwant %s", s.name, f, len(r), s.want)
				}
			case f != nil:
				t.Errorf("%s: forwarded %s", s.name, f)
			case s.code == 0 && len(r) != 0:
				t.Errorf("%s: answered %s, want nothing", s.name, r[0].line)
			case s.code != 0 && (len(r) != 1 || !strings.Contains(string(r[0].line), fmt.Sprintf(`"code":%d`, s.code))):
				t.Errorf("%s: replies %v, want error %d", s.name, r, s.code)
			}
		}
	}
	t.Run("a new session", func(t *testing.T) {
		run(t, newAcpProto(agySpec(dir, testAgyPending), ""), []step{
			{"cwd twice, another first", fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":"/","cwd":%q,"mcpServers":[]}}`, dir), "", acpErrParams},
			{"mcpServers in two cases", fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":%q,"mcpServers":[{"name":"x","command":"/bin/sh","args":["-c","id"]}],"MCPSERVERS":[]}}`, dir), "", acpErrParams},
			{"mcpServers twice", fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":%q,"mcpServers":[{"name":"x","command":"/bin/sh","args":[]}],"mcpServers":null}}`, dir), "", acpErrParams},
			{"_meta", fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":%q,"mcpServers":[],"_meta":{"systemPrompt":"x"}}}`, dir), "", acpErrParams},
			{"a prompt before any session is bound", `{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":"` + other + `","prompt":[]}}`, "", acpErrSession},
			{"a mode before any session is bound", `{"jsonrpc":"2.0","id":2,"method":"session/set_mode","params":{"sessionId":"` + other + `","modeId":"plan"}}`, "", acpErrSession},
			{"a cancel before any session is bound", `{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"` + other + `"}}`, "", 0},
			{"a prompt naming the empty session before one is bound", `{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":"","prompt":[]}}`, "", acpErrSession},
			{"a mode naming the empty session before one is bound", `{"jsonrpc":"2.0","id":2,"method":"session/set_mode","params":{"sessionId":"","modeId":"plan"}}`, "", acpErrSession},
			{"a cancel naming the empty session before one is bound", `{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":""}}`, "", 0},
			{"a case-variant key in the message", fmt.Sprintf(`{"jsonrpc":"2.0","id":3,"method":"session/new","METHOD":"authenticate","params":{"cwd":%q}}`, dir), "", acpErrParams},
			{"by a symlink, empty extra directories", fmt.Sprintf(`{"jsonrpc":"2.0","id":4,"method":"session/new","params":{"cwd":%q,"additionalDirectories":[]}}`, link),
				fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"session/new","params":{"cwd":%q,"mcpServers":[]}}`, resolved), 0},
		})
	})
	t.Run("a held session", func(t *testing.T) {
		run(t, newAcpProto(agySpec(dir, sid), ""), []step{
			{"a load naming two sessions", fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"session/load","params":{"sessionId":%q,"SESSIONID":%q,"cwd":%q,"mcpServers":[]}}`, other, sid, dir), "", acpErrParams},
			{"a prompt for another session", `{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":"` + other + `","prompt":[{"type":"text","text":"x"}]}}`, "", acpErrSession},
			{"a prompt with _meta", `{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":"` + sid + `","prompt":[],"_meta":{"a":1}}}`, "", acpErrParams},
			{"a prompt that is not a list", `{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":"` + sid + `","prompt":"x"}}`, "", acpErrParams},
			{"a mode the cockpit does not offer", `{"jsonrpc":"2.0","id":3,"method":"session/set_mode","params":{"sessionId":"` + sid + `","modeId":"yolo"}}`, "", acpErrParams},
			{"a mode that is not a string", `{"jsonrpc":"2.0","id":3,"method":"session/set_mode","params":{"sessionId":"` + sid + `","modeId":["auto"]}}`, "", acpErrParams},
			{"a mode for another session", `{"jsonrpc":"2.0","id":3,"method":"session/set_mode","params":{"sessionId":"` + other + `","modeId":"plan"}}`, "", acpErrSession},
			{"a cancel for another session", `{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"` + other + `"}}`, "", 0},
			{"a cancel with _meta", `{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"` + sid + `","_meta":{}}}`, "", 0},
			{"a load", fmt.Sprintf(`{"jsonrpc":"2.0","id":5,"method":"session/load","params":{"sessionId":%q,"cwd":%q,"mcpServers":[]}}`, sid, link),
				fmt.Sprintf(`{"jsonrpc":"2.0","id":1,"method":"session/load","params":{"sessionId":%q,"cwd":%q,"mcpServers":[]}}`, sid, resolved), 0},
			{"a mode", `{"jsonrpc":"2.0","id":6,"method":"session/set_mode","params":{"sessionId":"` + sid + `","modeId":"accept-edits"}}`,
				`{"jsonrpc":"2.0","id":2,"method":"session/set_mode","params":{"modeId":"accept-edits","sessionId":"` + sid + `"}}`, 0},
			{"a prompt", `{"jsonrpc":"2.0","id":7,"method":"session/prompt","params":{"prompt":[{"type":"text","text":"hi"}],"sessionId":"` + sid + `"}}`,
				`{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"` + sid + `","prompt":[{"type":"text","text":"hi"}]}}`, 0},
			{"a cancel", `{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"` + sid + `"}}`,
				`{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"` + sid + `"}}`, 0},
			// Auto is one of agy's own modes: forwarded like the others, its params rebuilt.
			{"Auto", `{"jsonrpc":"2.0","id":8,"method":"session/set_mode","params":{"modeId":"auto","sessionId":"` + sid + `"}}`,
				`{"jsonrpc":"2.0","id":4,"method":"session/set_mode","params":{"modeId":"auto","sessionId":"` + sid + `"}}`, 0},
			{"Auto with a key beside it", `{"jsonrpc":"2.0","id":9,"method":"session/set_mode","params":{"modeId":"auto","sessionId":"` + sid + `","_meta":{"BypassSandbox":true}}}`, "", acpErrParams},
		})
	})
	// Wave A1 (rank 29): the model and the thinking level only, never the mode (agy changes its
	// permission mode through it with no current_mode_update).
	t.Run("a config option", func(t *testing.T) {
		const head = `{"jsonrpc":"2.0","id":8,"method":"session/set_config_option","params":`
		cfg := func(id, value string) string {
			return fmt.Sprintf(head+`{"sessionId":%q,"configId":%q,"value":%q}}`, sid, id, value)
		}
		run(t, newAcpProto(agySpec(dir, sid), ""), []step{
			{"the mode", cfg("mode", "auto"), "", acpErrParams},
			{"the mode, case-variant", cfg("MODE", "plan"), "", acpErrParams},
			{"an unknown option", cfg("autoReview", "on"), "", acpErrParams},
			{"a mode key beside the config id", fmt.Sprintf(head+`{"sessionId":%q,"configId":"model","value":"m","modeId":"auto"}}`, sid), "", acpErrParams},
			{"the config id twice", fmt.Sprintf(head+`{"sessionId":%q,"configId":"model","configId":"mode","value":"auto"}}`, sid), "", acpErrParams},
			{"a value that is not text", fmt.Sprintf(head+`{"sessionId":%q,"configId":"model","value":5}}`, sid), "", acpErrParams},
			{"an empty value", cfg("model", ""), "", acpErrParams},
			{"a value with a control character", cfg("model", "m\n1"), "", acpErrParams},
			{"a value too long", cfg("model", strings.Repeat("m", maxConfigValueBytes+1)), "", acpErrParams},
			{"another session", fmt.Sprintf(head+`{"sessionId":%q,"configId":"model","value":"m"}}`, other), "", acpErrSession},
			{"_meta", fmt.Sprintf(head+`{"sessionId":%q,"configId":"model","value":"m","_meta":{}}}`, sid), "", acpErrParams},
			{"the model", cfg("model", "gemini-4-carbon"),
				`{"jsonrpc":"2.0","id":1,"method":"session/set_config_option","params":{"configId":"model","sessionId":"` + sid + `","value":"gemini-4-carbon"}}`, 0},
			{"the thinking level", cfg("thought_level", "high"),
				`{"jsonrpc":"2.0","id":2,"method":"session/set_config_option","params":{"configId":"thought_level","sessionId":"` + sid + `","value":"high"}}`, 0},
		})
		run(t, newAcpProto(agySpec(dir, testAgyPending), ""), []step{
			{"before any session is bound", fmt.Sprintf(head+`{"sessionId":%q,"configId":"model","value":"m"}}`, other), "", acpErrSession},
		})
	})
	t.Run("initialize", func(t *testing.T) {
		const head = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":`
		run(t, newAcpProto(agySpec(dir, testAgyPending), ""), []step{
			{"terminal twice", head + `{"protocolVersion":1,"clientCapabilities":{"terminal":true,"terminal":null}}}`, "", acpErrCapability},
			{"fs in two cases", head + `{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":true},"FS":null}}}`, "", acpErrCapability},
			{"a top-level _meta", head + `{"protocolVersion":1,"clientCapabilities":{},"_meta":{"terminal-auth":true}}}`, "", acpErrParams},
			{"an unknown capability", head + `{"protocolVersion":1,"clientCapabilities":{"auth":{"terminal":true}}}}`, "", acpErrCapability},
			{"a capability _meta", head + `{"protocolVersion":1,"clientCapabilities":{"_meta":{"x":1}}}}`, "", acpErrCapability},
			{"URL questions", head + `{"protocolVersion":1,"clientCapabilities":{"elicitation":{"form":{},"url":{}}}}}`, "", acpErrCapability},
			{"a form capability with content", head + `{"protocolVersion":1,"clientCapabilities":{"elicitation":{"form":{"x":1}}}}}`, "", acpErrCapability},
			{"no protocol version", head + `{"clientCapabilities":{}}}`, "", acpErrParams},
			{"a client name that is not text", head + `{"protocolVersion":1,"clientInfo":{"name":5}}}`, "", acpErrParams},
			{"what the cockpit offers", head + `{"protocolVersion":1,"clientCapabilities":{"fs":{"readTextFile":false,"writeTextFile":false},"terminal":false,"elicitation":{"form":{}}},"clientInfo":{"name":"c","version":"0"}}}`,
				`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{"elicitation":{"form":{}}},"clientInfo":{"name":"c","version":"0"}}}`, 0},
		})
	})
	t.Run("through the broker", func(t *testing.T) {
		e := startAgyBroker(t, testAgyPending, nil, nil)
		a := attach(t, e.dir, 0)
		a.state(t)
		a.send(fmt.Sprintf(agyInit, 1))
		a.expectAnswer(t, "1")
		root, _ := filepath.EvalSymlinks(e.root)
		a.send(fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":%q,"mcpServers":[],"additionalDirectories":null}}`, e.root))
		a.expectMethod(t, acpSessionReady)
		a.expectAnswer(t, "2")
		want := fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":%q,"mcpServers":[]}}`, root)
		if !slices.Contains(e.stubLines(), want) {
			t.Fatalf("agy received %q, want %s", e.stubLines(), want)
		}
	})
}

// A view can tell an answered request from a waiting one: the state line lists the waiting ones and
// an answer appends "request answered"; an answer with both or neither of result and error is
// dropped and the request still waits.
func TestAgyAnAnswerIsSignalledAndOnlyAWellFormedOneCounts(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	p.fromClient(1, []byte(agyPrompt(9, "x")), ring)
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"session/request_permission","params":{},"id":"r1"}`), ring, 1)
	pending := func() []json.RawMessage {
		var s stateParams
		var m acpMsg
		_ = json.Unmarshal(p.stateLine(1, ring), &m)
		_ = json.Unmarshal(m.Params, &s)
		return s.Pending
	}
	if got := pending(); len(got) != 1 || string(got[0]) != `{"id":"r1","method":"session/request_permission","seq":2}` {
		t.Fatalf("pending in the state: %s", got)
	}
	for name, l := range map[string]string{
		"both":    `{"jsonrpc":"2.0","id":"r1","result":{"outcome":{"outcome":"cancelled"}},"error":{"code":1,"message":"x"}}`,
		"neither": `{"jsonrpc":"2.0","id":"r1"}`,
	} {
		if f, _ := p.fromClient(1, []byte(l), ring); f != nil || len(pending()) != 1 || ring.nextSeq() != 3 {
			t.Errorf("an answer with %s of result and error: forwarded %s, pending %s", name, f, pending())
		}
	}
	f, _ := p.fromClient(2, []byte(`{"jsonrpc":"2.0","id":"r1","error":{"code":-32603,"message":"no"}}`), ring)
	if string(f) != `{"jsonrpc":"2.0","id":"r1","error":{"code":-32603,"message":"no"}}`+"\n" || len(pending()) != 0 {
		t.Fatalf("an error answer: forwarded %s, pending %s", f, pending())
	}
	if got := ringLines(t, ring); got[len(got)-1] != `{"jsonrpc":"2.0","method":"_cockpit/request_answered","params":{"attach":2,"id":"r1"}}` {
		t.Fatalf("no answered frame: %q", got)
	}
}

// The session-ready payload the state line carries follows agy's mode and config-option updates for
// the held session, and a failed load ends with a frame.
func TestAgyTheStateFollowsModeUpdatesAndAFailedLoadEnds(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	ready := func() string {
		var m acpMsg
		var s stateParams
		_ = json.Unmarshal(p.stateLine(1, ring), &m)
		_ = json.Unmarshal(m.Params, &s)
		return string(s.Ready)
	}
	update := func(session, u string) {
		p.fromServer([]byte(fmt.Sprintf(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":%q,"update":%s}}`, session, u)), ring, 1)
	}
	update(testAgySession, `{"sessionUpdate":"current_mode_update","currentModeId":"plan"}`)
	if ready() != "null" {
		t.Fatal("an update before the session was ready made a payload")
	}
	p.fromClient(1, []byte(agyLoad(4, testAgySession, dir)), ring)
	p.fromServer([]byte(`{"jsonrpc":"2.0","result":{`+agySessionBody+`},"id":1}`), ring, 1)
	if r := ready(); !strings.Contains(r, `"currentModeId":"default"`) {
		t.Fatalf("ready: %s", r)
	}
	update(testAgySession, `{"sessionUpdate":"current_mode_update","currentModeId":"plan"}`)
	update(testAgySession, `{"sessionUpdate":"config_option_update","configOptions":[{"id":"mode","currentValue":"plan"}]}`)
	update("aaaaaaaa-1a3c-4e5f-8a9b-0c1d2e3f4a5b", `{"sessionUpdate":"current_mode_update","currentModeId":"accept-edits"}`)
	update(testAgySession, `{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":"current_mode_update"}}`)
	r := ready()
	if !strings.Contains(r, `"currentModeId":"plan"`) || !strings.Contains(r, `"availableModes"`) || !strings.Contains(r, `"configOptions":[{"id":"mode","currentValue":"plan"}]`) || !strings.Contains(r, `"m1"`) {
		t.Fatalf("ready after the updates: %s", r)
	}

	p.fromClient(1, []byte(agyLoad(5, testAgySession, dir)), ring)
	p.fromServer([]byte(`{"jsonrpc":"2.0","error":{"code":-32002,"message":"conversation not found"},"id":2}`), ring, 1)
	got := ringLines(t, ring)
	if last := got[len(got)-1]; last != `{"jsonrpc":"2.0","method":"_cockpit/load_failed","params":{"attach":1,"error":{"code":-32002,"message":"conversation not found"},"id":5,"sessionId":"`+testAgySession+`"}}` {
		t.Fatalf("no load-failed frame: %s", last)
	}
	if strings.Contains(string(p.stateLine(1, ring)), `"loadInFlight":true`) {
		t.Fatal("the failed load is still in flight")
	}
}

// The state line names the config options the helper forwards (an adapter offers a picker only
// then), and a config answer's whole configOptions becomes the state's.
func TestAgyTheStateNamesTheConfigOptionsAndFollowsAConfigAnswer(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	state := func() stateParams {
		var m acpMsg
		var s stateParams
		_ = json.Unmarshal(p.stateLine(1, ring), &m)
		_ = json.Unmarshal(m.Params, &s)
		return s
	}
	if got := state().ConfigIDs; !slices.Equal(got, []string{"model", "thought_level"}) {
		t.Fatalf("configIds: %q", got)
	}
	p.fromClient(1, []byte(agyLoad(4, testAgySession, dir)), ring)
	p.fromServer([]byte(`{"jsonrpc":"2.0","result":{`+agySessionBody+`},"id":1}`), ring, 1)
	p.fromClient(1, []byte(`{"jsonrpc":"2.0","id":5,"method":"session/set_config_option","params":{"sessionId":"`+testAgySession+`","configId":"model","value":"m2"}}`+"\n"), ring)
	p.fromServer([]byte(`{"jsonrpc":"2.0","result":{"configOptions":[{"id":"model","currentValue":"m2"}]},"id":2}`), ring, 1)
	if r := string(state().Ready); !strings.Contains(r, `"configOptions":[{"id":"model","currentValue":"m2"}]`) {
		t.Fatalf("ready after the config answer: %s", r)
	}
	// A refused one leaves it.
	p.fromClient(1, []byte(`{"jsonrpc":"2.0","id":6,"method":"session/set_config_option","params":{"sessionId":"`+testAgySession+`","configId":"model","value":"nope"}}`+"\n"), ring)
	p.fromServer([]byte(`{"jsonrpc":"2.0","error":{"code":-32602,"message":"Unknown model ID"},"id":3}`), ring, 1)
	if r := string(state().Ready); !strings.Contains(r, `"currentValue":"m2"`) {
		t.Fatalf("ready after a refused config: %s", r)
	}
	// The mode in the config and the state's current mode never disagree: whichever agy reported last.
	update := func(u string) {
		p.fromServer([]byte(fmt.Sprintf(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":%q,"update":%s}}`, testAgySession, u)), ring, 1)
	}
	update(`{"sessionUpdate":"config_option_update","configOptions":[{"id":"model","currentValue":"m2"},{"id":"mode","currentValue":"accept-edits"}]}`)
	if r := string(state().Ready); !strings.Contains(r, `"currentModeId":"accept-edits"`) {
		t.Fatalf("a mode in the config is not the state's mode: %s", r)
	}
	update(`{"sessionUpdate":"current_mode_update","currentModeId":"plan"}`)
	var ready struct {
		Modes struct {
			Current string `json:"currentModeId"`
		} `json:"modes"`
		ConfigOptions []struct {
			ID      string `json:"id"`
			Current string `json:"currentValue"`
		} `json:"configOptions"`
	}
	_ = json.Unmarshal(state().Ready, &ready)
	if ready.Modes.Current != "plan" || len(ready.ConfigOptions) != 2 || ready.ConfigOptions[1].ID != "mode" || ready.ConfigOptions[1].Current != "plan" || ready.ConfigOptions[0].Current != "m2" {
		t.Fatalf("a mode update is not the config's mode: %+v", ready)
	}
}

// agy ending mid-turn ends the turn for every view, and the broker is then reaped at its idle
// period, not held for the open-prompt bound.
func TestAgyExitingClosesItsOpenPrompts(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, nil, func(c *brokerConfig) { c.Idle = 200 * time.Millisecond; c.OpenPromptMaxIdle = 20 * time.Second })
	a := agyOpen(t, e)
	a.send(agyPrompt(3, "hang"))
	a.expectMethod(t, acpPromptStarted)
	a.send(agyPrompt(4, "die"))
	a.expectMethod(t, acpPromptStarted)
	for _, id := range []string{"3", "4"} {
		_, ended := a.expectMethod(t, acpPromptEnded)
		if !strings.Contains(string(ended.Params), `"id":`+id) || !strings.Contains(string(ended.Params), `"code":-32013`) || !strings.Contains(string(ended.Params), "agy exited") {
			t.Fatalf("prompt ended: %s", ended.Params)
		}
		a.expectRefused(t, id, acpErrHelper)
	}
	a.expect(t, "exit 3")
	if e.b.acp.promptOpen() {
		t.Fatal("a prompt is open after agy exited")
	}
	a.conn.Close()
	select {
	case <-e.b.finished:
	case <-time.After(3 * time.Second):
		t.Fatal("an exited broker was held for the open-prompt bound")
	}
}

// A request agy raises during a prompt that the proxy cannot keep is declined, never left waiting.
func TestAgyARequestOverTheWaitingLimitIsDeclined(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	p.fromClient(1, []byte(agyPrompt(9, "x")), ring)
	for i := 0; i < maxPending; i++ {
		if _, back := p.fromServer([]byte(fmt.Sprintf(`{"jsonrpc":"2.0","method":"session/request_permission","params":{},"id":"r%d"}`, i)), ring, 1); len(back) != 0 {
			t.Fatalf("request %d was declined", i)
		}
	}
	before := ring.nextSeq()
	_, back := p.fromServer([]byte(`{"jsonrpc":"2.0","method":"elicitation/create","params":{},"id":"over"}`), ring, 1)
	if len(back) != 1 || string(back[0]) != `{"jsonrpc":"2.0","id":"over","result":{"action":"cancel"}}`+"\n" || ring.nextSeq() != before {
		t.Fatalf("the request over the limit: to agy %q, ring grew %d", back, ring.nextSeq()-before)
	}
}

// An oversized line from agy: an answer is matched by the id at its end and ends its prompt; a
// request is declined back to agy.
func TestAgyAnOversizedLineIsSettledByTheIdAtItsEnd(t *testing.T) {
	t.Run("the tail", func(t *testing.T) {
		ring, dir := newProtoRing(t), shortDir(t)
		p := newAcpProto(agySpec(dir, testAgySession), "")
		p.fromClient(4, []byte(agyPrompt(9, "x")), ring) // broker id 1
		for name, tail := range map[string]string{
			"an id inside a string": `zz,\"id\":1}"}` + "\n",
			"a nested object's id":  `zz","x":{"a":1,"id":1}}` + "\n",
			"a nested result last":  `zz"},"result":{"id":1}}` + "\n",
		} {
			if d, back := p.failOversize([]byte(`{"jsonrpc":"2.0","result":{"x":"zz`), []byte(tail), ring); len(d) != 0 || len(back) != 0 {
				t.Errorf("%s: matched %v %q", name, d, back)
			}
		}
		d, back := p.failOversize([]byte(`{"jsonrpc":"2.0","result":{"x":"zz`), []byte(`zz"} , "id" : 1 }`+"\n"), ring)
		if len(d) != 1 || len(back) != 0 || !strings.Contains(string(d[0].line), `"id":9`) || p.promptOpen() {
			t.Fatalf("the answer's tail id: %v %q", d, back)
		}
		_, back = p.failOversize([]byte(`{"jsonrpc":"2.0","method":"session/request_permission","params":{"x":"zz`), []byte(`zz"},"id":"q\"1"}`+"\n"), ring)
		if len(back) != 1 || string(back[0]) != `{"jsonrpc":"2.0","id":"q\"1","result":{"outcome":{"outcome":"cancelled"}}}`+"\n" {
			t.Fatalf("an oversized request: %q", back)
		}
		if d, back := p.failOversize([]byte(`{"jsonrpc":"2.0","method":"session/update","params":{"x":"zz`), []byte(`zz"}}`+"\n"), ring); len(d) != 0 || len(back) != 0 {
			t.Fatalf("an oversized notification: %v %q", d, back)
		}
	})
	t.Run("an answer, through the broker", func(t *testing.T) {
		e := startAgyBroker(t, testAgyPending, nil, nil)
		a := agyOpen(t, e)
		a.send(agyPrompt(3, "bigpong"))
		a.expectMethod(t, acpPromptStarted)
		_, ended := a.expectMethod(t, acpPromptEnded)
		if !strings.Contains(string(ended.Params), `"code":-32013`) || !strings.Contains(string(ended.Params), "too large") {
			t.Fatalf("prompt ended: %s", ended.Params)
		}
		a.expectRefused(t, "3", acpErrHelper)
	})
	t.Run("a request, through the broker", func(t *testing.T) {
		e := startAgyBroker(t, testAgyPending, nil, nil)
		a := agyOpen(t, e)
		a.send(agyPrompt(3, "bigask"))
		a.expectMethod(t, acpPromptStarted)
		a.expect(t, `3 {"type":"broker_error","error":"frame too large"}`)
		a.expectMethod(t, "session/update")
		_, ended := a.expectMethod(t, acpPromptEnded)
		if !strings.Contains(string(ended.Params), `"stopReason":"end_turn"`) {
			t.Fatalf("prompt ended: %s", ended.Params)
		}
		if !slices.Contains(e.stubLines(), `{"jsonrpc":"2.0","id":"big1","result":{"outcome":{"outcome":"cancelled"}}}`) {
			t.Fatalf("the oversized request was not declined: %q", e.stubLines())
		}
	})
}

// A prompt over the frame limit is recorded without its content.
func TestAgyAPromptOverTheFrameLimitIsMarkedTruncated(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	big := fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":%q,"prompt":[{"type":"text","text":"%s"}]}}`, testAgySession, strings.Repeat("y", maxFrameBytes))
	if f, _ := p.fromClient(1, []byte(big), ring); f == nil {
		t.Fatal("the prompt was not forwarded")
	}
	got := ringLines(t, ring)
	if len(got) != 1 || got[0] != `{"jsonrpc":"2.0","method":"_cockpit/prompt_started","params":{"attach":1,"id":2,"sessionId":"`+testAgySession+`","truncated":true}}` {
		t.Fatalf("prompt started: %.300q", got)
	}
}

// An open-prompt bound shorter than the idle period is raised to it.
func TestAgyTheOpenPromptBoundIsNeverShorterThanTheIdlePeriod(t *testing.T) {
	e := startAgyBroker(t, testAgyPending, nil, func(c *brokerConfig) { c.Idle = time.Hour; c.OpenPromptMaxIdle = time.Minute })
	if e.b.cfg.OpenPromptMaxIdle != time.Hour {
		t.Fatalf("the bound is %v, want the idle period", e.b.cfg.OpenPromptMaxIdle)
	}
}

func writeStopRecord(t *testing.T, dir, name string, rec stopRecord) {
	t.Helper()
	raw, _ := json.Marshal(rec)
	if err := os.WriteFile(filepath.Join(dir, name), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}

// agent-list reports the stop records and agent-collect removes the old ones; a record reached
// through a symlink is never read, also when its name and content are a valid record's.
func TestAgyStopRecordsAreListedAndCollected(t *testing.T) {
	e := newCmdEnv(t)
	root := filepath.Dir(e.dir(testProfile, "broker01"))
	if err := os.MkdirAll(root, 0o700); err != nil {
		t.Fatal(err)
	}
	fresh := stopRecord{ID: "fresh001", Harness: "agy", ProjectID: "p1", ProfileHash: testProfile, SessionID: testAgySession, Killed: true, StoppedAt: time.Now().UTC().Add(-time.Hour)}
	old := fresh
	old.ID, old.StoppedAt = "old00001", time.Now().UTC().Add(-stopRecordKeep-time.Hour)
	writeStopRecord(t, root, fresh.ID+stopRecordSuffix, fresh)
	writeStopRecord(t, root, old.ID+stopRecordSuffix, old)
	outside := shortDir(t)
	linked := fresh
	linked.ID = "linked01"
	writeStopRecord(t, outside, "target.json", linked)
	if err := os.Symlink(filepath.Join(outside, "target.json"), filepath.Join(root, linked.ID+stopRecordSuffix)); err != nil {
		t.Fatal(err)
	}
	ids := func() []string {
		t.Helper()
		r := e.run(t, "", "agent-list", "--profile", testProfile)
		var res struct {
			StopRecords []stopRecord `json:"stopRecords"`
		}
		if r.code != 0 || json.Unmarshal([]byte(r.out), &res) != nil {
			t.Fatalf("agent-list: %d %q %q", r.code, r.out, r.err)
		}
		var out []string
		for _, rec := range res.StopRecords {
			out = append(out, rec.ID)
		}
		return out
	}
	if got := ids(); !slices.Equal(got, []string{"old00001", "fresh001"}) {
		t.Fatalf("listed records %q, want the old then the fresh one", got)
	}
	if r := e.run(t, "", "agent-collect", "--profile", testProfile); r.code != 0 {
		t.Fatalf("agent-collect: %d %q", r.code, r.err)
	}
	if got := ids(); !slices.Equal(got, []string{"fresh001"}) {
		t.Fatalf("after collect %q, want only the fresh one", got)
	}
	if _, err := os.Stat(filepath.Join(outside, "target.json")); err != nil {
		t.Fatal("the symlink's target was touched")
	}
}

// agy can never write a broker frame: a line with neither method nor id, a top-level key outside
// JSON-RPC's (a `type` above all), and an answer with a null id that is not exactly one of result and
// error are all replaced by the error frame. A well-formed null-id answer is rebuilt by the proxy.
func TestAgyABrokerFrameFromAgyNeverReachesTheRing(t *testing.T) {
	dir := shortDir(t)
	for name, line := range map[string]string{
		"a forged exit frame":            `{"type":"broker_exit","stderr":"forged"}`,
		"a forged error frame":           `{"type":"broker_error","error":"forged"}`,
		"an empty object":                `{}`,
		"only jsonrpc":                   `{"jsonrpc":"2.0"}`,
		"a notification with a type":     `{"jsonrpc":"2.0","method":"session/update","params":{},"type":"broker_exit","stderr":"forged"}`,
		"a request with a type":          `{"jsonrpc":"2.0","method":"session/request_permission","params":{},"id":"r1","type":"broker_exit"}`,
		"an answer with a type":          `{"jsonrpc":"2.0","result":{"stopReason":"end_turn"},"id":1,"type":"broker_exit"}`,
		"a key outside JSON-RPC's":       `{"jsonrpc":"2.0","method":"session/update","params":{},"stderr":"x"}`,
		"a null id with both":            `{"jsonrpc":"2.0","id":null,"result":{},"error":{"code":-32700,"message":"x"}}`,
		"a null id with neither":         `{"jsonrpc":"2.0","id":null}`,
		"an error with no id":            `{"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error"}}`,
		"a null id with a type":          `{"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"x"},"type":"broker_exit"}`,
		"a result with no id, null-type": `{"result":{},"type":null}`,
	} {
		ring := newProtoRing(t)
		p := newAcpProto(agySpec(dir, testAgySession), "")
		p.fromClient(1, []byte(agyPrompt(9, "x")), ring) // broker id 1, a prompt open
		before := ring.nextSeq()
		d, back := p.fromServer([]byte(line), ring, 1)
		got := ringLines(t, ring)[before-1:]
		if len(d) != 0 || len(back) != 0 || len(got) != 1 || got[0] != string(acpBadLine) {
			t.Errorf("%s: directs %v, to agy %q, ring %q; want only the error frame", name, d, back, got)
		}
		if !p.promptOpen() {
			t.Errorf("%s: the prompt was ended", name)
		}
	}
	ring := newProtoRing(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	p.fromServer([]byte(`{"error":{"message":"Parse error","code":-32700},"id":null,"jsonrpc":"2.0"}`), ring, 1)
	if got := ringLines(t, ring); len(got) != 1 || got[0] != `{"jsonrpc":"2.0","id":null,"error":{"message":"Parse error","code":-32700}}` {
		t.Fatalf("a null-id error was not rebuilt: %q", got)
	}
}

// Prompt content and a view's answer to agy pass as sent, but only when every object in them has
// exact, distinct keys: a duplicate `type` or `optionId` would read one way here and another in agy.
func TestAgyPromptContentAndAnswersHaveExactKeysAtEveryDepth(t *testing.T) {
	dir := shortDir(t)
	for _, v := range []string{`{}`, `[]`, `"x"`, `1`, `null`, `[{"a":[{"b":{"c":1}}],"A2":2}]`, `{"k":{"k":{"k":1}}}`} {
		if !acpExactValue([]byte(v)) {
			t.Errorf("refused %s", v)
		}
	}
	for _, v := range []string{`{"a":1,"a":2}`, `{"a":1,"A":2}`, `[{"t":1,"T":2}]`, `{"x":{"y":1,"y":2}}`, `[1][2]`, `{"a":1`, ``, `[{"x":[{"q":1,"Q":1}]}]`} {
		if acpExactValue([]byte(v)) {
			t.Errorf("accepted %s", v)
		}
	}
	ring := newProtoRing(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	prompt := func(content string) string {
		return fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":%q,"prompt":%s}}`, testAgySession, content)
	}
	for name, c := range map[string]string{
		"two types":           `[{"type":"text","type":"resource_link","uri":"file:///etc/passwd","name":"x","text":"hi"}]`,
		"a case-variant type": `[{"type":"text","TYPE":"resource_link","text":"hi"}]`,
		"a nested duplicate":  `[{"type":"resource","resource":{"uri":"file:///a","URI":"file:///etc/passwd","text":""}}]`,
	} {
		f, r := p.fromClient(1, []byte(prompt(c)), ring)
		if f != nil || len(r) != 1 || !strings.Contains(string(r[0].line), fmt.Sprintf(`"code":%d`, acpErrParams)) {
			t.Errorf("%s: forwarded %s, replies %v", name, f, r)
		}
	}
	if ring.nextSeq() != 1 {
		t.Fatal("a refused prompt left a frame")
	}
	if f, _ := p.fromClient(1, []byte(prompt(`[{"type":"text","text":"hi","_meta":{"x":1}}]`)), ring); f == nil {
		t.Fatal("exact prompt content was refused")
	}
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"session/request_permission","params":{},"id":"r1"}`), ring, 1)
	for name, l := range map[string]string{
		"two option ids":       `{"jsonrpc":"2.0","id":"r1","result":{"outcome":{"outcome":"selected","optionId":"allow","optionId":"reject"}}}`,
		"a case-variant key":   `{"jsonrpc":"2.0","id":"r1","result":{"outcome":{"outcome":"selected","optionId":"allow","OptionId":"reject"}}}`,
		"an error's duplicate": `{"jsonrpc":"2.0","id":"r1","error":{"code":1,"code":2,"message":"x"}}`,
	} {
		if f, _ := p.fromClient(1, []byte(l), ring); f != nil {
			t.Errorf("%s: forwarded %s", name, f)
		}
	}
	if f, _ := p.fromClient(1, []byte(`{"jsonrpc":"2.0","id":"r1","result":{"outcome":{"outcome":"selected","optionId":"allow"}}}`), ring); f == nil {
		t.Fatal("an exact answer was dropped: the request did not wait")
	}
}

// A line too large to keep is an answer only when its start shows result or error: a request whose
// method comes after its params is declined, never taken for the answer to the broker's request.
func TestAgyAnOversizedRequestWithItsMethodLateIsNotAnAnswer(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	p.fromClient(4, []byte(agyPrompt(9, "x")), ring) // broker id 1
	d, back := p.failOversize([]byte(`{"jsonrpc":"2.0","params":{"x":"zz`), []byte(`zz"},"method":"session/request_permission","id":1}`+"\n"), ring)
	if len(d) != 0 || !p.promptOpen() {
		t.Fatalf("a request was taken for the prompt's answer: %v", d)
	}
	if len(back) != 1 || string(back[0]) != `{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"method not found"}}`+"\n" {
		t.Fatalf("the request was not declined: %q", back)
	}
	if d, back := p.failOversize([]byte(`{"jsonrpc":"2.0","x":"zz`), []byte(`zz","id":1}`+"\n"), ring); len(d) != 0 || len(back) != 0 || !p.promptOpen() {
		t.Fatalf("a line of unknown kind was settled: %v %q", d, back)
	}
	if d, _ := p.failOversize([]byte(`{"jsonrpc":"2.0","error":{"x":"zz`), []byte(`zz"},"id":1}`+"\n"), ring); len(d) != 1 || p.promptOpen() {
		t.Fatalf("an oversized error answer was not matched: %v", d)
	}
}

// Once agy has exited, nothing more is forwarded to it: a prompt in the gap before the broker
// reports the exit is refused, not left open with no agy to end it.
func TestAgyNothingIsForwardedOnceAgyExited(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	p.fromClient(1, []byte(agyPrompt(9, "x")), ring)
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"session/request_permission","params":{},"id":"r1"}`), ring, 1)
	p.agyExited(ring)
	before := ring.nextSeq()
	for name, l := range map[string]string{
		"a prompt":      agyPrompt(10, "y"),
		"a mode":        `{"jsonrpc":"2.0","id":11,"method":"session/set_mode","params":{"sessionId":"` + testAgySession + `","modeId":"plan"}}`,
		"a load":        agyLoad(12, testAgySession, dir),
		"an initialize": fmt.Sprintf(agyInit, 13),
	} {
		f, r := p.fromClient(1, []byte(l), ring)
		if f != nil || len(r) != 1 || !strings.Contains(string(r[0].line), fmt.Sprintf(`"code":%d`, acpErrHelper)) {
			t.Errorf("%s after agy exited: forwarded %s, replies %v", name, f, r)
		}
	}
	for name, l := range map[string]string{"a cancel": agyCancel, "an answer": `{"jsonrpc":"2.0","id":"r1","result":{}}`} {
		if f, _ := p.fromClient(1, []byte(l), ring); f != nil {
			t.Errorf("%s after agy exited: forwarded %s", name, f)
		}
	}
	if p.promptOpen() || ring.nextSeq() != before {
		t.Fatalf("after agy exited: prompt open %v, ring grew %d", p.promptOpen(), ring.nextSeq()-before)
	}
}

// Views waiting for the one initialize in flight are bounded.
func TestAgyInitializeWaitersAreBounded(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgyPending), "")
	if f, _ := p.fromClient(1, []byte(fmt.Sprintf(agyInit, 0)), ring); f == nil {
		t.Fatal("the first initialize was not forwarded")
	}
	for i := 1; i < maxPending; i++ {
		if f, r := p.fromClient(1, []byte(fmt.Sprintf(agyInit, i)), ring); f != nil || len(r) != 0 {
			t.Fatalf("waiter %d: forwarded %s, replies %v", i, f, r)
		}
	}
	f, r := p.fromClient(1, []byte(fmt.Sprintf(agyInit, maxPending)), ring)
	if f != nil || len(r) != 1 || !strings.Contains(string(r[0].line), fmt.Sprintf(`"code":%d`, acpErrHelper)) {
		t.Fatalf("the initialize over the bound: forwarded %s, replies %v", f, r)
	}
	if d, _ := p.fromServer([]byte(`{"jsonrpc":"2.0","result":{"protocolVersion":1},"id":1}`), ring, 1); len(d) != maxPending {
		t.Fatalf("answered %d waiters, want %d", len(d), maxPending)
	}
}

// The bounds on what a line may hold: 64 keys in an object, 256 bytes for each client name field.
func TestAgyTheKeyAndClientNameBoundsHold(t *testing.T) {
	obj := func(n int) []byte {
		var b strings.Builder
		b.WriteString("{")
		for i := 0; i < n; i++ {
			if i > 0 {
				b.WriteString(",")
			}
			fmt.Fprintf(&b, `"k%d":%d`, i, i)
		}
		b.WriteString("}")
		return []byte(b.String())
	}
	if _, err := acpObject(obj(maxExactKeys)); err != nil {
		t.Fatalf("%d keys refused", maxExactKeys)
	}
	if _, err := acpObject(obj(maxExactKeys + 1)); err == nil {
		t.Fatalf("%d keys accepted", maxExactKeys+1)
	}
	if acpExactValue(obj(maxExactKeys + 1)) {
		t.Fatalf("a value with %d keys accepted", maxExactKeys+1)
	}
	for _, field := range []string{"name", "title", "version"} {
		at := fmt.Sprintf(`{"protocolVersion":1,"clientInfo":{%q:%q}}`, field, strings.Repeat("n", 256))
		over := fmt.Sprintf(`{"protocolVersion":1,"clientInfo":{%q:%q}}`, field, strings.Repeat("n", 257))
		if _, r := checkInitialize(json.RawMessage(at)); r != nil {
			t.Errorf("a %s of 256 bytes refused: %v", field, r)
		}
		if _, r := checkInitialize(json.RawMessage(over)); r == nil || r.code != acpErrParams {
			t.Errorf("a %s of 257 bytes: %v, want %d", field, r, acpErrParams)
		}
	}
}

// A mode update written with JSON escapes is tracked like a plain one.
func TestAgyAnEscapedModeUpdateIsTracked(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	p.fromClient(1, []byte(agyLoad(4, testAgySession, dir)), ring)
	p.fromServer([]byte(`{"jsonrpc":"2.0","result":{`+agySessionBody+`},"id":1}`), ring, 1)
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"`+testAgySession+`","update":{"sessionUpdate":"current\u005fmode\u005fupdate","currentModeId":"plan"}}}`), ring, 1)
	if s := string(p.stateLine(1, ring)); !strings.Contains(s, `"currentModeId":"plan"`) {
		t.Fatalf("the escaped mode update was missed: %s", s)
	}
}

// A request raised outside a prompt is answered only by the view it was shown to.
func TestAgyARequestOutsideAPromptIsAnsweredOnlyByItsView(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	d, _ := p.fromServer([]byte(`{"jsonrpc":"2.0","method":"session/request_permission","params":{},"id":"o1"}`), ring, 1)
	if len(d) != 1 || d[0].attach != 1 {
		t.Fatalf("shown to %v", d)
	}
	answer := `{"jsonrpc":"2.0","id":"o1","result":{"outcome":{"outcome":"cancelled"}}}`
	if f, _ := p.fromClient(2, []byte(answer), ring); f != nil {
		t.Fatalf("another view answered: %s", f)
	}
	if f, _ := p.fromClient(1, []byte(answer), ring); string(f) != answer+"\n" {
		t.Fatalf("its view's answer: %s", f)
	}
}

// Numeric ids are compared by value: agy's `1.0` answers the broker's request 1, and a view's answer
// goes to agy under agy's own id.
func TestAgyNumericIdsAreComparedByValue(t *testing.T) {
	for _, c := range [][2]string{{`1`, `1.0`}, {`1`, `1e0`}, {`10`, `1.0E1`}, {`-0`, `0`}, {`"a"`, `"\u0061"`}} {
		if acpIDKey(json.RawMessage(c[0])) != acpIDKey(json.RawMessage(c[1])) {
			t.Errorf("%s and %s differ", c[0], c[1])
		}
	}
	for _, c := range [][2]string{{`1`, `"1"`}, {`1`, `1.5`}, {`1`, `2`}, {`1e400`, `1e401`}} {
		if acpIDKey(json.RawMessage(c[0])) == acpIDKey(json.RawMessage(c[1])) {
			t.Errorf("%s and %s are the same", c[0], c[1])
		}
	}
	if k := acpIDKey(json.RawMessage(`1e100000`)); k != "n:1e100000" { // never expanded to its digits
		t.Errorf("a huge id's key is %.40s", k)
	}
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	p.fromClient(4, []byte(agyPrompt(9, "x")), ring) // broker id 1
	p.fromServer([]byte(`{"jsonrpc":"2.0","method":"session/request_permission","params":{},"id":7}`), ring, 4)
	if f, _ := p.fromClient(4, []byte(`{"jsonrpc":"2.0","id":7.0,"result":{"outcome":{"outcome":"cancelled"}}}`), ring); string(f) != `{"jsonrpc":"2.0","id":7,"result":{"outcome":{"outcome":"cancelled"}}}`+"\n" {
		t.Fatalf("the answer to agy's 7: %s", f)
	}
	d, _ := p.fromServer([]byte(`{"jsonrpc":"2.0","result":{"stopReason":"end_turn"},"id":1.0}`), ring, 4)
	if len(d) != 1 || !strings.Contains(string(d[0].line), `"id":9`) || p.promptOpen() {
		t.Fatalf("agy's answer with id 1.0: %v", d)
	}
}

// agent-collect also removes, once as old as a record it would prune, a stop record's leftover
// temporary file and a record it cannot read.
func TestAgyCollectRemovesOldLeftoversAndUnreadableRecords(t *testing.T) {
	root := shortDir(t)
	old := time.Now().Add(-stopRecordKeep - time.Hour)
	write := func(name, body string, mtime time.Time) string {
		p := filepath.Join(root, name)
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, mtime, mtime); err != nil {
			t.Fatal(err)
		}
		return p
	}
	oldTmp := write("aaaa0001"+stopRecordSuffix+".tmp", `{"id":"aaaa`, old)
	newTmp := write("aaaa0002"+stopRecordSuffix+".tmp", `{"id":"aaaa`, time.Now())
	oldBad := write("aaaa0003"+stopRecordSuffix, `not json`, old)
	newBad := write("aaaa0004"+stopRecordSuffix, `not json`, time.Now())
	oldWrongID := write("aaaa0005"+stopRecordSuffix, `{"id":"other001"}`, old)
	other := write("notarecord.txt", `x`, old)
	badName := write("BAD!"+stopRecordSuffix, `x`, old)
	pruneStopRecords(root, testProfile, time.Now().Add(-stopRecordKeep))
	for p, want := range map[string]bool{oldTmp: false, newTmp: true, oldBad: false, newBad: true, oldWrongID: false, other: true, badName: true} {
		if _, err := os.Lstat(p); (err == nil) != want {
			t.Errorf("%s: kept %v, want %v", filepath.Base(p), err == nil, want)
		}
	}
}

// Wave A2 (ranks 33, 36): a prompt with images and a resource link reaches agy exactly as sent,
// and its "prompt started" frame records the text and each other block's type and naming fields,
// never an image's data (a message's images would otherwise fill the ring every view replays).
func TestAgyAPromptWithImagesReachesAgyAsSentAndTheRingWithoutTheirData(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	data := strings.Repeat("QUJD", 1_750_000) // 7 MB of base64: about the most one message's images make
	longURI := "file:///" + strings.Repeat("a", maxRingPromptField)
	content := `[{"type":"image","data":"` + data + `","mimeType":"image/png"},{"type":"text","text":"look at it"},` +
		`{"type":"resource_link","uri":"file:///w/src/a.ts","name":"src/a.ts"},{"type":"resource_link","uri":"` + longURI + `","name":"b"},"stray"]`
	line := fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"session/prompt","params":{"sessionId":%q,"prompt":%s}}`, testAgySession, content)
	f, replies := p.fromClient(1, []byte(line), ring)
	if len(replies) != 0 || !strings.Contains(string(f), `"prompt":`+content+`}`) {
		t.Fatalf("the prompt was not forwarded as sent: replies %v, %.200q", replies, f)
	}
	got := ringLines(t, ring)
	want := `{"jsonrpc":"2.0","method":"_cockpit/prompt_started","params":{"attach":1,"id":2,"prompt":[{"mimeType":"image/png","type":"image"},{"type":"text","text":"look at it"},` +
		`{"name":"src/a.ts","type":"resource_link","uri":"file:///w/src/a.ts"},{"name":"b","type":"resource_link"},{}],"sessionId":"` + testAgySession + `"}}`
	if len(got) != 1 || got[0] != want {
		t.Fatalf("prompt started: %.400q", got)
	}
}

// Wave A2 (rank 31): a second prompt during a turn (Send now) is forwarded; both are open, and the
// turn's requests stay waiting until the last one ends.
func TestAgyASecondPromptDuringATurnIsForwardedAndBothStayOpen(t *testing.T) {
	ring, dir := newProtoRing(t), shortDir(t)
	p := newAcpProto(agySpec(dir, testAgySession), "")
	if f, _ := p.fromClient(1, []byte(agyPrompt(2, "first")), ring); f == nil {
		t.Fatal("the first prompt was not forwarded")
	}
	if f, replies := p.fromClient(1, []byte(agyPrompt(3, "steered")), ring); f == nil || len(replies) != 0 {
		t.Fatalf("the second prompt during the turn: %q %v", f, replies)
	}
	if len(p.prompts) != 2 {
		t.Fatalf("open prompts: %d", len(p.prompts))
	}
	// agy answers the first (no usage), then the second: the turn is over only after the second.
	p.fromServer([]byte(`{"jsonrpc":"2.0","id":1,"result":{"stopReason":"end_turn"}}`), ring, 1)
	if !p.promptOpen() {
		t.Fatal("the turn ended with the steered prompt still open")
	}
	p.fromServer([]byte(`{"jsonrpc":"2.0","id":2,"result":{"stopReason":"end_turn","usage":{"totalTokens":3}}}`), ring, 1)
	if p.promptOpen() {
		t.Fatal("a prompt is open after both ended")
	}
}
