package main

import (
	"encoding/json"
	"reflect"
	"sort"
	"strings"
	"testing"
)

func sortedKeys(m map[string]bool) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

// agy's row is pinned value for value: it is what the allowlists held before they became per
// harness (R12). A change here is a change of what a view may make agy do.
func TestAcpAgyTableIsPinned(t *testing.T) {
	tb := acpTableFor("agy")
	if got, want := sortedKeys(tb.forwarded), []string{"initialize", "session/cancel", "session/load", "session/new", "session/prompt", "session/set_config_option", "session/set_mode"}; !reflect.DeepEqual(got, want) {
		t.Errorf("forwarded %v, want %v", got, want)
	}
	if got, want := sortedKeys(tb.configIDs), []string{"model", "thought_level"}; !reflect.DeepEqual(got, want) {
		t.Errorf("config ids %v, want %v", got, want)
	}
	if want := []string{"model", "thought_level"}; !reflect.DeepEqual(tb.configIDList, want) {
		t.Errorf("config id list %v, want %v", tb.configIDList, want)
	}
	if got, want := sortedKeys(tb.modes), []string{"accept-edits", "auto", "default", "plan"}; !reflect.DeepEqual(got, want) {
		t.Errorf("modes %v, want %v", got, want)
	}
}

func clientLines() map[string]string {
	sid := testAgySession
	return map[string]string{
		"initialize":                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}`,
		"session/new":               `{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"cwd":"/x","mcpServers":[]}}`,
		"session/load":              `{"jsonrpc":"2.0","id":3,"method":"session/load","params":{"sessionId":"` + sid + `","cwd":"/x","mcpServers":[]}}`,
		"session/prompt":            agyPrompt(4, "hi"),
		"session/set_mode":          `{"jsonrpc":"2.0","id":5,"method":"session/set_mode","params":{"sessionId":"` + sid + `","modeId":"plan"}}`,
		"session/set_config_option": `{"jsonrpc":"2.0","id":6,"method":"session/set_config_option","params":{"sessionId":"` + sid + `","configId":"model","value":"m"}}`,
	}
}

// A harness id with no row is refused every method, a notification included: the proxy fails closed.
func TestAcpHarnessWithNoRowIsRefusedEverything(t *testing.T) {
	dir := shortDir(t)
	for _, h := range []string{"", "nothing", "GROK", "AGY", "agy "} {
		spec := agySpec(dir, testAgySession)
		spec.Harness = h
		for method, line := range clientLines() {
			p := newAcpProto(spec, "")
			f, r := p.fromClient(1, []byte(line+"\n"), newProtoRing(t))
			if f != nil || len(r) != 1 || !strings.Contains(string(r[0].line), `"code":-32601`) {
				t.Errorf("harness %q, %s: forwarded %q, replies %d", h, method, f, len(r))
			}
		}
		p := newAcpProto(spec, "")
		if f, _ := p.fromClient(1, []byte(`{"jsonrpc":"2.0","method":"session/cancel","params":{"sessionId":"`+testAgySession+`"}}`+"\n"), newProtoRing(t)); f != nil {
			t.Errorf("harness %q: session/cancel forwarded %q", h, f)
		}
	}
	if tb := acpTableFor("nothing"); len(tb.forwarded) != 0 || len(tb.configIDs) != 0 || len(tb.modes) != 0 || len(tb.configIDList) != 0 {
		t.Errorf("the no-row table holds something: %+v", tb)
	}
	if b, _ := json.Marshal(acpTableFor("nothing").configIDList); string(b) != "[]" {
		t.Errorf("the no-row state line's configIds is %s, want []", b)
	}
}

// What belongs to another harness's row is refused for agy, and agy's own is refused for that harness.
func TestAcpOneHarnessRowDoesNotWidenAnother(t *testing.T) {
	acpTables["synthetic"] = &acpTable{
		forwarded:    map[string]bool{"session/set_mode": true, "session/set_config_option": true},
		configIDs:    map[string]bool{"effort": true},
		configIDList: []string{"effort"},
		modes:        map[string]bool{"yolo-ish": true},
	}
	t.Cleanup(func() { delete(acpTables, "synthetic") })
	dir := shortDir(t)
	sid := testAgySession
	mode := func(m string) string {
		return `{"jsonrpc":"2.0","id":5,"method":"session/set_mode","params":{"sessionId":"` + sid + `","modeId":"` + m + `"}}` + "\n"
	}
	cfg := func(id string) string {
		return `{"jsonrpc":"2.0","id":6,"method":"session/set_config_option","params":{"sessionId":"` + sid + `","configId":"` + id + `","value":"v"}}` + "\n"
	}
	code := func(r []directMsg) string {
		if len(r) != 1 {
			return "none"
		}
		return string(r[0].line)
	}
	for harness, cases := range map[string]map[string]struct {
		line   string
		accept bool
	}{
		"agy": {
			"the other row's mode":   {mode("yolo-ish"), false},
			"the other row's option": {cfg("effort"), false},
			"its own mode":           {mode("plan"), true},
			"its own option":         {cfg("model"), true},
		},
		"synthetic": {
			"agy's mode":               {mode("plan"), false},
			"agy's option":             {cfg("model"), false},
			"its own mode":             {mode("yolo-ish"), true},
			"its own option":           {cfg("effort"), true},
			"a method outside its row": {`{"jsonrpc":"2.0","id":3,"method":"session/prompt","params":{"sessionId":"` + sid + `","prompt":[{"type":"text","text":"x"}]}}` + "\n", false},
		},
	} {
		spec := agySpec(dir, sid)
		spec.Harness = harness
		for name, c := range cases {
			p := newAcpProto(spec, "")
			f, r := p.fromClient(1, []byte(c.line), newProtoRing(t))
			if c.accept && (f == nil || len(r) != 0) {
				t.Errorf("%s, %s: refused: %s", harness, name, code(r))
			}
			if !c.accept && (f != nil || len(r) != 1) {
				t.Errorf("%s, %s: forwarded %q", harness, name, f)
			}
		}
	}
}
