package main

import (
	"bufio"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestClaudeProfileTerminalRunsTheInteractiveCLIWithScopedInput(t *testing.T) {
	for _, finish := range []bool{true, false} {
		name := "cancel"
		if finish {
			name = "sign in and exit"
		}
		t.Run(name, func(t *testing.T) {
			_, home := makeProfileHome(t)
			bin := t.TempDir()
			t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
			t.Setenv("ANTHROPIC_API_KEY", "host-fixture")
			const script = `#!/bin/sh
[ "$CLAUDE_CONFIG_DIR" = "$HOME/.claude" ] && [ -z "$ANTHROPIC_API_KEY" ] || exit 2
if [ "$*" = 'auth status --json' ]; then
  [ -f "$CLAUDE_CONFIG_DIR/profile-login-fixture" ] || exit 3
  printf '{"loggedIn":true,"authMethod":"claude.ai","configDirectory":"%s"}\n' "$CLAUDE_CONFIG_DIR"
  exit 0
fi
[ "$*" = '--permission-mode plan' ] && [ "$TERM" = xterm-256color ] && [ -t 0 ] && [ -t 1 ] || exit 4
echo 'https://claude.ai/oauth/authorize?fixture'
IFS= read -r command
[ "$command" = /login ] || exit 5
touch "$CLAUDE_CONFIG_DIR/profile-login-fixture"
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
				finished <- runAgentProfileClaudeTerminal(nil, in, out, io.Discard)
				_ = out.Close()
			}()
			go func() { _ = json.NewEncoder(request).Encode(binding) }()
			lines := make(chan string, 8)
			go func() {
				reader := bufio.NewScanner(output)
				for reader.Scan() {
					lines <- reader.Text()
				}
				close(lines)
			}()
			next := func() string {
				select {
				case line := <-lines:
					return line
				case <-time.After(4 * time.Second):
					t.Fatal("the sign-in terminal did not answer")
					return ""
				}
			}
			if got := next(); got != `{"state":"terminal"}` {
				t.Fatalf("expected a ready terminal, got %s", got)
			}
			var frame struct {
				State string
				Data  []byte
			}
			if err := json.Unmarshal([]byte(next()), &frame); err != nil || frame.State != "output" || len(frame.Data) == 0 {
				t.Fatalf("expected raw PTY output, got %#v (%v)", frame, err)
			}
			if got := next(); got != `{"state":"browser","url":"https://claude.ai/oauth/authorize?fixture"}` {
				t.Fatalf("unexpected sign-in link: %s", got)
			}
			if other, err := lockProfileCredentials(filepath.Join(home, ".claude"), syscall.LOCK_SH); err == nil {
				other.Close()
				t.Fatal("the profile account can open while Claude sign-in owns it")
			}
			if finish {
				go func() {
					encoder := json.NewEncoder(request)
					_ = encoder.Encode(profileTerminalInput{Cols: 90, Rows: 26})
					_ = encoder.Encode(profileTerminalInput{Data: "/login\r"})
				}()
				for got := next(); got != `{"state":"complete"}`; got = next() {
					if got == "" {
						t.Fatal("the terminal ended before verifying login")
					}
				}
			} else {
				_ = request.Close()
			}
			select {
			case code := <-finished:
				if (code == 0) != finish {
					t.Fatalf("unexpected exit status %d", code)
				}
			case <-time.After(4 * time.Second):
				t.Fatal("the sign-in terminal did not stop")
			}
			ready, _ := claudeProfileSubscriptionReady(binding)
			if ready != finish {
				t.Fatalf("expected subscription readiness %v, got %v", finish, ready)
			}
		})
	}
}
