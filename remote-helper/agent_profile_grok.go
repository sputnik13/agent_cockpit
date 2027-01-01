package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

func grokProfileEnv(profile launchProfileHome, base []string) ([]string, error) {
	env, err := launchProfileEnv(profile, base, ".grok", ".grok/agent-host", ".grok/sessions", ".grok/runtime", ".grok/logs", ".cursor")
	if err != nil {
		return nil, err
	}
	home := filepath.Join(profile.Home, ".grok")
	if err := ensureProfileStateDir(home); err != nil {
		return nil, err
	}
	for _, name := range []string{".grok/auth.json", ".cursor/auth.json", ".cursor/cli-config.json"} {
		st, err := os.Lstat(filepath.Join(profile.Home, name))
		if !os.IsNotExist(err) && (err != nil || ownRegularFile(st) != nil ||
			st.Mode().Perm()&0o022 != 0 || st.Sys().(*syscall.Stat_t).Nlink != 1) {
			return nil, errors.New("unsafe Grok account state in profile home")
		}
	}
	return grokEnv(append(env, "GROK_HOME="+home)), nil
}

func grokProfileThreads(profile launchProfileHome, cwd string, dirs []string) ([]threadInfo, error) {
	env, err := grokProfileEnv(profile, os.Environ())
	if err != nil {
		return nil, err
	}
	lock, err := lockProfileCredentials(filepath.Join(profile.Home, ".grok"), syscall.LOCK_SH)
	if err != nil {
		return nil, err
	}
	defer lock.Close()
	bin, err := profiledGrokBinary(context.Background(), profile.Home, env)
	if err != nil {
		return nil, err
	}
	h := grokOneShotHarness
	h.find = func() (string, error) { return bin, nil }
	h.argv = grokProfileArgv()
	h.env = func([]string) []string { return env }
	return grokThreadsWithHarness(h, cwd, dirs)
}

func grokProfileAccountReady(profile launchProfileHome) (bool, error) {
	env, err := grokProfileEnv(profile, os.Environ())
	if err != nil {
		return false, err
	}
	lock, err := lockProfileCredentials(filepath.Join(profile.Home, ".grok"), syscall.LOCK_SH)
	if err != nil {
		return false, err
	}
	defer lock.Close()
	ctx := context.Background()
	bin, err := profiledGrokBinary(ctx, profile.Home, env)
	if err != nil {
		return false, err
	}
	return readGrokProfileAccount(ctx, bin, profile, env)
}

// Only the unified 2.x CLI can interpret all profile commands as subcommands.
// Probe the harmless version flag before handing it any positional words.
func profiledGrokBinary(parent context.Context, dir string, env []string) (string, error) {
	_, real, err := harnessBinary("grok")
	if err != nil {
		return "", err
	}
	if err := checkGrokProfileVersion(parent, real, dir, env); err != nil {
		return "", err
	}
	return real, nil
}

func checkGrokProfileVersion(parent context.Context, bin, dir string, env []string) error {
	ctx, cancel := context.WithTimeout(parent, 3*time.Second)
	defer cancel()
	cmd := grokProfileCommand(ctx, bin, dir, env, "--version")
	buf := limitedBuffer{max: 4096}
	cmd.Stdout = &buf
	if err := cmd.Run(); err != nil || buf.over {
		return errors.New("could not read the Grok Build version")
	}
	line, _, _ := strings.Cut(strings.TrimSpace(buf.b.String()), "\n")
	version, ok := parsePiVersion(strings.TrimPrefix(line, "grok "))
	if !ok || !strings.HasSuffix(strings.TrimSpace(line), "[unified]") || !piVersionAtLeast(version, grokMinVersion) {
		return errors.New("named profiles require the unified Grok Build CLI 2.0.31 or newer")
	}
	return nil
}

func grokProfileCommand(ctx context.Context, bin, dir string, env []string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir, cmd.Env = dir, env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = time.Second
	return cmd
}

func readGrokProfileAccount(parent context.Context, bin string, profile launchProfileHome, env []string) (bool, error) {
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	cmd := grokProfileCommand(ctx, bin, profile.Home, env, "whoami", "--format", "json")
	buf := limitedBuffer{max: 64 << 10}
	cmd.Stdout = &buf
	var result struct {
		IsAuthenticated *bool `json:"isAuthenticated"`
	}
	if err := cmd.Run(); err != nil || buf.over || json.Unmarshal(buf.b.Bytes(), &result) != nil || result.IsAuthenticated == nil {
		return false, errors.New("invalid Grok account status")
	}
	return *result.IsAuthenticated, verifyLaunchProfileHome(profile)
}

