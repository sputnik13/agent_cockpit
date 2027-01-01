package main

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"

	"github.com/creack/pty"
)

type profileTerminalInput struct {
	Data string `json:"data,omitempty"`
	Cols uint16 `json:"cols,omitempty"`
	Rows uint16 `json:"rows,omitempty"`
}

func applyProfileTerminalInput(terminal *os.File, input profileTerminalInput) error {
	if input.Data != "" && len(input.Data) <= 4096 && input.Cols == 0 && input.Rows == 0 {
		_, err := terminal.WriteString(input.Data)
		return err
	}
	if input.Data == "" && input.Cols >= 10 && input.Cols <= 300 && input.Rows >= 4 && input.Rows <= 160 {
		return pty.Setsize(terminal, &pty.Winsize{Rows: input.Rows, Cols: input.Cols})
	}
	return fmt.Errorf("invalid terminal input")
}

type profileTerminalConfig struct {
	stateDir string
	argv     []string
	env      func(launchProfileHome, []string) ([]string, error)
	link     func([]byte) string
}

func chatGPTTerminalLink(line []byte) string {
	for _, word := range profileLoginURL.FindAll(line, -1) {
		if len(word) > 4096 {
			continue
		}
		u, err := url.Parse(string(word))
		if err == nil && u.Scheme == "https" && u.Host == "auth.openai.com" && u.User == nil && u.Fragment == "" &&
			((u.EscapedPath() == "/oauth/authorize" && u.RawQuery != "") || (u.EscapedPath() == "/codex/device" && u.RawQuery == "")) {
			return string(word)
		}
	}
	return ""
}

func profileTerminalFor(harness string, profile launchProfileHome) (profileTerminalConfig, bool) {
	switch harness {
	case "claude":
		return profileTerminalConfig{".claude", []string{"--permission-mode", "plan"}, claudeProfileEnv, claudeLoginBrowserURL}, true
	case "codex":
		args := append(codexProfileConfigArgs(filepath.Join(profile.Home, ".codex")), "--sandbox", "read-only")
		return profileTerminalConfig{".codex", args, codexProfileEnv, chatGPTTerminalLink}, true
	case "pi":
		env := func(p launchProfileHome, base []string) ([]string, error) { return piProfileEnv(p, base, "") }
		return profileTerminalConfig{piProfileAgentDir, []string{"--no-session"}, env, chatGPTTerminalLink}, true
	case "grok":
		return profileTerminalConfig{".grok", []string{"login"}, grokProfileEnv, grokBrowserChallenge}, true
	case "agy":
		return profileTerminalConfig{agyProfileData, append(agyProfileArgs(), "--login"), agyProfileEnv, agyLoginBrowserURL}, true
	default:
		return profileTerminalConfig{}, false
	}
}

func runAgentProfileClaudeTerminal(args []string, in io.Reader, out, stderr io.Writer) int {
	if len(args) != 0 {
		return 2
	}
	return runAgentProfileTerminal([]string{"claude"}, in, out, stderr)
}

// Runs the chosen tool's terminal sign-in in a private PTY outside the mux.
func runAgentProfileTerminal(args []string, in io.Reader, out, stderr io.Writer) int {
	fail := func(message string) int {
		fmt.Fprintln(stderr, "agent-profile-terminal:", message)
		return 1
	}
	parent, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGHUP, os.Interrupt)
	defer stop()
	reader := bufio.NewReaderSize(in, 32<<10)
	profile, err := readProfileLoginStart(parent, reader)
	if len(args) != 1 || err != nil {
		return fail("invalid terminal request")
	}
	harness := args[0]
	config, ok := profileTerminalFor(harness, profile)
	if !ok {
		return fail("unsupported sign-in terminal harness")
	}
	env, err := config.env(profile, os.Environ())
	if err != nil {
		return fail(err.Error())
	}
	configDir := filepath.Join(profile.Home, config.stateDir)
	state, err := os.Lstat(configDir)
	if err != nil || !state.IsDir() {
		return fail("profile state is unavailable")
	}
	lock, err := lockProfileCredentials(configDir, syscall.LOCK_EX)
	if err != nil {
		return fail(err.Error())
	}
	defer lock.Close()
	current := func() bool {
		info, err := os.Lstat(configDir)
		return err == nil && os.SameFile(state, info) && verifyLaunchProfileHome(profile) == nil
	}
	bin, _, err := harnessBinary(harness)
	if harness == "grok" && err == nil {
		bin, err = profiledGrokBinary(parent, profile.Home, env)
	}
	if err != nil || !current() {
		return fail("could not start the sign-in terminal")
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Minute)
	defer cancel()
	tuiEnv := append(append([]string(nil), env...), "TERM=xterm-256color", "BROWSER=/usr/bin/false")
	terminal, done, err := startProfilePTY(ctx, bin, profile.Home, tuiEnv, &pty.Winsize{Rows: 24, Cols: 80},
		config.argv...)
	if err != nil {
		return fail("could not start the sign-in terminal")
	}
	defer func() {
		cancel()
		terminal.Close()
		<-done
	}()
	printJSON(out, map[string]string{"state": "terminal"})
	go func() {
		defer cancel()
		for {
			line, err := reader.ReadSlice('\n')
			var input profileTerminalInput
			if err != nil || readLaunchProfileRequest(bytes.NewReader(line), &input) != nil || !current() || ctx.Err() != nil {
				return
			}
			if err := applyProfileTerminalInput(terminal, input); err != nil {
				return
			}
		}
	}()

	output := make(chan []byte, 8)
	go func() {
		defer close(output)
		buf := make([]byte, 4096)
		for {
			n, err := terminal.Read(buf)
			if n > 0 {
				select {
				case output <- bytes.Clone(buf[:n]):
				case <-ctx.Done():
					return
				}
			}
			if err != nil {
				return
			}
		}
	}()

	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	var latestLink string
	var fragment []byte
	for output != nil {
		select {
		case <-ctx.Done():
			return fail("the sign-in terminal expired or was closed")
		case <-ticker.C:
			if !current() {
				return fail("the selected profile home changed during sign-in")
			}
		case chunk, ok := <-output:
			if !ok {
				output = nil
				continue
			}
			printJSON(out, map[string]any{"state": "output", "data": chunk})
			fragment = append(fragment, chunk...)
			if boundary := bytes.LastIndexAny(fragment, "\r\n\x1b\a"); boundary >= 0 {
				if link := config.link(fragment[:boundary]); link != "" && latestLink != link {
					latestLink = link
					printJSON(out, map[string]string{"state": "browser", "url": link})
				}
				fragment = append(fragment[:0], fragment[boundary+1:]...)
			}
			if len(fragment) > 8192 {
				fragment = fragment[:0]
			}
		}
	}
	select {
	case <-ctx.Done():
		return fail("the sign-in terminal expired or was closed")
	case err := <-done:
		if err != nil || !current() {
			return fail("the sign-in terminal did not exit successfully")
		}
	}
	// Keep the legacy Claude command's readiness contract. Main verifies all
	// terminal sign-ins again after the helper releases the account lock.
	if harness == "claude" {
		ready, err := readClaudeProfileSubscription(ctx, profile, env)
		if err != nil || !ready || !current() {
			return fail("Claude did not save a subscription login in the selected profile")
		}
	}
	if err := lock.Close(); err != nil {
		return fail("could not release the profile account lock")
	}
	printJSON(out, map[string]string{"state": "complete"})
	return 0
}
