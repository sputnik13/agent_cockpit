package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"regexp"
	"syscall"
	"time"

	"github.com/creack/pty"
)

const codexDeviceURL = "https://auth.openai.com/codex/device"

var codexDeviceCode = regexp.MustCompile(`^[A-Z0-9-]{5,32}$`)

// Writers own the sign-in lock exclusively. Every named broker and short
// account probe shares it for the lifetime of its process.
func lockProfileCredentials(stateHome string, mode int) (*os.File, error) {
	lock, err := os.OpenFile(filepath.Join(stateHome, ".cockpit-login.lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0o600)
	if err != nil {
		return nil, errors.New("could not lock this profile for account access")
	}
	info, err := lock.Stat()
	if err != nil || !info.Mode().IsRegular() || !ownedBy(info, os.Getuid()) || info.Mode().Perm()&0o077 != 0 || info.Sys().(*syscall.Stat_t).Nlink != 1 {
		lock.Close()
		return nil, errors.New("the profile account lock is unsafe")
	}
	if err := syscall.Flock(int(lock.Fd()), mode|syscall.LOCK_NB); err != nil {
		lock.Close()
		return nil, errors.New("the profile account is in use by a running agent or another sign-in")
	}
	return lock, nil
}

func readProfileLoginStart(ctx context.Context, reader *bufio.Reader) (launchProfileHome, error) {
	var profile launchProfileHome
	parsed := make(chan error, 1)
	go func() {
		line, err := reader.ReadSlice('\n')
		if err == nil {
			err = readLaunchProfileRequest(bytes.NewReader(line), &profile)
		}
		parsed <- err
	}()
	startup := time.NewTimer(preflightTimeout)
	defer startup.Stop()
	select {
	case err := <-parsed:
		return profile, err
	case <-startup.C:
		return launchProfileHome{}, errors.New("profile request timed out")
	case <-ctx.Done():
		return launchProfileHome{}, ctx.Err()
	}
}

func startProfileLoginTerminal(ctx context.Context, bin, dir string, env []string, args ...string) (*os.File, <-chan error, error) {
	return startProfilePTY(ctx, bin, dir, append(append([]string(nil), env...), "TERM=dumb", "NO_COLOR=1", "BROWSER=/usr/bin/false"),
		&pty.Winsize{Rows: 24, Cols: 2048}, args...)
}

func startProfilePTY(ctx context.Context, bin, dir string, env []string, size *pty.Winsize, args ...string) (*os.File, <-chan error, error) {
	cmd := exec.CommandContext(ctx, bin, args...)
	cmd.Dir = dir
	cmd.Env = env
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	terminal, err := pty.StartWithSize(cmd, size)
	if err != nil {
		return nil, nil, err
	}
	done := make(chan error, 1)
	go func() {
		done <- cmd.Wait()
		close(done)
	}()
	return terminal, done, nil
}

// Keep stdin open for the lifetime of the sign-in. Closing the helper channel
// cancels Codex, including when an SSH connection drops.
func runAgentProfileLogin(args []string, in io.Reader, out, stderr io.Writer) int {
	const command = "agent-profile-login"
	parent, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGHUP, os.Interrupt)
	defer stop()
	reader := bufio.NewReaderSize(in, 16<<10)
	profile, err := readProfileLoginStart(parent, reader)
	if len(args) != 0 || err != nil {
		fmt.Fprintln(stderr, command+": invalid request")
		return 2
	}
	env, err := codexProfileEnv(profile, os.Environ())
	if err != nil {
		fmt.Fprintln(stderr, command+":", err)
		return 2
	}
	stateHome := filepath.Join(profile.Home, ".codex")
	state, err := os.Stat(stateHome)
	if err != nil {
		fmt.Fprintln(stderr, command+": profile state is unavailable")
		return 2
	}
	lock, err := lockProfileCredentials(stateHome, syscall.LOCK_EX)
	if err != nil {
		fmt.Fprintln(stderr, command+":", err)
		return 1
	}
	defer lock.Close()
	ctx, cancel := context.WithTimeout(parent, 15*time.Minute)
	defer cancel()
	go func() {
		_, _ = reader.ReadByte()
		cancel()
	}()
	checkHome := func() bool {
		current, err := os.Lstat(stateHome)
		return err == nil && os.SameFile(state, current) && verifyLaunchProfileHome(profile) == nil
	}
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if !checkHome() {
					cancel()
					return
				}
			}
		}
	}()
	type completion struct {
		LoginID string `json:"loginId"`
		Success bool   `json:"success"`
	}
	completed := make(chan completion, 4)
	options := codexProcessOptions{env: env, stateHome: stateHome, ctx: ctx, accountLocked: true, closed: func() { close(completed) }, notify: func(method string, params json.RawMessage) {
		var reply completion
		if method == "account/login/completed" && json.Unmarshal(params, &reply) == nil {
			select {
			case completed <- reply:
			default:
			}
		}
	}}
	err = codexSessionWithProcess(profile.Home, options, func(call codexCaller) error {
		raw, err := call("account/login/start", map[string]any{"type": "chatgptDeviceCode"})
		var challenge struct {
			Type            string `json:"type"`
			LoginID         string `json:"loginId"`
			UserCode        string `json:"userCode"`
			VerificationURL string `json:"verificationUrl"`
		}
		if err != nil || json.Unmarshal(raw, &challenge) != nil || challenge.Type != "chatgptDeviceCode" ||
			challenge.LoginID == "" || len(challenge.LoginID) > 128 || !codexDeviceCode.MatchString(challenge.UserCode) ||
			challenge.VerificationURL != codexDeviceURL || !checkHome() || ctx.Err() != nil {
			return errors.New("could not start ChatGPT device sign-in for this profile")
		}
		printJSON(out, map[string]string{"state": "pending", "code": challenge.UserCode})
		for {
			select {
			case <-ctx.Done():
				return errors.New("sign-in expired or was cancelled")
			case done, open := <-completed:
				if !open {
					return errors.New("Codex exited during sign-in")
				}
				if done.LoginID != challenge.LoginID {
					continue
				}
				if !done.Success || !checkHome() || ctx.Err() != nil {
					return errors.New("ChatGPT sign-in did not complete for this profile")
				}
				return nil
			}
		}
	})
	if err != nil {
		fmt.Fprintln(stderr, command+": Codex could not complete device sign-in")
		return 1
	}
	_ = lock.Close()
	printJSON(out, map[string]string{"state": "complete"})
	return 0
}
