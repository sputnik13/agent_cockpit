package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"
)

const agyProfileData = ".gemini/antigravity-cli"

// Public OAuth request parameters emitted by the supported Antigravity CLI.
const agyOAuthClient = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com"

var agyOAuthScopes = []string{
	"https://www.googleapis.com/auth/aicode",
	"https://www.googleapis.com/auth/cclog",
	"https://www.googleapis.com/auth/cloud-platform",
	"https://www.googleapis.com/auth/experimentsandconfigs",
	"https://www.googleapis.com/auth/userinfo.email",
	"https://www.googleapis.com/auth/userinfo.profile",
	"openid",
}

func agyProfileArgs() []string {
	return []string{"acp", "--gemini-dir", ".gemini", "--app-data-dir", "antigravity-cli"}
}

func agyProfileEnv(profile launchProfileHome, base []string) ([]string, error) {
	env, err := launchProfileEnv(profile, base, ".gemini", agyProfileData)
	if err != nil {
		return nil, err
	}
	for _, dir := range []string{".gemini", agyProfileData} {
		dir = filepath.Join(profile.Home, dir)
		if err := ensureProfileStateDir(dir); err != nil {
			return nil, err
		}
		for _, name := range []string{"oauth_creds.json", "oauth_token.json", "google_accounts.json"} {
			st, err := os.Lstat(filepath.Join(dir, name))
			if !os.IsNotExist(err) && (err != nil || ownRegularFile(st) != nil ||
				st.Mode().Perm()&0o022 != 0 || st.Sys().(*syscall.Stat_t).Nlink != 1) {
				return nil, errors.New("unsafe Antigravity account state in profile home")
			}
		}
	}
	return agyEnv(env), nil
}

func agyProfileHarness(env []string) acpOneShotHarness {
	h := agyOneShotHarness
	h.argv = agyProfileArgs()
	h.env = func([]string) []string { return env }
	return h
}

func lockAgyProfile(profile launchProfileHome) ([]string, *os.File, error) {
	env, err := agyProfileEnv(profile, os.Environ())
	if err != nil {
		return nil, nil, err
	}
	lock, err := lockProfileCredentials(filepath.Join(profile.Home, agyProfileData), syscall.LOCK_SH)
	return env, lock, err
}

func agyProfileThreads(profile launchProfileHome, dir string, dirs []string) ([]threadInfo, error) {
	env, lock, err := lockAgyProfile(profile)
	if err != nil {
		return nil, err
	}
	defer lock.Close()
	return agyThreadsWithHarness(agyProfileHarness(env), dir, dirs)
}

func agyProfileAccountReady(profile launchProfileHome) (bool, error) {
	env, lock, err := lockAgyProfile(profile)
	if err != nil {
		return false, err
	}
	defer lock.Close()
	return readAgyProfileAccount(context.Background(), profile, env)
}

func readAgyProfileAccount(parent context.Context, profile launchProfileHome, env []string) (bool, error) {
	ctx, cancel := context.WithTimeout(parent, 12*time.Second)
	defer cancel()
	err := acpOneShotContext(ctx, agyProfileHarness(env), profile.Home, "list", func(call agyCaller) error {
		raw, err := call("session/list", map[string]string{"cwd": profile.Home})
		if err != nil {
			return err
		}
		var result struct {
			Sessions []json.RawMessage `json:"sessions"`
		}
		if json.Unmarshal(raw, &result) != nil || result.Sessions == nil {
			return errors.New("agy returned no session list for the profile account check")
		}
		return nil
	})
	var refused agyRefusal
	if err != nil && !(errors.As(err, &refused) && refused.code == -32000) {
		return false, err
	}
	return err == nil, verifyLaunchProfileHome(profile)
}

func agyLoginBrowserURL(line []byte) string {
	for _, word := range profileLoginURL.FindAll(line, -1) {
		if len(word) > 4096 {
			continue
		}
		u, err := url.Parse(string(word))
		if err != nil || u.Scheme != "https" || u.Host != "accounts.google.com" || u.User != nil ||
			u.EscapedPath() != "/o/oauth2/auth" || u.Fragment != "" {
			continue
		}
		query, err := url.ParseQuery(u.RawQuery)
		if err == nil &&
			slices.Equal(query["redirect_uri"], []string{"https://antigravity.google/oauth-callback"}) &&
			slices.Equal(query["client_id"], []string{agyOAuthClient}) &&
			slices.Equal(query["response_type"], []string{"code"}) && len(query["scope"]) == 1 {
			scopes := strings.Fields(query.Get("scope"))
			slices.Sort(scopes)
			if !slices.Equal(scopes, agyOAuthScopes) {
				continue
			}
			return string(word)
		}
	}
	return ""
}

func runAgentProfileAgyLogin(args []string, in io.Reader, out, stderr io.Writer) int {
	return runProfilePasteLogin(pasteProfileLogin{
		command: "agent-profile-agy-login", harness: "agy", stateDir: agyProfileData,
		argv: append(agyProfileArgs(), "--login"), env: agyProfileEnv,
		link: agyLoginBrowserURL, ready: readAgyProfileAccount,
	}, args, in, out, stderr)
}

func runAgentProfileAgyFork(args []string, in io.Reader, out, stderr io.Writer) int {
	const command = "agent-profile-agy-fork"
	var req struct {
		Profile   launchProfileHome `json:"profile"`
		Cwd       string            `json:"cwd"`
		SessionID string            `json:"sessionId"`
	}
	if len(args) != 0 || readLaunchProfileRequest(in, &req) != nil || !agySessionIDRE.MatchString(req.SessionID) {
		fmt.Fprintln(stderr, command+": invalid request")
		return 2
	}
	dir, ok := threadsRoot(command, req.Cwd, stderr)
	if !ok {
		return 2
	}
	env, lock, err := lockAgyProfile(req.Profile)
	if err != nil {
		fmt.Fprintln(stderr, command+":", err)
		return 2
	}
	defer lock.Close()
	return agyForkAnswer(agyProfileHarness(env), dir, req.SessionID, &req.Profile, out, stderr)
}

func runAgentProfileAgyUsage(args []string, in io.Reader, out, stderr io.Writer) int {
	const command = "agent-profile-agy-usage"
	var profile launchProfileHome
	if len(args) != 0 || readLaunchProfileRequest(in, &profile) != nil {
		fmt.Fprintln(stderr, command+": invalid request")
		return 2
	}
	env, lock, err := lockAgyProfile(profile)
	if err != nil {
		fmt.Fprintln(stderr, command+":", err)
		return 2
	}
	defer lock.Close()
	return agyUsageAnswer(env, &profile, out, stderr)
}
