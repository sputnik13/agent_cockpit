package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

const piChatGPTProvider = "openai-codex"

func piProfileChatGPTReady(profile launchProfileHome) (bool, error) {
	env, err := piProfileEnv(profile, os.Environ(), "")
	if err != nil {
		return false, err
	}
	lock, err := lockProfileCredentials(filepath.Join(profile.Home, piProfileAgentDir), syscall.LOCK_SH)
	if err != nil {
		return false, err
	}
	defer lock.Close()
	return readPiProfileChatGPT(context.Background(), profile, env)
}

func readPiProfileChatGPT(parent context.Context, profile launchProfileHome, env []string) (bool, error) {
	bin, _, err := harnessBinary("pi")
	if err != nil {
		return false, err
	}
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "auth", "check", "--provider", piChatGPTProvider, "--json")
	cmd.Dir, cmd.Env = profile.Home, env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = time.Second
	buf := limitedBuffer{max: 64 << 10}
	cmd.Stdout = &buf
	err = cmd.Run()
	var status struct {
		Status   string `json:"status"`
		Provider string `json:"provider"`
		AuthType string `json:"authType"`
	}
	var exit *exec.ExitError
	signedOut := errors.As(err, &exit) && exit.ExitCode() == 1
	if ctx.Err() != nil || (err != nil && !signedOut) || buf.over ||
		json.Unmarshal(buf.b.Bytes(), &status) != nil || status.Provider != piChatGPTProvider ||
		(signedOut && status.Status != "not_ready") || (!signedOut && status.Status != "ready") {
		return false, errors.New("invalid Pi authentication status")
	}
	return status.Status == "ready" && status.AuthType == "oauth", verifyLaunchProfileHome(profile)
}

func piDeviceChallenge(terminal io.Reader, challenge chan<- string) {
	defer close(challenge)
	lines := bufio.NewScanner(terminal)
	lines.Buffer(make([]byte, 4096), 16<<10)
	for lines.Scan() {
		code, ok := strings.CutPrefix(strings.TrimSpace(lines.Text()), "Open "+codexDeviceURL+" and enter code: ")
		if ok && codexDeviceCode.MatchString(code) {
			challenge <- code
			break
		}
	}
	_, _ = io.Copy(io.Discard, terminal)
}

func runAgentProfilePiLogin(args []string, in io.Reader, out, stderr io.Writer) int {
	const command = "agent-profile-pi-login"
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
	env, err := piProfileEnv(profile, os.Environ(), "")
	if err != nil {
		return fail(err.Error(), 2)
	}
	stateDir := filepath.Join(profile.Home, piProfileAgentDir)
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
	bin, _, err := harnessBinary("pi")
	if err != nil || !checkHome() {
		return fail("could not start Pi device sign-in", 1)
	}
	ctx, cancel := context.WithTimeout(parent, 15*time.Minute)
	defer cancel()
	terminal, done, err := startProfileLoginTerminal(ctx, bin, profile.Home, env, "auth", "login", piChatGPTProvider, "--no-browser")
	if err != nil {
		return fail("could not start Pi device sign-in", 1)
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
	codes := make(chan string, 1)
	go piDeviceChallenge(terminal, codes)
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
		case code, open := <-codes:
			if !open || !checkHome() || ctx.Err() != nil {
				return fail("Pi did not provide a ChatGPT device code", 1)
			}
			codes = nil
			pending = true
			printJSON(out, map[string]string{"state": "pending", "code": code})
		case err := <-done:
			if err != nil || !pending || !checkHome() || ctx.Err() != nil {
				return fail("Pi could not complete ChatGPT device sign-in", 1)
			}
			ready, err := readPiProfileChatGPT(ctx, profile, env)
			if err != nil || !ready || !checkHome() || ctx.Err() != nil {
				return fail("Pi did not save a ChatGPT login in the selected profile", 1)
			}
			if err := lock.Close(); err != nil {
				return fail("could not release the profile account lock", 1)
			}
			printJSON(out, map[string]string{"state": "complete"})
			return 0
		}
	}
}
