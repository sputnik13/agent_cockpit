package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func whichPath(t *testing.T, name string) (int, string, string) {
	t.Helper()
	var out, errb bytes.Buffer
	code, ok := agentInvocation([]string{"helper", "agent-which", name}, strings.NewReader(""), &out, &errb)
	if !ok {
		t.Fatalf("agent-which is not dispatched")
	}
	var r struct {
		Path string `json:"path"`
	}
	if code == 0 {
		if err := json.Unmarshal(out.Bytes(), &r); err != nil {
			t.Fatalf("output %q: %v", out.String(), err)
		}
	}
	return code, r.Path, errb.String()
}

func TestAgentWhichAnswersItsPath(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	bin := t.TempDir()
	fakeBinary(t, filepath.Join(bin, "claude"))
	search := bin + string(os.PathListSeparator) + "/usr/bin"
	t.Setenv("PATH", search)
	var out, errb bytes.Buffer
	if code := runAgentWhich([]string{"claude"}, &out, &errb); code != 0 {
		t.Fatalf("code %d: %s", code, errb.String())
	}
	var r struct {
		EnvPath string `json:"envPath"`
	}
	if err := json.Unmarshal(out.Bytes(), &r); err != nil || r.EnvPath != search {
		t.Fatalf("output %q: %v", out.String(), err)
	}
}

func fakeBinary(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	// Never run: agent-which only looks.
	if err := os.WriteFile(path, []byte("#!/bin/sh\nexit 99\n"), 0o755); err != nil {
		t.Fatal(err)
	}
}

func TestAgentWhich(t *testing.T) {
	home := t.TempDir()
	bin := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("GROK_HOME", "")
	t.Setenv("PATH", bin)
	for _, name := range []string{"claude", "codex", "pi", "grok"} {
		if code, path, _ := whichPath(t, name); code != 0 || path != "" {
			t.Fatalf("%s absent: code %d path %q", name, code, path)
		}
	}
	for _, name := range []string{"claude", "codex", "pi", "grok"} {
		fakeBinary(t, filepath.Join(bin, name))
		if code, path, stderr := whichPath(t, name); code != 0 || path != filepath.Join(bin, name) {
			t.Fatalf("%s on PATH: code %d path %q %s", name, code, path, stderr)
		}
	}
	// grok alone is also looked for in its install directory.
	t.Setenv("PATH", t.TempDir())
	installed := filepath.Join(home, ".grok", "bin", "grok")
	fakeBinary(t, installed)
	if code, path, stderr := whichPath(t, "grok"); code != 0 || path != installed {
		t.Fatalf("grok install dir: code %d path %q %s", code, path, stderr)
	}
}

func TestAgentWhichRefusals(t *testing.T) {
	t.Setenv("HOME", t.TempDir())
	for _, args := range [][]string{{}, {"agy"}, {"sh"}, {"claude", "extra"}} {
		var out, errb bytes.Buffer
		if code := runAgentWhich(args, &out, &errb); code != 2 || out.Len() != 0 {
			t.Fatalf("%v: code %d out %q", args, code, out.String())
		}
	}
	// A match on a relative PATH entry is an error, never a path.
	dir := t.TempDir()
	fakeBinary(t, filepath.Join(dir, "rel", "claude"))
	t.Chdir(dir)
	t.Setenv("PATH", "rel")
	if code, path, _ := whichPath(t, "claude"); code != 1 || path != "" {
		t.Fatalf("relative PATH entry: code %d path %q", code, path)
	}
}
