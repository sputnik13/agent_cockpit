package main

import (
	"bytes"
	"reflect"
	"strings"
	"testing"
)

// PT15 (docs/design/agent-pane-controls.md): every harness branch of the helper names each harness;
// one it does not know is refused, never given another harness's argv, environment or reader.
func TestUnknownHarnessIsRefusedEverywhere(t *testing.T) {
	spec := agentSpec{Harness: "gemini"}
	if argv, err := brokerArgv(spec); err == nil || argv != nil {
		t.Fatalf("brokerArgv of an unknown harness = %v, %v; want a refusal", argv, err)
	}
	if env, err := harnessEnv(spec, []string{"HOME=/h"}); err == nil || env != nil {
		t.Fatalf("harnessEnv of an unknown harness = %v, %v; want a refusal", env, err)
	}
	if _, err := parseAgentSpec([]byte(`{"harness":"gemini"}`)); err == nil || !strings.Contains(err.Error(), "not supported") {
		t.Fatalf("parseAgentSpec of an unknown harness: %v", err)
	}
	var out, errb bytes.Buffer
	if code := runAgentThreads([]string{"gemini", "/tmp"}, &out, &errb); code != 2 {
		t.Fatalf("agent-threads of an unknown harness = %d; want the usage refusal", code)
	}
	if code := runAgentHistory([]string{"gemini", "/tmp", "abcdefgh"}, &out, &errb); code != 2 {
		t.Fatalf("agent-history of an unknown harness = %d; want the usage refusal", code)
	}
	if code := runAgentWhich([]string{"gemini"}, &out, &errb); code != 2 {
		t.Fatalf("agent-which of an unknown harness = %d; want the usage refusal", code)
	}
	dir := t.TempDir() + "/abcdefgh"
	if _, err := startBroker(brokerConfig{Dir: dir, Spec: spec, Binary: "/bin/true"}); err == nil {
		t.Fatal("startBroker started an unknown harness")
	}
}

func TestKnownHarnessesKeepTheirArgv(t *testing.T) {
	for _, h := range []string{"claude", "codex", "agy"} {
		argv, err := brokerArgv(agentSpec{Harness: h, SessionID: "abcdefgh-1"})
		if err != nil || len(argv) == 0 {
			t.Fatalf("%s: %v %v", h, argv, err)
		}
	}
	// agy's answer at every harness site: its own argv and environment, its own proxy, and no
	// history, session-list or rename reader (agent_agy_test.go covers each).
	if argv, _ := brokerArgv(agentSpec{Harness: "agy"}); !reflect.DeepEqual(argv, []string{"acp"}) {
		t.Fatalf("agy argv %q", argv)
	}
	if env, err := harnessEnv(agentSpec{Harness: "agy"}, []string{"ANTIGRAVITY_CSRF_TOKEN=x", "HOME=/h"}); err != nil || !reflect.DeepEqual(env, []string{"HOME=/h"}) {
		t.Fatalf("agy env %q %v", env, err)
	}
}