func grokBrowserChallenge(line []byte) string {
	for _, word := range profileLoginURL.FindAll(line, -1) {
		if len(word) > 4096 {
			continue
		}
		u, err := url.Parse(string(word))
		if err != nil || u.Scheme != "https" || u.Host != "cursor.com" || u.User != nil ||
			u.EscapedPath() != "/api/auth/login" || u.Fragment != "" {
			continue
		}
		query, err := url.ParseQuery(u.RawQuery)
		if err != nil || len(query["redirect_uri"]) != 1 || len(query["force_authkit"]) > 1 ||
			len(query) != 1+len(query["force_authkit"]) {
			continue
		}
		redirect, err := url.Parse(query.Get("redirect_uri"))
		if err != nil || redirect.Scheme != "" || redirect.Host != "" || redirect.User != nil ||
			redirect.EscapedPath() != "/loginDeepControl" || redirect.Fragment != "" {
			continue
		}
		target, err := url.ParseQuery(redirect.RawQuery)
		if err == nil && validGrokRedirect(target) {
			return string(word)
		}
	}
	return ""
}

func validGrokRedirect(query url.Values) bool {
	for name, values := range query {
		switch name {
		case "challenge", "mode", "redirectTarget", "signInStarted", "supportsSelectedTeamLogin", "surface", "uuid":
			if len(values) != 1 {
				return false
			}
		default:
			return false
		}
	}
	return query.Get("redirectTarget") == "cli"
}

func runAgentProfileGrokLogin(args []string, in io.Reader, out, stderr io.Writer) int {
	const command = "agent-profile-grok-login"
	fail := func(message string, code int) int {
		fmt.Fprintln(stderr, command+":", message)
		return code
	}
	parent, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGHUP, os.Interrupt)
	defer stop()
	reader := bufio.NewReaderSize(in, 16<<10)
	profile, err := readProfileLoginStart(parent, reader)
	if len(args) != 0 || err != nil {
		return fail("invalid request", 2)
	}
	env, err := grokProfileEnv(profile, os.Environ())
	if err != nil {
		return fail(err.Error(), 2)
	}
	stateDir := filepath.Join(profile.Home, ".grok")
	state, err := os.Lstat(stateDir)
	if err != nil || !state.IsDir() {
		return fail("profile state is unavailable", 2)
	}
	lock, err := lockProfileCredentials(stateDir, syscall.LOCK_EX)
	if err != nil {
		return fail(err.Error(), 1)
	}
	defer lock.Close()
	checkHome := func() bool {
		current, err := os.Lstat(stateDir)
		return err == nil && os.SameFile(state, current) && verifyLaunchProfileHome(profile) == nil
	}
	bin, err := profiledGrokBinary(parent, profile.Home, env)
	if err != nil || !checkHome() {
		return fail("could not start Grok sign-in", 1)
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Minute)
	defer cancel()
	terminal, done, err := startProfileLoginTerminal(ctx, bin, profile.Home, env, "login", "--device-auth")
	if err != nil {
		return fail("could not start Grok sign-in", 1)
	}
	defer terminal.Close()
	defer func() {
		cancel()
		<-done
	}()
	go func() {
		_, _ = reader.ReadByte()
		cancel()
	}()
	links := make(chan string, 1)
	go func(challenge chan<- string) {
		defer close(challenge)
		lines := bufio.NewScanner(terminal)
		lines.Buffer(make([]byte, 4096), 16<<10)
		for lines.Scan() {
			if link := grokBrowserChallenge(lines.Bytes()); link != "" {
				challenge <- link
				break
			}
		}
		_, _ = io.Copy(io.Discard, terminal)
	}(links)
	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	pending := false
	for {
		select {
		case <-ctx.Done():
			return fail("sign-in expired or was cancelled", 1)
		case <-ticker.C:
			if !checkHome() {
				return fail("the selected profile home changed during sign-in", 1)
			}
		case link, open := <-links:
			if !open || !checkHome() || ctx.Err() != nil {
				return fail("Grok did not provide a supported sign-in link", 1)
			}
			links = nil
			pending = true
			printJSON(out, map[string]string{"state": "pending", "url": link})
		case err := <-done:
			if err != nil || !pending || !checkHome() || ctx.Err() != nil {
				return fail("Grok could not complete browser sign-in", 1)
			}
			ready, err := readGrokProfileAccount(ctx, bin, profile, env)
			if err != nil || !ready || !checkHome() || ctx.Err() != nil {
				return fail("Grok did not save a login in the selected profile", 1)
			}
			if err := lock.Close(); err != nil {
				return fail("could not release the profile account lock", 1)
			}
			printJSON(out, map[string]string{"state": "complete"})
			return 0
		}
	}
}
