package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

const testGrokLoginURL = "https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3FredirectTarget%3Dcli"

func TestGrokProfileRejectsLegacyDateVersionBeforeWhoami(t *testing.T) {
	_, home := makeProfileHome(t)
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	script := `#!/bin/sh
if [ "$1" = --version ]; then echo '2025.11.06'; exit 0; fi
touch "$HOME/positional-command"
`
	if err := os.WriteFile(filepath.Join(bin, "grok"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	binding, err := inspectLaunchProfileHome(home)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := grokProfileAccountReady(binding); err == nil || !strings.Contains(err.Error(), "unified") {
		t.Fatalf("expected an unsupported version error: %v", err)
	}
	if _, err := os.Stat(filepath.Join(home, "positional-command")); !os.IsNotExist(err) {
		t.Fatal("a named account probe ran an unrecognized positional command")
	}
}

func TestGrokProfileListsInTheSelectedHomeWithoutUsingTheLeader(t *testing.T) {
	host, home := makeProfileHome(t)
	cwd := realPathOf(t.TempDir())
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("GROK_HOME", filepath.Join(host, ".ordinary-grok"))
	t.Setenv("CURSOR_API_KEY", "ordinary-fixture")
	t.Setenv("GROK_AUTO_PERMISSION_MODE", "true")
	script := fmt.Sprintf(`#!/bin/sh
[ "$GROK_HOME" = "$HOME/.grok" ] || exit 2
[ -z "$CURSOR_API_KEY" ] && [ "$GROK_AUTO_PERMISSION_MODE" = false ] || exit 3
if [ "$1" = --version ]; then echo 'grok 2.0.31 [unified]'; exit 0; fi
[ "$*" = 'agent --no-leader stdio' ] || exit 4
IFS= read -r init
echo '{"jsonrpc":"2.0","id":"cockpit-1","result":{"protocolVersion":1,"_meta":{"agentVersion":"2.0.31"},"agentCapabilities":{"sessionCapabilities":{"list":{}}}}}'
IFS= read -r list
echo '{"jsonrpc":"2.0","id":"cockpit-2","result":{"sessions":[{"sessionId":%q,"cwd":%q,"title":"Profile Grok session"}]}}'
while read -r unused; do :; done
`, testGrokSession, cwd)
	if err := os.WriteFile(filepath.Join(bin, "grok"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	binding, err := inspectLaunchProfileHome(home)
	if err != nil {
		t.Fatal(err)
	}
	spec := grokSpec(cwd, testGrokSession)
	spec.LaunchProfile = &binding
	if err := spec.validate(); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(grokArgv(spec), " "); got != "agent --no-leader stdio" {
		t.Fatal(got)
	}
	raw, _ := json.Marshal(launchProfileThreadsRequest{Profile: binding, Cwd: cwd, Harness: "grok"})
	var out, stderr bytes.Buffer
	if code := runAgentProfileThreads(nil, bytes.NewReader(raw), &out, &stderr); code != 0 ||
		!strings.Contains(out.String(), "Profile Grok session") {
		t.Fatalf("scoped list failed: %d %s %s", code, out.String(), stderr.String())
	}
}

func TestGrokProfileBrowserChallengeRequiresTheVendorCLIReturnRoute(t *testing.T) {
	for _, link := range []string{
		"https://cursor.com.example/api/auth/login?redirect_uri=%2FloginDeepControl%3FredirectTarget%3Dcli",
		"https://cursor.com/api/auth/login?redirect_uri=https%3A%2F%2Fexample.test%2FloginDeepControl%3FredirectTarget%3Dcli",
		"https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3FredirectTarget%3Dweb",
		testGrokLoginURL + "&return_url=https://example.test",
		testGrokLoginURL + "&redirect_uri=/anything",
		testGrokLoginURL + "&force_authkit=1&force_authkit=1&other=1",
		"https://cursor.com/api/auth/login?redirect_uri=%2FloginDeepControl%3FredirectTarget%3Dcli%26next%3Dhttps%3A%2F%2Fexample.test",
	} {
		if grokBrowserChallenge([]byte(link)) != "" {
			t.Errorf("accepted an unexpected browser route")
		}
	}
	if got := grokBrowserChallenge([]byte("Open " + testGrokLoginURL)); got != testGrokLoginURL {
		t.Fatal("rejected the supported browser route")
	}
}

func TestGrokProfileLoginVerifiesWhoamiBeforeReleasingTheChallenge(t *testing.T) {
	_, home := makeProfileHome(t)
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	const script = `#!/bin/sh
[ "$GROK_HOME" = "$HOME/.grok" ] || exit 2
if [ "$1" = --version ]; then echo 'grok 2.0.31 [unified]'; exit 0; fi
if [ "$*" = 'whoami --format json' ]; then
  if [ -f "$GROK_HOME/complete" ]; then
    echo '{"isAuthenticated":true,"email":"private-fixture"}'
  else
    echo '{"isAuthenticated":false}'
  fi
  exit 0
fi
[ "$*" = 'login --device-auth' ] || exit 3
echo '` + testGrokLoginURL + `'
while [ ! -f "$GROK_HOME/complete" ]; do sleep 0.05; done
`
	if err := os.WriteFile(filepath.Join(bin, "grok"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	binding, err := inspectLaunchProfileHome(home)
	if err != nil {
		t.Fatal(err)
	}
	if ready, err := grokProfileAccountReady(binding); err != nil || ready {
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
		finished <- runAgentProfileGrokLogin(nil, in, receive, io.Discard)
	}()
	go func() { _ = json.NewEncoder(send).Encode(binding) }()
	replies := make(chan string, 2)
	go func() {
		defer close(replies)
		lines := bufio.NewScanner(out)
		for lines.Scan() {
			replies <- lines.Text()
		}
	}()
	select {
	case line := <-replies:
		if !strings.Contains(line, `"state":"pending"`) || !strings.Contains(line, "cursor.com/api/auth/login") {
			t.Fatal("did not receive the supported browser challenge")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no Grok challenge")
	}
	state := filepath.Join(home, ".grok")
	if concurrent, err := lockProfileCredentials(state, syscall.LOCK_SH); err == nil {
		concurrent.Close()
		t.Fatal("Grok could start another account operation during sign-in")
	}
	if err := os.WriteFile(filepath.Join(state, "complete"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	select {
	case line := <-replies:
		if line != `{"state":"complete"}` {
			t.Fatal("expected only the verified completion status")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no Grok completion")
	}
	if ready, err := grokProfileAccountReady(binding); err != nil || !ready {
		t.Fatalf("follow-up account probe failed: %t %v", ready, err)
	}
	if code := <-finished; code != 0 {
		t.Fatalf("login exited %d", code)
	}
}
