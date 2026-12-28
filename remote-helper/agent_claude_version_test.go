package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The Claude CLI is the host's own (found on its login PATH, never shipped with the app); a start names the oldest
// CLI the app's SDK speaks to, and the helper checks it before anything else (docs/design/agent-pane-controls.md
// "Launch").

func TestClaudeSpecNeedsAMinimumVersion(t *testing.T) {
	root := t.TempDir()
	ok := testSpec(root)
	raw, _ := json.Marshal(ok)
	if _, err := parseAgentSpec(raw); err != nil {
		t.Fatalf("a claude spec with a floor was refused: %v", err)
	}
	for name, v := range map[string]string{"none": "", "not a version": "latest", "two parts": "2.1"} {
		s := ok
		s.MinVersion = v
		raw, _ := json.Marshal(s)
		if _, err := parseAgentSpec(raw); err == nil || !strings.Contains(err.Error(), "claude needs a minimum version") {
			t.Errorf("%s: %v", name, err)
		}
	}
	// Only Pi and Claude name a floor; tool access stays Pi's.
	s := ok
	s.ToolAccess = piToolsConfigured
	raw, _ = json.Marshal(s)
	if _, err := parseAgentSpec(raw); err == nil {
		t.Error("claude accepted tool access")
	}
	for _, h := range []string{"codex", "agy"} {
		raw, _ := json.Marshal(map[string]any{"harness": h, "projectRoot": root, "dir": root, "sessionId": testPiSession, "projectId": "p1", "profileHash": testProfile, "minVersion": "1.0.0"})
		if _, err := parseAgentSpec(raw); err == nil || !strings.Contains(err.Error(), "minimum version belongs to pi and claude") {
			t.Errorf("%s accepted a minimum version: %v", h, err)
		}
	}
}

func TestClaudeVersionCheckComparesNumerically(t *testing.T) {
	for _, c := range []struct {
		have, want string
	}{
		{"2.1.335 (Claude Code)", ""}, {"2.1.336 (Claude Code)", ""}, {"2.2.0", ""}, {"3.0.0 (Claude Code)", ""}, {"v2.1.335-beta", ""},
		{"2.1.334 (Claude Code)", "claude-refused: too-old 2.1.334 2.1.335"}, {"2.0.999", "claude-refused: too-old 2.0.999 2.1.335"},
		{"1.99.400", "claude-refused: too-old 1.99.400 2.1.335"},
		{"Claude Code", claudeRefusedUnreadable}, {"", claudeRefusedUnreadable},
	} {
		dir := shortDir(t)
		stubClaudeVersion(t, dir, c.have)
		t.Setenv("PATH", dir+":/usr/bin:/bin")
		if got := checkClaude(testClaudeMinVersion); got != c.want {
			t.Errorf("version %q: got %q, want %q", c.have, got, c.want)
		}
	}
}

func TestClaudeVersionCheckRunsUnderTheBrokersEnvironment(t *testing.T) {
	dir := shortDir(t)
	stubClaudeVersion(t, dir, testClaudeMinVersion)
	t.Setenv("PATH", dir+":/usr/bin:/bin")
	t.Setenv("NODE_OPTIONS", "--require /evil.js")
	t.Setenv("ANTHROPIC_API_KEY", "kept")
	if r := checkClaude(testClaudeMinVersion); r != "" {
		t.Fatalf("an equal version was refused: %q", r)
	}
	raw, _ := os.ReadFile(filepath.Join(dir, "claude.version-env"))
	s := string(raw)
	if strings.Contains(s, "NODE_OPTIONS") || !strings.Contains(s, "ANTHROPIC_API_KEY=kept") || !strings.Contains(s, "CLAUDE_CODE_ENTRYPOINT=cli") {
		t.Fatalf("claude --version ran with %q", s)
	}
}

// Refused starts say why in fixed words, name no path, and leave nothing behind; the check runs before the helper
// looks for the binary in any other way, so a missing CLI is the fixed words too.
func TestClaudeStartRefusalsHoldNoPathAndLeaveNothingBehind(t *testing.T) {
	cases := []struct {
		name, version, want string
		install, broken     bool
	}{
		{name: "missing", want: claudeRefusedNotFound},
		{name: "too old", version: "2.0.0 (Claude Code)", install: true, want: "claude-refused: too-old 2.0.0 2.1.335"},
		{name: "unreadable", version: "garbage", install: true, want: claudeRefusedUnreadable},
		{name: "cannot run", install: true, broken: true, want: claudeRefusedUnreadable},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := newCmdEnv(t)
			bin := shortDir(t)
			if c.install {
				stubClaudeVersion(t, bin, c.version)
			}
			if c.broken { // an interpreter that is not there: the CLI cannot run
				_ = os.WriteFile(filepath.Join(bin, "claude"), []byte("#!/nonexistent/node\n"), 0o755)
			}
			e.reap(t, "clrefuse01")
			r := e.runPath(t, bin+":/usr/bin:/bin", e.spec(t), "agent-start", "--id", "clrefuse01")
			if r.code == 0 || !strings.Contains(r.err, c.want) {
				t.Fatalf("code %d err %q, want %q", r.code, r.err, c.want)
			}
			if strings.Contains(r.err, "/") {
				t.Fatalf("the refusal names a path: %q", r.err)
			}
			if entries, err := os.ReadDir(filepath.Dir(e.dir(testProfile, "x"))); err == nil && len(entries) > 0 {
				t.Fatalf("a refused start left %d entries behind", len(entries))
			}
		})
	}
}

// A broker that already runs keeps its CLI: attaching to it asks for no version, whatever is on the PATH now.
func TestClaudeAttachToALiveBrokerChecksNoVersion(t *testing.T) {
	e := newCmdEnv(t)
	e.start(t, "clattach01")
	versionEnv := filepath.Join(e.base, "claude.version-env")
	if _, err := os.Stat(versionEnv); err != nil {
		t.Fatalf("the start did not check the version: %v", err)
	}
	_ = os.Remove(versionEnv)
	stubClaudeVersion(t, e.base, "1.0.0 (Claude Code)") // the host's CLI is now older than the floor
	a := attach(t, e.dir(testProfile, "clattach01"), 0)
	a.expect(t, "1 ready")
	if got := e.list(t, testProfile); len(got) != 1 || !got[0].Live {
		t.Fatalf("the live broker: %+v", got)
	}
	if _, err := os.Stat(versionEnv); err == nil {
		t.Fatal("an attach or a listing ran claude --version")
	}
}
