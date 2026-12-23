package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func harnessRun(t *testing.T, args ...string) (map[string]any, int, string) {
	t.Helper()
	var out, errb bytes.Buffer
	code, _ := agentInvocation(append([]string{"helper", "agent-harness-config"}, args...), strings.NewReader(""), &out, &errb)
	var got map[string]any
	if code == 0 {
		if err := json.Unmarshal(bytes.TrimSpace(out.Bytes()), &got); err != nil {
			t.Fatalf("not json: %q", out.String())
		}
	}
	return got, code, errb.String()
}

func TestAgentHarnessConfigNotFoundWithoutAFile(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	got, code, _ := harnessRun(t)
	if code != 0 || got["found"] != false || got["text"] != "" {
		t.Fatalf("got %v code %d", got, code)
	}
}

func TestAgentHarnessConfigReadsTheFileAtTheFixedPath(t *testing.T) {
	xdg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", xdg)
	dir := filepath.Join(xdg, "agent-cockpit")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "harness.yaml"), []byte("version: 1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	got, code, _ := harnessRun(t)
	if code != 0 || got["found"] != true || got["text"] != "version: 1\n" {
		t.Fatalf("got %v code %d", got, code)
	}
}

func TestAgentHarnessConfigRefusesAnOversizedFileAndArguments(t *testing.T) {
	xdg := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", xdg)
	dir := filepath.Join(xdg, "agent-cockpit")
	_ = os.MkdirAll(dir, 0o755)
	if err := os.WriteFile(filepath.Join(dir, "harness.yaml"), bytes.Repeat([]byte("a"), maxHarnessConfigBytes+1), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, code, _ := harnessRun(t); code != 1 {
		t.Fatalf("oversized: %d", code)
	}
	if _, code, _ := harnessRun(t, "/etc/passwd"); code != 2 {
		t.Fatalf("args: %d", code)
	}
}
