package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// ---- the older Cursor agent: found as `agent` only when no grok is, told apart by its real path, never run ----

// legacyCursorAgent writes a stand-in of the older Cursor agent's install layout under dir and links name to it from
// link. Running it leaves a mark in ran: no test path may run it.
func legacyCursorAgent(t *testing.T, dir, link, ran string) string {
	t.Helper()
	real := filepath.Join(dir, "cursor-agent", "versions", "2026.12.29-abc1234", "cursor-agent")
	if err := os.MkdirAll(filepath.Dir(real), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(real, []byte("#!/bin/sh\necho \"$@\" >> '"+ran+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(link), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	return link
}

func writeExe(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 99\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestClassifyAgentByItsRealPath(t *testing.T) {
	home := shortDir(t)
	realHome, _ := filepath.EvalSymlinks(home)
	cases := map[string]agentKind{
		filepath.Join(home, ".grok", "downloads", "2.0.31", "agent"):                    agentUnified,
		filepath.Join(realHome, ".grok", "bin", "agent"):                                agentUnified,
		filepath.Join(home, ".grokker", "agent"):                                        agentNotGrok,
		"/opt/x/cursor-agent/versions/2026.12.29-abc/cursor-agent":                      agentCursorOld,
		filepath.Join(home, ".local/share/cursor-agent/versions/2026.1.2/cursor-agent"): agentCursorOld,
		"/opt/x/cursor-agent/versions/latest/cursor-agent":                              agentNotGrok, // not a date version
		"/opt/x/cursor-agent/versions//cursor-agent":                                    agentNotGrok,
		"/opt/x/cursor-agent/builds/2026.12.29/cursor-agent":                            agentNotGrok,
		"/opt/x/other/versions/2026.12.29/cursor-agent":                                 agentNotGrok,
		"/opt/x/cursor-agent/versions/2026.12.29/agent":                                 agentNotGrok,
		"/usr/local/bin/agent":                                                          agentNotGrok,
	}
	for real, want := range cases {
		if got := classifyAgent(real, home); got != want {
			t.Errorf("%s: got %d, want %d", real, got, want)
		}
	}
	// A HOME that is not absolute names no unified product.
	if got := classifyAgent("relative/.grok/bin/agent", "relative"); got != agentNotGrok {
		t.Fatalf("relative home: %d", got)
	}
}

func TestFindGrokInstallTakesAnAgentOnlyWhenNoGrokIsFound(t *testing.T) {
	home := shortDir(t)
	onPath := shortDir(t)
	ran := filepath.Join(shortDir(t), "ran")
	t.Setenv("PATH", onPath)

	// A generic `agent` on PATH and in the install directories is ignored; `cursor-agent` is never looked up.
	writeExe(t, filepath.Join(onPath, "agent"))
	legacyCursorAgent(t, shortDir(t), filepath.Join(onPath, "cursor-agent"), ran)
	if _, _, _, err := findGrokInstall(home); err != errNoGrok {
		t.Fatalf("a generic agent or cursor-agent was taken: %v", err)
	}

	// The older Cursor agent in ~/.local/bin: found, legacy; the generic one on PATH before it is skipped.
	legacy := legacyCursorAgent(t, shortDir(t), filepath.Join(home, ".local", "bin", "agent"), ran)
	bin, real, isLegacy, err := findGrokInstall(home)
	if err != nil || bin != legacy || !isLegacy || filepath.Base(real) != "cursor-agent" {
		t.Fatalf("legacy: %q %q %v %v", bin, real, isLegacy, err)
	}
	// The native rule refuses it, in fixed words.
	if _, _, err := findGrok(home); err != errCursorAgentTerminalOnly {
		t.Fatalf("findGrok on a legacy host: %v", err)
	}
	t.Setenv("HOME", home)
	if _, _, err := harnessBinary("grok"); err != errCursorAgentTerminalOnly {
		t.Fatalf("harnessBinary on a legacy host: %v", err)
	}

	// The unified product's `agent` (under ~/.grok) is grok, ahead of the legacy one in the order searched.
	unified := filepath.Join(home, ".grok", "downloads", "2.0.31", "agent")
	writeExe(t, unified)
	_ = os.MkdirAll(filepath.Join(home, ".grok", "bin"), 0o755)
	if err := os.Symlink(unified, filepath.Join(home, ".grok", "bin", "agent")); err != nil {
		t.Fatal(err)
	}
	bin, _, isLegacy, err = findGrokInstall(home)
	if err != nil || isLegacy || bin != filepath.Join(home, ".grok", "bin", "agent") {
		t.Fatalf("unified: %q %v %v", bin, isLegacy, err)
	}
	if b, _, err := findGrok(home); err != nil || b != bin {
		t.Fatalf("findGrok on a unified agent: %q %v", b, err)
	}

	// A `grok` anywhere in the rule wins over every `agent`.
	_ = os.Remove(filepath.Join(home, ".grok", "bin", "agent"))
	grok := filepath.Join(home, ".local", "bin", "grok")
	writeExe(t, grok)
	if bin, _, isLegacy, err := findGrokInstall(home); err != nil || isLegacy || bin != grok {
		t.Fatalf("grok first: %q %v %v", bin, isLegacy, err)
	}
	if _, err := os.Stat(ran); err == nil {
		t.Fatal("the older Cursor agent was run")
	}
}

func whichAnswer(t *testing.T) (code int, r map[string]any) {
	t.Helper()
	var out, errb bytes.Buffer
	code = runAgentWhich([]string{"grok"}, &out, &errb)
	if code == 0 {
		if err := json.Unmarshal(out.Bytes(), &r); err != nil {
			t.Fatalf("output %q: %v", out.String(), err)
		}
	}
	return code, r
}

// An app that reads only `path` sees "not found" for the older Cursor agent, so it never runs grok's argv on it.
func TestAgentWhichAnswersTheOlderCursorAgentApart(t *testing.T) {
	home := shortDir(t)
	ran := filepath.Join(shortDir(t), "ran")
	t.Setenv("HOME", home)
	t.Setenv("PATH", shortDir(t))
	legacy := legacyCursorAgent(t, shortDir(t), filepath.Join(home, ".local", "bin", "agent"), ran)
	code, r := whichAnswer(t)
	if code != 0 || r["path"] != "" || r["legacyCursorAgent"] != legacy {
		t.Fatalf("legacy: %d %v", code, r)
	}
	// Every other harness never answers it.
	for _, name := range []string{"claude", "codex", "pi"} {
		var out, errb bytes.Buffer
		if c := runAgentWhich([]string{name}, &out, &errb); c != 0 || strings.Contains(out.String(), "legacyCursorAgent") {
			t.Fatalf("%s: %d %s", name, c, out.String())
		}
	}
	// The unified product's `agent` is grok's path, with no legacy field.
	unified := filepath.Join(home, ".grok", "bin", "agent")
	writeExe(t, unified)
	code, r = whichAnswer(t)
	if _, has := r["legacyCursorAgent"]; code != 0 || r["path"] != unified || has {
		t.Fatalf("unified: %d %v", code, r)
	}
	if _, err := os.Stat(ran); err == nil {
		t.Fatal("the older Cursor agent was run")
	}
}

// No native path runs the older Cursor agent: the list (a one-shot), agent-start and agent-broker refuse before any
// process of it exists.
func TestTheOlderCursorAgentIsNeverRunByANativePath(t *testing.T) {
	e := newCmdEnv(t)
	ran := filepath.Join(e.base, "ran")
	legacyCursorAgent(t, filepath.Join(e.base, "share"), filepath.Join(e.base, ".local", "bin", "agent"), ran)
	t.Setenv("HOME", e.base)
	t.Setenv("PATH", "/usr/bin:/bin")

	code, _, errs := runCmd(threadsCmd, "grok", e.proj)
	if code == 0 || !strings.Contains(errs, errCursorAgentTerminalOnly.Error()) {
		t.Fatalf("agent-threads grok = %d %q", code, errs)
	}
	if _, err := grokOneShotHarness.find(); err != errCursorAgentTerminalOnly {
		t.Fatalf("the one-shot's find: %v", err)
	}

	raw, _ := json.Marshal(grokSpec(e.proj, testGrokPending))
	shell, _ := markerShell(t)
	env := map[string]string{"SHELL": shell, "HOME": e.base, "PATH": "/usr/bin:/bin", "AC_TEST_BROKER_BASE": e.base}
	for _, args := range [][]string{{"agent-start", "--id", "legacystart1"}, {"agent-broker", "--id", "legacybroker1"}} {
		e.reap(t, args[2])
		cmd := childCmd(t, "helper-0.1.0-test", args, env, "")
		cmd.Stdin = strings.NewReader(string(raw))
		out, err := cmd.CombinedOutput()
		if err == nil || !strings.Contains(string(out), errCursorAgentTerminalOnly.Error()) {
			t.Fatalf("%s: %v %s", args[0], err, out)
		}
	}
	if _, err := os.Stat(ran); err == nil {
		got, _ := os.ReadFile(ran)
		t.Fatalf("the older Cursor agent was run: %q", got)
	}
}
