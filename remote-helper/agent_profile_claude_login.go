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
	"regexp"
	"syscall"
	"time"
)

var profileLoginURL = regexp.MustCompile(`https://[^[:space:][:cntrl:]]+`)
var profilePasteCode = regexp.MustCompile(`^[A-Za-z0-9_.#~+/=-]+$`)

func claudeLoginBrowserURL(line []byte) string {
	for _, word := range profileLoginURL.FindAll(line, -1) {
		if len(word) > 4096 {
			continue
		}
		u, err := url.Parse(string(word))
		if err == nil && u.Scheme == "https" && u.Host == "claude.ai" && u.User == nil &&
			u.EscapedPath() == "/oauth/authorize" && u.RawQuery != "" && u.Fragment == "" {
			return string(word)
		}
	}
	return ""
}

// Claude's CLI accepts the browser's one-time code through a terminal. The PTY
// is private to this helper command and never enters the mux history.
func runAgentProfileClaudeLogin(args []string, in io.Reader, out, stderr io.Writer) int {
	return runProfilePasteLogin(pasteProfileLogin{
		command: "agent-profile-claude-login", harness: "claude", stateDir: ".claude",
		argv: []string{"auth", "login", "--claudeai"}, env: claudeProfileEnv,
		link: claudeLoginBrowserURL, ready: readClaudeProfileSubscription,
	}, args, in, out, stderr)
}

type pasteProfileLogin struct {
	command, harness, stateDir string
	argv                       []string
	env                        func(launchProfileHome, []string) ([]string, error)
	link                       func([]byte) string
	ready                      func(context.Context, launchProfileHome, []string) (bool, error)
}

func runProfilePasteLogin(login pasteProfileLogin, args []string, in io.Reader, out, stderr io.Writer) int {
	fail := func(message string, code int) int {
		fmt.Fprintln(stderr, login.command+":", message)
		return code
	}
	parent, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGHUP, os.Interrupt)
	defer stop()
	reader := bufio.NewReaderSize(in, 16<<10)
	profile, err := readProfileLoginStart(parent, reader)
	if len(args) != 0 || err != nil {
		return fail("invalid request", 2)
	}
	env, err := login.env(profile, os.Environ())
	if err != nil {
		return fail(err.Error(), 2)
	}
	configDir := filepath.Join(profile.Home, login.stateDir)
	state, err := os.Lstat(configDir)
	if err != nil || !state.IsDir() {
		return fail("profile state is unavailable", 2)
	}
	lock, err := lockProfileCredentials(configDir, syscall.LOCK_EX)
	if err != nil {
		return fail(err.Error(), 1)
	}
	defer lock.Close()
	checkHome := func() bool {
		current, err := os.Lstat(configDir)
		return err == nil && os.SameFile(state, current) && verifyLaunchProfileHome(profile) == nil
	}
	bin, _, err := harnessBinary(login.harness)
	if err != nil || !checkHome() {
		return fail("could not start subscription sign-in", 1)
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Minute)
	defer cancel()
	terminal, done, err := startProfileLoginTerminal(ctx, bin, profile.Home, env, login.argv...)
	if err != nil {
		return fail("could not start subscription sign-in", 1)
	}
	defer terminal.Close()
	defer func() {
		cancel()
		<-done
	}()

	challenge := make(chan string, 1)
	go func(links chan<- string) {
		defer close(links)
		lines := bufio.NewScanner(terminal)
		lines.Buffer(make([]byte, 4096), 16<<10)
		for lines.Scan() {
			if link := login.link(lines.Bytes()); link != "" {
				links <- link
				break
			}
		}
		// Always drain the terminal so it cannot stall on its unforwarded output.
		_, _ = io.Copy(io.Discard, terminal)
	}(challenge)

	codes := make(chan []byte, 1)
	go func() {
		defer cancel()
		line, err := reader.ReadSlice('\n')
		var reply struct {
			Code string `json:"code"`
		}
		if err != nil || readLaunchProfileRequest(bytes.NewReader(line), &reply) != nil ||
			len(reply.Code) < 4 || len(reply.Code) > 2048 || !profilePasteCode.MatchString(reply.Code) {
			return
		}
		codes <- []byte(reply.Code + "\n")
		// Closing the app's channel cancels a pending exchange; a second code is refused.
		_, _ = reader.ReadByte()
	}()
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	var pending bool
	for {
		select {
		case <-ctx.Done():
			return fail("sign-in expired or was cancelled", 1)
		case <-ticker.C:
			if !checkHome() {
				return fail("the selected profile home changed during sign-in", 1)
			}
		case link, open := <-challenge:
			if !open || !checkHome() || ctx.Err() != nil {
				return fail("the harness did not provide a subscription sign-in link", 1)
			}
			challenge = nil
			pending = true
			printJSON(out, map[string]string{"state": "pending", "url": link})
		case code := <-codes:
			if !pending || !checkHome() || ctx.Err() != nil {
				return fail("the sign-in code was not expected", 1)
			}
			codes = nil
			if _, err := terminal.Write(code); err != nil {
				return fail("the harness could not receive the sign-in code", 1)
			}
		case err := <-done:
			if err != nil || !pending || !checkHome() || ctx.Err() != nil {
				return fail("the harness could not complete subscription sign-in", 1)
			}
			ready, err := login.ready(ctx, profile, env)
			if err != nil || !ready || !checkHome() || ctx.Err() != nil {
				return fail("the harness did not save a subscription login in the selected profile", 1)
			}
			if err := lock.Close(); err != nil {
				return fail("could not release the profile account lock", 1)
			}
			printJSON(out, map[string]string{"state": "complete"})
			return 0
		}
	}
}
