package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

func makeProfileHome(t *testing.T) (string, string) {
	t.Helper()
	hostHome := realPathOf(t.TempDir())
	t.Setenv("HOME", hostHome)
	profile := filepath.Join(hostHome, ".agent-cockpit", "profiles", "CONTENT")
	if err := os.MkdirAll(profile, 0o700); err != nil {
		t.Fatal(err)
	}
	return hostHome, profile
}

func TestAgentProfileResolveUsesTheHostHomeAndRefusesUnsafeLocations(t *testing.T) {
	hostHome, profile := makeProfileHome(t)
	for _, location := range []string{"", "~/.agent-cockpit/profiles/CONTENT", profile} {
		got, err := resolveLaunchProfile(launchProfileLocation{Key: "CONTENT", Location: location})
		if err != nil || got.Home != profile || got.Identity == "" {
			t.Fatalf("resolve %q: %+v %v", location, got, err)
		}
	}
	for _, req := range []launchProfileLocation{
		{Key: "../CONTENT"}, {Key: "missing"}, {Key: "CONTENT", Location: "relative"},
		{Key: "CONTENT", Location: "~/../outside"}, {Key: "CONTENT", Location: hostHome},
		{Key: "CONTENT", Location: filepath.Dir(profile)}, {Key: "CONTENT", Location: filepath.Join(hostHome, ".agent-cockpit")},
	} {
		if _, err := resolveLaunchProfile(req); err == nil {
			t.Errorf("accepted %+v", req)
		}
	}
	if err := os.Chmod(profile, 0o755); err != nil {
		t.Fatal(err)
	}
	if _, err := resolveLaunchProfile(launchProfileLocation{Key: "CONTENT"}); err == nil {
		t.Fatal("accepted a profile readable by other users")
	}
	cockpitHome := filepath.Join(hostHome, ".agent-cockpit")
	if err := os.Rename(filepath.Dir(profile), filepath.Join(cockpitHome, "mux")); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(filepath.Join(cockpitHome, "mux", "CONTENT"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("mux", filepath.Join(cockpitHome, "profiles")); err != nil {
		t.Fatal(err)
	}
	if _, err := resolveLaunchProfile(launchProfileLocation{Key: "CONTENT"}); err == nil {
		t.Fatal("allowed the conventional profile namespace to alias Cockpit runtime state")
	}
}

func TestAgentProfileResolveRejectsCanonicalPeerOverlap(t *testing.T) {
	hostHome, profile := makeProfileHome(t)
	alias := filepath.Join(hostHome, "alias")
	nested := filepath.Join(profile, "nested")
	if err := os.Symlink(profile, alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(nested, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, loc := range []string{profile, alias, nested, filepath.Join(hostHome, "missing")} {
		body, err := json.Marshal(map[string]any{"key": "CONTENT", "others": []launchProfileLocation{{Key: "FINANCE", Location: loc}}})
		if err != nil {
			t.Fatal(err)
		}
		var out, stderr bytes.Buffer
		code := runAgentProfileResolve(nil, bytes.NewReader(body), &out, &stderr)
		if filepath.Base(loc) == "missing" {
			if code != 0 || !strings.Contains(out.String(), "CONTENT") {
				t.Fatalf("unprovisioned peer blocked the profile: %d %s", code, stderr.String())
			}
		} else if code == 0 || !strings.Contains(stderr.String(), "homes overlap") {
			t.Fatalf("accepted overlapping profile %s: %d %s", loc, code, stderr.String())
		}
	}
}

func TestAgentProfileAccountReportsOnlyReadinessFromTheSelectedHome(t *testing.T) {
	_, home := makeProfileHome(t)
	binding, err := resolveLaunchProfile(launchProfileLocation{Key: "CONTENT"})
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	script := `#!/bin/sh
[ "$CODEX_HOME" = "$HOME/.codex" ] || exit 1
read init; echo '{"id":1,"result":{}}'
read initialized
read method
case "$method" in *account/read*) ;; *) exit 1 ;; esac
if [ -f "$HOME/signed-in-fixture" ]; then
  echo '{"id":2,"result":{"account":{"type":"chatgpt","email":"fixture@example.invalid"},"requiresOpenaiAuth":true}}'
else
  echo '{"id":2,"result":{"account":null,"requiresOpenaiAuth":true}}'
fi
`
	if err := os.WriteFile(filepath.Join(bin, "codex"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(binding)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`{"chatgpt":false,"ready":false}`, `{"chatgpt":true,"ready":true}`} {
		var out, stderr bytes.Buffer
		if code := runAgentProfileAccount(nil, bytes.NewReader(raw), &out, &stderr); code != 0 || strings.TrimSpace(out.String()) != want {
			t.Fatalf("account status: %d %q %q", code, out.String(), stderr.String())
		}
		if err := os.WriteFile(filepath.Join(home, "signed-in-fixture"), nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
}

func TestAgentProfileTrustReadsOnlyTheSelectedHomesRejection(t *testing.T) {
	_, profile := makeProfileHome(t)
	top, sub := repoDir(t)
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("CODEX_HOME", filepath.Join(t.TempDir(), "unprofiled"))
	binding, err := resolveLaunchProfile(launchProfileLocation{Key: "CONTENT"})
	if err != nil {
		t.Fatal(err)
	}
	script := strings.ReplaceAll(fakeCodexSh, "PROJ", top)
	script = strings.Replace(script, "\n", "\n[ \"$CODEX_HOME\" = "+quoteForProfileTest(filepath.Join(profile, ".codex"))+" ] || exit 3\n", 1)
	if err := os.WriteFile(filepath.Join(bin, "codex"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(map[string]any{"profile": binding, "cwd": sub})
	if err != nil {
		t.Fatal(err)
	}
	var out, stderr bytes.Buffer
	if code := runAgentProfileTrust(nil, bytes.NewReader(raw), &out, &stderr); code != 0 {
		t.Fatalf("trust: %d %s", code, stderr.String())
	}
	var plan trustPlanReply
	if err := json.Unmarshal(out.Bytes(), &plan); err != nil {
		t.Fatal(err)
	}
	if plan.Level != "untrusted" || plan.Rejection != top || plan.Override != nil {
		t.Fatalf("profile rejection was not honored: %+v", plan)
	}
}

func quoteForProfileTest(path string) string {
	return "'" + strings.ReplaceAll(path, "'", "'\"'\"'") + "'"
}

func TestClaudeProfileAccountRequiresSubscriptionInTheBoundConfig(t *testing.T) {
	_, profile := makeProfileHome(t)
	binding, err := inspectLaunchProfileHome(profile)
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	req, err := json.Marshal(map[string]string{"home": binding.Home, "identity": binding.Identity, "harness": "claude"})
	if err != nil {
		t.Fatal(err)
	}
	for _, scenario := range []struct {
		name, status, config, response string
		exit, code                     int
	}{
		{"subscription", `"loggedIn":true,"authMethod":"claude.ai"`, "$CLAUDE_CONFIG_DIR", `"ready":true`, 0, 0},
		{"api key", `"loggedIn":true,"authMethod":"api_key"`, "$CLAUDE_CONFIG_DIR", `"ready":false`, 0, 0},
		{"signed out", `"loggedIn":false,"authMethod":"none"`, "$CLAUDE_CONFIG_DIR", `"ready":false`, 1, 0},
		{"wrong config", `"loggedIn":true,"authMethod":"claude.ai"`, "/unprofiled", "", 0, 1},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			status := `{` + scenario.status + `,"email":"private@example.test","configDirectory":"%s"}`
			script := "#!/bin/sh\n[ \"$*\" = 'auth status --json' ] || exit 5\nprintf '" + status + "\\n' \"" +
				scenario.config + "\"\nexit " + strconv.Itoa(scenario.exit) + "\n"
			if err := os.WriteFile(filepath.Join(bin, "claude"), []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			var out, stderr bytes.Buffer
			code := runAgentProfileAccount(nil, bytes.NewReader(req), &out, &stderr)
			if code != scenario.code || !strings.Contains(out.String(), scenario.response) ||
				strings.Contains(out.String()+stderr.String(), "private@example.test") {
				t.Fatalf("unexpected account answer: %d %s %s", code, out.String(), stderr.String())
			}
		})
	}
}

func TestClaudeProfileLaunchAndSessionCommandsUseOnlyTheSelectedHome(t *testing.T) {
	host, profile := makeProfileHome(t)
	cwd := realPathOf(t.TempDir())
	hostConfig := filepath.Join(host, ".legacy-claude")
	t.Setenv("CLAUDE_CONFIG_DIR", hostConfig)
	t.Setenv("ANTHROPIC_API_KEY", "fixture")
	t.Setenv("CLAUDE_CODE_OAUTH_TOKEN", "fixture")
	t.Setenv("COCKPIT_CALLBACK_SOCK", "/fixture/callback.sock")
	binding, err := inspectLaunchProfileHome(profile)
	if err != nil {
		t.Fatal(err)
	}
	env, err := harnessEnv(agentSpec{Harness: "claude", LaunchProfile: &binding}, os.Environ())
	if err != nil {
		t.Fatal(err)
	}
	config := filepath.Join(profile, ".claude")
	joined := "\n" + strings.Join(env, "\n") + "\n"
	for _, want := range []string{"HOME=" + profile, "CLAUDE_CONFIG_DIR=" + config, "COCKPIT_CALLBACK_SOCK=/fixture/callback.sock"} {
		if !strings.Contains(joined, "\n"+want+"\n") {
			t.Errorf("missing environment entry %s", want)
		}
	}
	for _, forbidden := range []string{"ANTHROPIC_API_KEY=", "CLAUDE_CODE_OAUTH_TOKEN=", hostConfig} {
		if strings.Contains(joined, forbidden) {
			t.Errorf("inherited host setting %s", forbidden)
		}
	}
	const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
	slug := slugRE.ReplaceAllString(cwd, "-")
	hostDir := filepath.Join(hostConfig, "projects", slug)
	namedDir := filepath.Join(config, "projects", slug)
	for _, dir := range []string{hostDir, namedDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	writeTranscript(t, hostDir, id, time.Minute, user("ordinary prompt"))
	writeTranscript(t, namedDir, id, time.Minute, user("profile prompt"))
	writeTranscript(t, namedDir, "older_thread_001", time.Minute, user("older profile prompt"))
	alias := filepath.Join(namedDir, "bbbbbbbb-cccc-dddd-eeee-ffffffffffff.jsonl")
	if err := os.Link(filepath.Join(hostDir, id+".jsonl"), alias); err != nil {
		t.Fatal(err)
	}
	run := func(command string, fields map[string]any) string {
		t.Helper()
		fields["profile"], fields["cwd"] = binding, cwd
		raw, err := json.Marshal(fields)
		if err != nil {
			t.Fatal(err)
		}
		var out, stderr bytes.Buffer
		code, handled := agentInvocation([]string{"helper", command}, bytes.NewReader(raw), &out, &stderr)
		if !handled || code != 0 {
			t.Fatalf("%s: %d %s", command, code, stderr.String())
		}
		if strings.Contains(out.String(), "ordinary prompt") || strings.Contains(out.String(), "bbbbbbbb-cccc-dddd-eeee-ffffffffffff") {
			t.Fatalf("%s exposed another transcript: %s", command, out.String())
		}
		return out.String()
	}
	if got := run("agent-profile-threads", map[string]any{"harness": "claude"}); !strings.Contains(got, "profile prompt") {
		t.Fatal(got)
	}
	if got := run("agent-profile-claude-session", map[string]any{"operation": "history", "sessionId": id}); !strings.Contains(got, "profile prompt") {
		t.Fatal(got)
	}
	if got := run("agent-profile-claude-session", map[string]any{"operation": "history", "sessionId": "older_thread_001"}); !strings.Contains(got, "older profile prompt") {
		t.Fatal(got)
	}
	if got := run("agent-profile-claude-session", map[string]any{"operation": "rename", "sessionId": id, "title": "Profile title"}); !strings.Contains(got, `"found":true`) {
		t.Fatal(got)
	}
	if got := run("agent-profile-threads", map[string]any{"harness": "claude"}); !strings.Contains(got, "Profile title") {
		t.Fatal(got)
	}
	if ordinary, err := os.ReadFile(filepath.Join(hostDir, id+".jsonl")); err != nil || strings.Contains(string(ordinary), "Profile title") {
		t.Fatalf("ordinary transcript was modified: %v", err)
	}
}

func TestAgentProfileThreadsUsesBoundCodexHomeThroughStdio(t *testing.T) {
	hostHome, profile := makeProfileHome(t)
	bin := t.TempDir()
	cwd := realPathOf(t.TempDir())
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("CODEX_HOME", filepath.Join(hostHome, ".legacy-codex"))
	t.Setenv("OPENAI_API_KEY", "fixture")
	t.Setenv("CODEX_API_KEY", "fixture")
	t.Setenv("SSH_AUTH_SOCK", "/fixture")
	t.Setenv("XDG_STATE_HOME", filepath.Join(hostHome, ".legacy-state"))
	stamp := filepath.Join(bin, "request")
	envFile := filepath.Join(bin, "environment")
	argsFile := filepath.Join(bin, "argv")
	script := strings.ReplaceAll(fakeThreadListSh, "STAMP", stamp)
	script = strings.Replace(script, "\n", "\n/usr/bin/env > "+envFile+"\nprintf '%s\\n' \"$@\" > "+argsFile+"\n", 1)
	if err := os.WriteFile(filepath.Join(bin, "codex"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	resolve := func() launchProfileHome {
		var out, stderr bytes.Buffer
		code, handled := agentInvocation([]string{"helper", "agent-profile-resolve"}, strings.NewReader(`{"key":"CONTENT"}`), &out, &stderr)
		if code != 0 || !handled {
			t.Fatalf("resolve: %d %s", code, stderr.String())
		}
		var binding launchProfileHome
		if err := json.Unmarshal(out.Bytes(), &binding); err != nil {
			t.Fatal(err)
		}
		return binding
	}
	binding := resolve()
	ask := func() (int, string, string) {
		var out, stderr bytes.Buffer
		raw, err := json.Marshal(launchProfileThreadsRequest{Profile: binding, Cwd: cwd})
		if err != nil {
			t.Fatal(err)
		}
		code, handled := agentInvocation([]string{"helper", "agent-profile-threads"}, bytes.NewReader(raw), &out, &stderr)
		if !handled {
			t.Fatal("profile threads command was not handled")
		}
		return code, out.String(), stderr.String()
	}
	if code, out, stderr := ask(); code != 0 || !strings.Contains(out, `"actions":[]`) || !strings.Contains(out, "019b0000-bbbb") {
		t.Fatalf("list: %d %q %q", code, out, stderr)
	}
	read := func(path string) string {
		t.Helper()
		b, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	got := read(envFile)
	for _, want := range []string{"HOME=" + profile, "CODEX_HOME=" + filepath.Join(profile, ".codex"), "XDG_STATE_HOME=" + filepath.Join(profile, ".local", "state")} {
		if !strings.Contains("\n"+got, "\n"+want+"\n") {
			t.Errorf("missing child environment setting %s", want)
		}
	}
	for _, forbidden := range []string{"\nOPENAI_API_KEY=", "\nCODEX_API_KEY=", "\nSSH_AUTH_SOCK=", ".legacy-codex", ".legacy-state"} {
		if strings.Contains("\n"+got, forbidden) {
			t.Errorf("inherited host setting %s", forbidden)
		}
	}
	if req := read(stamp); !strings.Contains(req, `"method":"thread/list"`) {
		t.Fatalf("unexpected request: %s", req)
	}
	for _, want := range []string{"sqlite_home=\"" + filepath.Join(profile, ".codex") + "\"", filepath.Join(profile, ".codex", "log"), `cli_auth_credentials_store="file"`} {
		if !strings.Contains("\n"+read(argsFile), "\n"+want+"\n") {
			t.Errorf("missing isolated state argument %s", want)
		}
	}
	if err := os.Remove(stamp); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(profile, ".codex", ".cockpit-login.lock")); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(profile, ".codex")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(hostHome, filepath.Join(profile, ".codex")); err != nil {
		t.Fatal(err)
	}
	if code, _, stderr := ask(); code == 0 || !strings.Contains(stderr, "unsafe harness state directory") {
		t.Fatalf("accepted state symlink: %d %s", code, stderr)
	}
	if err := os.Remove(filepath.Join(profile, ".codex")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(profile, ".codex"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(hostHome, "host-auth.json"), filepath.Join(profile, ".codex", "auth.json")); err != nil {
		t.Fatal(err)
	}
	if code, _, stderr := ask(); code == 0 || !strings.Contains(stderr, "unsafe Codex state file") {
		t.Fatalf("accepted credential symlink: %d %s", code, stderr)
	}
	if err := os.Rename(profile, profile+"-old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(profile, 0o700); err != nil {
		t.Fatal(err)
	}
	if code, _, stderr := ask(); code == 0 || !strings.Contains(stderr, "binding has changed") {
		t.Fatalf("accepted rebound home: %d %s", code, stderr)
	}
	if _, err := os.Stat(stamp); !os.IsNotExist(err) {
		t.Fatal("started Codex after rejecting its profile")
	}
	binding = resolve()
	// Replace the home after app-server starts but before it returns the list.
	replaceHome := `mv "$HOME" "$HOME-during-list" || exit 1` + "\n" +
		`mkdir -m 700 "$HOME" || exit 1` + "\n"
	script = strings.Replace(fakeThreadListSh, `echo "$l" > "STAMP"`, replaceHome, 1)
	if err := os.WriteFile(filepath.Join(bin, "codex"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	if code, out, stderr := ask(); code == 0 || out != "" || !strings.Contains(stderr, "binding has changed") {
		t.Fatalf("returned a list after the profile changed: %d %q %q", code, out, stderr)
	}
}
