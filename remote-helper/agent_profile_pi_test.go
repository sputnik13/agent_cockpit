package main

import (
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestPiProfileLaunchAndTranscriptKeepTheSelectedHome(t *testing.T) {
	host, home := makeProfileHome(t)
	cwd := realPathOf(t.TempDir())
	ordinary := filepath.Join(host, "ordinary-sessions")
	if err := os.Mkdir(ordinary, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PI_CODING_AGENT_SESSION_DIR", ordinary)
	t.Setenv("PI_CODING_AGENT_DIR", filepath.Join(host, "ordinary-pi"))
	t.Setenv("OPENAI_API_KEY", "fixture")
	binding, err := inspectLaunchProfileHome(home)
	if err != nil {
		t.Fatal(err)
	}
	spec := agentSpec{Harness: "pi", Dir: cwd, LaunchProfile: &binding, SessionID: piID1}
	env, err := harnessEnv(spec, os.Environ())
	if err != nil {
		t.Fatal(err)
	}
	named := filepath.Join(home, piProfileSessionDir(cwd))
	for _, entry := range []string{"HOME=" + home,
		"PI_CODING_AGENT_DIR=" + filepath.Join(home, piProfileAgentDir),
		"PI_CODING_AGENT_SESSION_DIR=" + named} {
		if !slices.Contains(env, entry) {
			t.Errorf("missing scoped environment entry %q", entry)
		}
	}
	for _, entry := range env {
		if strings.Contains(entry, "ordinary") || strings.HasPrefix(entry, "OPENAI_API_KEY=") {
			t.Errorf("inherited ordinary state or credentials in profile")
		}
	}
	argv := piArgv(spec)
	if !slices.Equal(argv, []string{"--mode", "rpc", "--session-id", piID1, "--session-dir", named}) {
		t.Fatal(argv)
	}
	if piProfileSessionDir("/repo/a-b") == piProfileSessionDir("/repo/a/b") {
		t.Fatal("unrelated working directories share a session directory")
	}
	otherFile := piSessionFile(t, ordinary, cwd, piID1, []string{piEntry("a", "", "user", "ordinary transcript")})
	profileFile := piSessionFile(t, named, cwd, piID1, []string{piEntry("a", "", "user", "profile transcript")})
	target := piSessionFile(t, ordinary, cwd, piID2, []string{piEntry("a", "", "user", "linked ordinary transcript")})
	alias := filepath.Join(named, filepath.Base(target))
	if err := os.Link(target, alias); err != nil {
		t.Fatal(err)
	}
	if err := checkPiProfileSessionFiles(binding, cwd); err == nil {
		t.Fatal("a broker may open a session hard-linked to another home")
	}
	run := func(command string, params map[string]any) (int, string) {
		t.Helper()
		params["profile"], params["cwd"] = binding, cwd
		raw, err := json.Marshal(params)
		if err != nil {
			t.Fatal(err)
		}
		var out, stderr bytes.Buffer
		code, handled := agentInvocation([]string{"helper", command}, bytes.NewReader(raw), &out, &stderr)
		if !handled || strings.Contains(out.String()+stderr.String(), "ordinary transcript") {
			t.Fatalf("bad scoped response: %d %s %s", code, out.String(), stderr.String())
		}
		return code, out.String()
	}
	if code, out := run("agent-profile-threads", map[string]any{"harness": "pi"}); code != 0 || !strings.Contains(out, "profile transcript") || strings.Contains(out, piID2) {
		t.Fatalf("scoped list: %d %s", code, out)
	}
	if code, out := run("agent-profile-pi-history", map[string]any{"sessionId": piID1, "sessionFile": profileFile}); code != 0 || !strings.Contains(out, "profile transcript") {
		t.Fatalf("scoped history: %d %s", code, out)
	}
	for id, file := range map[string]string{piID1: otherFile, piID2: alias} {
		if code, out := run("agent-profile-pi-history", map[string]any{"sessionId": id, "sessionFile": file}); code != 1 || !strings.Contains(out, historyUnreadable) {
			t.Fatalf("history outside the profile: %d %s", code, out)
		}
	}
	if err := os.Remove(alias); err != nil {
		t.Fatal(err)
	}
	if err := checkPiProfileSessionFiles(binding, cwd); err != nil {
		t.Fatal(err)
	}
}

func TestPiProfileLoginChecksItsOwnDeviceExchangeAndReleasesTheLock(t *testing.T) {
	_, home := makeProfileHome(t)
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("OPENAI_API_KEY", "ordinary-fixture")
	const script = `#!/bin/sh
[ "$PI_CODING_AGENT_DIR" = "$HOME/.pi/agent" ] || exit 2
[ -z "$OPENAI_API_KEY" ] || exit 3
if [ "$*" = 'auth check --provider openai-codex --json' ]; then
  if [ -f "$PI_CODING_AGENT_DIR/complete" ]; then
    echo '{"status":"ready","provider":"openai-codex","authType":"oauth"}'
    exit 0
  fi
  echo '{"status":"not_ready","provider":"openai-codex"}'
  exit 1
fi
[ "$*" = 'auth login openai-codex --no-browser' ] && [ -t 0 ] && [ -t 1 ] || exit 4
echo 'Open https://invalid.example/codex/device and enter code: FAKE-ONLY'
echo 'Open https://auth.openai.com/codex/device and enter code: TEST-ONLY'
while [ ! -f "$PI_CODING_AGENT_DIR/complete" ]; do sleep 0.05; done
`
	if err := os.WriteFile(filepath.Join(bin, "pi"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	binding, err := inspectLaunchProfileHome(home)
	if err != nil {
		t.Fatal(err)
	}
	if ready, err := piProfileChatGPTReady(binding); err != nil || ready {
		t.Fatalf("fresh profile not signed out: %t %v", ready, err)
	}
	in, send := io.Pipe()
	defer in.Close()
	defer send.Close()
	out, receive := io.Pipe()
	defer out.Close()
	finished := make(chan int, 1)
	go func() {
		defer receive.Close()
		finished <- runAgentProfilePiLogin(nil, in, receive, io.Discard)
	}()
	go func() { _ = json.NewEncoder(send).Encode(binding) }()
	replies := make(chan map[string]string, 2)
	go func() {
		defer close(replies)
		decoder := json.NewDecoder(out)
		for {
			var reply map[string]string
			if decoder.Decode(&reply) != nil {
				return
			}
			replies <- reply
		}
	}()
	select {
	case reply := <-replies:
		if reply["state"] != "pending" || reply["code"] != "TEST-ONLY" || len(reply) != 2 {
			t.Fatal("did not receive only the Pi device challenge")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Pi did not send a challenge")
	}
	dir := filepath.Join(home, piProfileAgentDir)
	if active, err := lockProfileCredentials(dir, syscall.LOCK_SH); err == nil {
		active.Close()
		t.Fatal("a Pi broker could start while login owns the profile")
	}
	if err := os.WriteFile(filepath.Join(dir, "complete"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case reply := <-replies:
		if reply["state"] != "complete" || len(reply) != 1 {
			t.Fatal("Pi did not verify that the subscription was saved")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Pi did not complete the exchange")
	}
	if ready, err := piProfileChatGPTReady(binding); err != nil || !ready {
		t.Fatalf("follow-up probe could not confirm the saved subscription: %t %v", ready, err)
	}
	select {
	case code := <-finished:
		if code != 0 {
			t.Fatalf("Pi login exited %d", code)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Pi login did not terminate")
	}
}
