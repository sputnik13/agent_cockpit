package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAgyProfileBrowserChallengeRequiresGoogleAndAntigravityCallback(t *testing.T) {
	query := url.Values{
		"client_id": {agyOAuthClient}, "redirect_uri": {"https://antigravity.google/oauth-callback"},
		"response_type": {"code"}, "scope": {strings.Join(agyOAuthScopes, " ")},
	}
	testAgyProfileLogin := "https://accounts.google.com/o/oauth2/auth?" + query.Encode()
	if got := agyLoginBrowserURL([]byte("Open " + testAgyProfileLogin)); got != testAgyProfileLogin {
		t.Fatalf("expected Google authorization URL, got %q", got)
	}
	for _, link := range []string{
		strings.Replace(testAgyProfileLogin, "accounts.google.com", "accounts.google.com.example", 1),
		strings.Replace(testAgyProfileLogin, "antigravity.google", "example.test", 1),
		strings.Replace(testAgyProfileLogin, agyOAuthClient, "unrecognized-client", 1),
		testAgyProfileLogin + "&redirect_uri=https://example.test",
		testAgyProfileLogin + "&response_type=token",
		testAgyProfileLogin + "&scope=unexpected",
		testAgyProfileLogin + "#anything",
	} {
		if agyLoginBrowserURL([]byte(link)) != "" {
			t.Fatalf("accepted invalid authorization URL %q", link)
		}
	}
}

func TestAgyProfileAccountListForkAndUsageUseTheBoundHome(t *testing.T) {
	_, home := makeProfileHome(t)
	cwd := realPathOf(t.TempDir())
	bin := t.TempDir()
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	t.Setenv("GEMINI_API_KEY", "ambient-fixture")
	t.Setenv("ANTIGRAVITY_LS_CSRF_TOKEN", "ambient-fixture")
	script := fmt.Sprintf(`#!/bin/sh
[ "$HOME" = %q ] || exit 2
[ -z "$GEMINI_API_KEY" ] && [ -z "$ANTIGRAVITY_LS_CSRF_TOKEN" ] || exit 3
if [ "$*" = 'usage --json' ]; then
  echo '{"groups":[{"name":"Profile quota","weekly":{"remaining_fraction":0.5}}]}'
  exit 0
fi
[ "$*" = 'acp --gemini-dir .gemini --app-data-dir antigravity-cli' ] || exit 4
IFS= read -r init
echo '{"jsonrpc":"2.0","id":"cockpit-1","result":{"protocolVersion":1,"agentInfo":{"name":"agy","version":"1.6.7"},"agentCapabilities":{"sessionCapabilities":{"list":{},"fork":{}}}}}'
IFS= read -r request
case "$request" in
  *session/fork*)
    echo '{"jsonrpc":"2.0","id":"cockpit-2","result":{"sessionId":%q}}'
    ;;
  *session/list*)
    if [ -f "$HOME/list-malformed" ]; then
      echo '{"jsonrpc":"2.0","id":"cockpit-2","result":{}}'
    elif [ -f "$HOME/signed-in" ]; then
      echo '{"jsonrpc":"2.0","id":"cockpit-2","result":{"sessions":[{"sessionId":"11111111-2222-3333-4444-555555555555","cwd":%q,"title":"Scoped Antigravity"}]}}'
    else
      echo '{"jsonrpc":"2.0","id":"cockpit-2","error":{"code":-32000,"message":"Not authenticated"}}'
    fi
    ;;
  *) exit 5 ;;
esac
while read -r unused; do :; done
`, home, testAgyFork, cwd)
	if err := os.WriteFile(filepath.Join(bin, "agy"), []byte(script), 0o700); err != nil {
		t.Fatal(err)
	}
	binding, err := inspectLaunchProfileHome(home)
	if err != nil {
		t.Fatal(err)
	}
	if ready, err := agyProfileAccountReady(binding); err != nil || ready {
		t.Fatalf("signed-out readiness = %v, %v", ready, err)
	}
	if err := os.WriteFile(filepath.Join(home, "signed-in"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if ready, err := agyProfileAccountReady(binding); err != nil || !ready {
		t.Fatalf("signed-in readiness = %v, %v", ready, err)
	}
	raw, _ := json.Marshal(launchProfileThreadsRequest{Profile: binding, Cwd: cwd, Harness: "agy"})
	var out, stderr bytes.Buffer
	if code := runAgentProfileThreads(nil, bytes.NewReader(raw), &out, &stderr); code != 0 ||
		!strings.Contains(out.String(), "Scoped Antigravity") {
		t.Fatalf("scoped list failed: %d %s %s", code, out.String(), stderr.String())
	}

	out.Reset()
	raw, _ = json.Marshal(map[string]any{
		"profile": binding, "cwd": cwd, "sessionId": "11111111-2222-3333-4444-555555555555",
	})
	if code := runAgentProfileAgyFork(nil, bytes.NewReader(raw), &out, &stderr); code != 0 ||
		!strings.Contains(out.String(), testAgyFork) {
		t.Fatalf("scoped fork failed: %d %s %s", code, out.String(), stderr.String())
	}

	out.Reset()
	raw, _ = json.Marshal(binding)
	if code := runAgentProfileAgyUsage(nil, bytes.NewReader(raw), &out, &stderr); code != 0 ||
		!strings.Contains(out.String(), "Profile quota") {
		t.Fatalf("scoped usage failed: %d %s %s", code, out.String(), stderr.String())
	}
	if err := os.WriteFile(filepath.Join(home, "list-malformed"), nil, 0o600); err != nil {
		t.Fatal(err)
	}
	if ready, err := agyProfileAccountReady(binding); err == nil || ready {
		t.Fatalf("missing session list readiness = %v, %v", ready, err)
	}
}
