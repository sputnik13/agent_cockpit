package main

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestClaudeProfileLoginUsesASeparateTerminalAndVerifiesTheSavedSubscription(t *testing.T) {
	for _, submit := range []bool{false, true} {
		name := "cancel"
		if submit {
			name = "submit"
		}
		t.Run(name, func(t *testing.T) {
			_, home := makeProfileHome(t)
			bin := t.TempDir()
			t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
			t.Setenv("ANTHROPIC_API_KEY", "host-fixture")
			const script = `#!/bin/sh
[ "$CLAUDE_CONFIG_DIR" = "$HOME/.claude" ] || exit 2
[ -z "$ANTHROPIC_API_KEY" ] || exit 3
if [ "$*" = 'auth status --json' ]; then
  [ -f "$CLAUDE_CONFIG_DIR/subscription-fixture" ] || exit 4
  printf '{"loggedIn":true,"authMethod":"claude.ai","configDirectory":"%s","email":"private-fixture"}\n' "$CLAUDE_CONFIG_DIR"
  exit 0
fi
[ "$*" = 'auth login --claudeai' ] && [ -t 0 ] && [ -t 1 ] || exit 5
echo 'private-fixture https://unexpected.test/oauth/authorize?do-not-forward'
echo 'https://claude.ai/oauth/authorize?fixture-challenge'
IFS= read -r one_time_code
[ "$one_time_code" = 'fixture#one-time' ] || exit 6
touch "$CLAUDE_CONFIG_DIR/subscription-fixture"
`
			if err := os.WriteFile(filepath.Join(bin, "claude"), []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			binding, err := inspectLaunchProfileHome(home)
			if err != nil {
				t.Fatal(err)
			}
			in, request := io.Pipe()
			defer request.Close()
			defer in.Close()
			output, out := io.Pipe()
			defer output.Close()
			finished := make(chan int, 1)
			go func() {
				finished <- runAgentProfileClaudeLogin(nil, in, out, io.Discard)
				_ = out.Close()
			}()
			go func() { _ = json.NewEncoder(request).Encode(binding) }()
			lines := make(chan string, 3)
			go func() {
				reader := bufio.NewScanner(output)
				for reader.Scan() {
					lines <- reader.Text()
				}
				close(lines)
			}()
			select {
			case got := <-lines:
				if got != `{"state":"pending","url":"https://claude.ai/oauth/authorize?fixture-challenge"}` {
					t.Fatalf("unexpected challenge: %q", got)
				}
			case <-time.After(4 * time.Second):
				t.Fatal("Claude did not issue a sign-in challenge")
			}
			configDir := filepath.Join(home, ".claude")
			if active, err := lockProfileCredentials(configDir, syscall.LOCK_SH); err == nil {
				active.Close()
				t.Fatal("a Claude broker could open the profile during sign-in")
			}
			if submit {
				go func() { _, _ = io.WriteString(request, "{\"code\":\"fixture#one-time\"}\n") }()
				select {
				case got := <-lines:
					if got != `{"state":"complete"}` {
						t.Fatalf("unexpected completion: %q", got)
					}
				case <-time.After(4 * time.Second):
					t.Fatal("Claude did not complete the exchange")
				}
			} else {
				_ = request.Close()
			}
			select {
			case code := <-finished:
				if (code == 0) != submit {
					t.Fatalf("unexpected sign-in exit status: %d", code)
				}
			case <-time.After(4 * time.Second):
				t.Fatal("Claude sign-in did not terminate")
			}
			for line := range lines {
				t.Errorf("unexpected sign-in output: %s", line)
			}
			if submit {
				ready, err := claudeProfileSubscriptionReady(binding)
				if err != nil || !ready {
					t.Fatalf("a fresh account probe did not confirm the stored login: %v", err)
				}
			} else if _, err := os.Stat(filepath.Join(configDir, "subscription-fixture")); !os.IsNotExist(err) {
				t.Fatal("closing the channel should leave the test home signed out")
			}
		})
	}
}

func TestClaudeProfileLoginOnlyAcceptsTheSubscriptionAuthorizationURL(t *testing.T) {
	for _, url := range []string{
		"https://claude.ai.example/oauth/authorize?challenge",
		"https://other@claude.ai/oauth/authorize?challenge",
		"https://claude.ai:443/oauth/authorize?challenge",
		"https://claude.ai/oauth/authorize",
		"https://claude.ai/oauth/authorize?challenge#fragment",
		"https://claude.ai/oauth/other?challenge",
		"https://claude.ai/oauth/%61uthorize?challenge",
	} {
		if got := claudeLoginBrowserURL([]byte(url)); got != "" {
			t.Errorf("accepted %q", got)
		}
	}
	const valid = "https://claude.ai/oauth/authorize?fixture"
	if got := claudeLoginBrowserURL([]byte(strings.Join([]string{"Open", valid, "in your browser"}, " "))); got != valid {
		t.Fatalf("did not recognize the Claude URL: %q", got)
	}
}
