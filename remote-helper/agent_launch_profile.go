package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"
)

var launchProfileKey = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)
var launchProfileIdentity = regexp.MustCompile(`^[0-9a-f]+:[0-9a-f]+$`)

type launchProfileLocation struct {
	Key      string `json:"key"`
	Location string `json:"location,omitempty"`
}

// launchProfileHome identifies a directory on this host. It does not identify
// the Electron profile that owns the broker.
type launchProfileHome struct {
	Home     string `json:"home"`
	Identity string `json:"identity"`
}

// profileBrokerNamespace is also used by the Electron broker client. Legacy app
// clients know only their app profile hash, so they cannot adopt these brokers.
func profileBrokerNamespace(appProfile string, profile launchProfileHome) string {
	identity := "agent-cockpit:launch-profile\x00" + appProfile + "\x00" + profile.Home + "\x00" + profile.Identity
	return fmt.Sprintf("%x", sha256.Sum256([]byte(identity)))
}

type launchProfileThreadsRequest struct {
	Profile  launchProfileHome `json:"profile"`
	Harness  string            `json:"harness,omitempty"`
	Cwd      string            `json:"cwd"`
	Archived bool              `json:"archived,omitempty"`
}

func readLaunchProfileRequest(in io.Reader, dst any) error {
	const limit = 256 << 10 // the resolver can check up to 50 configured locations in a single call
	raw, err := io.ReadAll(io.LimitReader(in, limit+1))
	if err != nil || len(raw) > limit {
		return errors.New("could not read the profile request")
	}
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || raw[0] != '{' {
		return errors.New("expected a profile request object")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		return errors.New("invalid profile request")
	}
	if _, err := dec.Token(); err != io.EOF {
		return errors.New("unexpected data after the profile request")
	}
	return nil
}

func resolveLaunchProfile(p launchProfileLocation) (launchProfileHome, error) {
	if !launchProfileKey.MatchString(p.Key) {
		return launchProfileHome{}, errors.New("invalid profile key")
	}
	home, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(home) {
		return launchProfileHome{}, errors.New("host home is unavailable")
	}
	location := p.Location
	switch {
	case location == "":
		location = filepath.Join(home, ".agent-cockpit", "profiles", p.Key)
	case strings.HasPrefix(location, "~/"):
		relative := strings.TrimPrefix(location, "~/")
		if relative == "" || filepath.Clean(relative) != relative || relative == ".." || strings.HasPrefix(relative, "../") {
			return launchProfileHome{}, errors.New("profile location must be a clean path inside the host home")
		}
		location = filepath.Join(home, relative)
	}
	return inspectLaunchProfileHome(location)
}

func containsLaunchProfilePath(dir, path string) bool {
	rel, err := filepath.Rel(dir, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func inspectLaunchProfileHome(path string) (launchProfileHome, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || strings.ContainsAny(path, "\x00\r\n") {
		return launchProfileHome{}, errors.New("profile location must be a clean absolute path")
	}
	canonical, err := filepath.EvalSymlinks(path)
	if err != nil {
		return launchProfileHome{}, errors.New("profile home is unavailable")
	}
	canonical = onDiskPath(canonical)
	accountHome, err := os.UserHomeDir()
	if err != nil || !filepath.IsAbs(accountHome) {
		return launchProfileHome{}, errors.New("host home is unavailable")
	}
	accountHome = realPathOf(accountHome)
	cockpitHome := realPathOf(filepath.Join(accountHome, ".agent-cockpit"))
	profiles := filepath.Join(cockpitHome, "profiles")
	if containsLaunchProfilePath(canonical, accountHome) || containsLaunchProfilePath(canonical, cockpitHome) ||
		(containsLaunchProfilePath(cockpitHome, canonical) &&
			(canonical == profiles || !containsLaunchProfilePath(profiles, canonical))) {
		return launchProfileHome{}, errors.New("profile home overlaps the host home or Cockpit state")
	}
	hostRoots := []string{
		filepath.Join(accountHome, ".codex"), filepath.Join(accountHome, ".agents"),
		filepath.Join(accountHome, ".claude"), filepath.Join(accountHome, ".pi"),
		filepath.Join(accountHome, ".gemini"), filepath.Join(accountHome, ".grok"), filepath.Join(accountHome, ".cursor"),
		filepath.Join(accountHome, ".config"), filepath.Join(accountHome, ".local"), filepath.Join(accountHome, ".cache"),
		os.Getenv("CODEX_HOME"), os.Getenv("CLAUDE_CONFIG_DIR"), os.Getenv("PI_CODING_AGENT_DIR"),
		os.Getenv("PI_CODING_AGENT_SESSION_DIR"), os.Getenv("GROK_HOME"),
		os.Getenv("XDG_CONFIG_HOME"), os.Getenv("XDG_DATA_HOME"), os.Getenv("XDG_STATE_HOME"), os.Getenv("XDG_CACHE_HOME"),
	}
	for _, root := range hostRoots {
		if !filepath.IsAbs(root) {
			continue
		}
		root = realPathOf(root)
		if containsLaunchProfilePath(root, canonical) || containsLaunchProfilePath(canonical, root) {
			return launchProfileHome{}, errors.New("profile home overlaps unprofiled harness state")
		}
	}
	st, err := os.Lstat(canonical)
	if err != nil || !st.IsDir() || !ownedBy(st, os.Getuid()) || st.Mode().Perm()&0o077 != 0 {
		return launchProfileHome{}, errors.New("profile home must be a private directory owned by the host account")
	}
	for p := filepath.Dir(canonical); ; p = filepath.Dir(p) {
		parent, err := os.Lstat(p)
		if err != nil || !parent.IsDir() || (!ownedBy(parent, os.Getuid()) && !ownedBy(parent, 0)) ||
			(parent.Mode().Perm()&0o022 != 0 && parent.Mode()&os.ModeSticky == 0) {
			return launchProfileHome{}, errors.New("profile home has an unsafe parent directory")
		}
		if filepath.Dir(p) == p {
			break
		}
	}
	return launchProfileHome{Home: canonical, Identity: launchHomeIdentity(st)}, nil
}

func launchHomeIdentity(st os.FileInfo) string {
	sys := st.Sys().(*syscall.Stat_t)
	return fmt.Sprintf("%x:%x", uint64(sys.Dev), sys.Ino)
}

func verifyLaunchProfileHome(profile launchProfileHome) error {
	current, err := inspectLaunchProfileHome(profile.Home)
	if err != nil {
		return err
	}
	if current != profile {
		return errors.New("profile home binding has changed")
	}
	return nil
}

// launchProfileEnv rechecks the recorded binding and supplies only host variables
// needed for command lookup, locale, and terminal behavior. Provider credentials
// and host state overrides are intentionally absent.
func launchProfileEnv(profile launchProfileHome, base []string, stateDirs ...string) ([]string, error) {
	if err := verifyLaunchProfileHome(profile); err != nil {
		return nil, err
	}
	dirs := []string{".agents", ".config", ".local", ".local/share", ".local/state", ".cache"}
	for _, rel := range append(dirs, stateDirs...) {
		st, err := os.Lstat(filepath.Join(profile.Home, rel))
		if os.IsNotExist(err) {
			continue
		}
		if err != nil || !st.IsDir() || !ownedBy(st, os.Getuid()) || st.Mode().Perm()&0o022 != 0 {
			return nil, errors.New("unsafe harness state directory in profile home")
		}
	}
	env := []string{
		"HOME=" + profile.Home,
		"XDG_CONFIG_HOME=" + filepath.Join(profile.Home, ".config"),
		"XDG_DATA_HOME=" + filepath.Join(profile.Home, ".local", "share"),
		"XDG_STATE_HOME=" + filepath.Join(profile.Home, ".local", "state"),
		"XDG_CACHE_HOME=" + filepath.Join(profile.Home, ".cache"),
	}
	for _, item := range base {
		key, _, ok := strings.Cut(item, "=")
		if !ok {
			continue
		}
		switch key {
		case "PATH", "LANG", "LANGUAGE", "TZ", "TERM", "COLORTERM":
			env = append(env, item)
		default:
			if strings.HasPrefix(key, "LC_") {
				env = append(env, item)
			}
		}
	}
	return env, nil
}

func ensureProfileStateDir(dir string) error {
	if err := os.Mkdir(dir, 0o700); err != nil && !os.IsExist(err) {
		return errors.New("could not initialize the harness directory in the profile home")
	}
	if st, err := os.Lstat(dir); err != nil || !st.IsDir() || !ownedBy(st, os.Getuid()) || st.Mode().Perm()&0o022 != 0 {
		return errors.New("unsafe harness directory in the profile home")
	}
	return nil
}

func codexProfileEnv(profile launchProfileHome, base []string) ([]string, error) {
	env, err := launchProfileEnv(profile, base, ".codex", ".codex/sessions", ".codex/archived_sessions", ".codex/log")
	if err != nil {
		return nil, err
	}
	if err := checkCodexProfileStateFiles(profile.Home); err != nil {
		return nil, err
	}
	codexHome := filepath.Join(profile.Home, ".codex")
	// Codex refuses an explicit CODEX_HOME until its directory exists.
	if err := ensureProfileStateDir(codexHome); err != nil {
		return nil, err
	}
	return append(env, "CODEX_HOME="+codexHome), nil
}

func claudeProfileEnv(profile launchProfileHome, base []string) ([]string, error) {
	env, err := launchProfileEnv(profile, base, ".claude", ".claude/projects")
	if err != nil {
		return nil, err
	}
	configDir := filepath.Join(profile.Home, ".claude")
	if err := ensureProfileStateDir(configDir); err != nil {
		return nil, err
	}
	st, err := os.Lstat(filepath.Join(configDir, ".credentials.json"))
	if !os.IsNotExist(err) && (err != nil || !st.Mode().IsRegular() || !ownedBy(st, os.Getuid()) ||
		st.Mode().Perm()&0o077 != 0 || st.Sys().(*syscall.Stat_t).Nlink != 1) {
		return nil, errors.New("unsafe Claude credential file in profile home")
	}
	for _, dir := range []string{profile.Home, configDir} {
		st, err := os.Lstat(filepath.Join(dir, ".claude.json"))
		if !os.IsNotExist(err) && (err != nil || !st.Mode().IsRegular() || !ownedBy(st, os.Getuid()) ||
			st.Mode().Perm()&0o022 != 0 || st.Sys().(*syscall.Stat_t).Nlink != 1) {
			return nil, errors.New("unsafe Claude state file in profile home")
		}
	}
	return append(env, "CLAUDE_CONFIG_DIR="+configDir), nil
}

func checkCodexProfileStateFiles(home string) error {
	dir := filepath.Join(home, ".codex")
	entries, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return errors.New("could not inspect profile state files")
	}
	for _, entry := range entries {
		name := entry.Name()
		if name != "auth.json" && name != "session_index.jsonl" &&
			!strings.HasSuffix(name, ".sqlite") && !strings.HasSuffix(name, ".sqlite-wal") &&
			!strings.HasSuffix(name, ".sqlite-shm") && !strings.HasSuffix(name, ".sqlite-journal") {
			continue
		}
		st, err := entry.Info()
		if err != nil || !st.Mode().IsRegular() || !ownedBy(st, os.Getuid()) || st.Sys().(*syscall.Stat_t).Nlink != 1 {
			return errors.New("unsafe Codex state file in profile home")
		}
	}
	return nil
}

func runAgentProfileResolve(args []string, in io.Reader, out, stderr io.Writer) int {
	var req struct {
		launchProfileLocation
		Others []launchProfileLocation `json:"others,omitempty"`
	}
	if len(args) != 0 || readLaunchProfileRequest(in, &req) != nil || len(req.Others) > 49 {
		fmt.Fprintln(stderr, "agent-profile-resolve: invalid request")
		return 2
	}
	home, err := resolveLaunchProfile(req.launchProfileLocation)
	if err != nil {
		fmt.Fprintln(stderr, "agent-profile-resolve:", err)
		return 2
	}
	for _, other := range req.Others {
		if !launchProfileKey.MatchString(other.Key) || strings.EqualFold(other.Key, req.Key) {
			fmt.Fprintln(stderr, "agent-profile-resolve: invalid peer profile")
			return 2
		}
		candidate, err := resolveLaunchProfile(other)
		// A different profile can be unprovisioned on this host.
		if err == nil && (home.Identity == candidate.Identity || containsLaunchProfilePath(home.Home, candidate.Home) || containsLaunchProfilePath(candidate.Home, home.Home)) {
			fmt.Fprintln(stderr, "agent-profile-resolve: configured launch profile homes overlap")
			return 2
		}
	}
	printJSON(out, home)
	return 0
}

func runAgentProfileThreads(args []string, in io.Reader, out, stderr io.Writer) int {
	var req launchProfileThreadsRequest
	if len(args) != 0 || readLaunchProfileRequest(in, &req) != nil {
		fmt.Fprintln(stderr, "agent-profile-threads: invalid request")
		return 2
	}
	cwd, ok := threadsRoot("agent-profile-threads", req.Cwd, stderr)
	if !ok {
		return 2
	}
	var sessions []threadInfo
	var err error
	switch req.Harness {
	case "", "codex":
		env, envErr := codexProfileEnv(req.Profile, os.Environ())
		if envErr != nil {
			fmt.Fprintln(stderr, "agent-profile-threads:", envErr)
			return 2
		}
		sessions, err = codexThreadsWithProcess(cwd, req.Archived, codexProcessOptions{
			env: env, stateHome: filepath.Join(req.Profile.Home, ".codex"),
		})
	case "claude":
		if req.Archived {
			fmt.Fprintln(stderr, "agent-profile-threads: archived Claude sessions are unavailable in launch profiles")
			return 2
		}
		root, envErr := openClaudeProfileProjects(req.Profile)
		if envErr != nil {
			fmt.Fprintln(stderr, "agent-profile-threads:", envErr)
			return 2
		}
		if root != nil {
			defer root.Close()
			sessions = claudeThreadsFrom(claudeTranscriptsFrom("", cwd, root))
		}
	case "pi":
		if req.Archived {
			fmt.Fprintln(stderr, "agent-profile-threads: Pi sessions cannot be archived")
			return 2
		}
		root, openErr := openPiProfileSessions(req.Profile, cwd)
		if openErr != nil {
			fmt.Fprintln(stderr, "agent-profile-threads: could not open the selected profile's sessions")
			return 2
		}
		if root != nil {
			defer root.Close()
			sessions, err = piThreadsFrom(".", []string{req.Cwd, cwd}, root)
		}
	case "grok":
		if req.Archived {
			fmt.Fprintln(stderr, "agent-profile-threads: Grok sessions cannot be archived")
			return 2
		}
		sessions, err = grokProfileThreads(req.Profile, cwd, []string{req.Cwd, cwd})
	case "agy":
		if req.Archived {
			fmt.Fprintln(stderr, "agent-profile-threads: Antigravity sessions cannot be archived")
			return 2
		}
		sessions, err = agyProfileThreads(req.Profile, cwd, []string{req.Cwd, cwd})
	default:
		fmt.Fprintln(stderr, "agent-profile-threads: unsupported harness")
		return 2
	}
	if err != nil {
		// App-server errors can include local configuration paths and values.
		fmt.Fprintln(stderr, "agent-profile-threads: could not list sessions in the profile home")
		return 1
	}
	if err := verifyLaunchProfileHome(req.Profile); err != nil {
		fmt.Fprintln(stderr, "agent-profile-threads:", err)
		return 2
	}
	printAgentThreads(out, sessions, nil)
	return 0
}

func openClaudeProfileProjects(profile launchProfileHome) (*os.Root, error) {
	if _, err := claudeProfileEnv(profile, nil); err != nil {
		return nil, err
	}
	return openLaunchProfileDir(profile, filepath.Join(".claude", "projects"))
}

func openLaunchProfileDir(profile launchProfileHome, path string) (*os.Root, error) {
	home, err := os.OpenRoot(profile.Home)
	if err != nil {
		return nil, err
	}
	defer home.Close()
	info, err := home.Stat(".")
	if err != nil || !ownedBy(info, os.Getuid()) || profile.Identity != launchHomeIdentity(info) {
		return nil, errors.New("profile home binding has changed")
	}
	projects, err := home.OpenRoot(path)
	if os.IsNotExist(err) {
		return nil, nil
	}
	return projects, err
}

func runAgentProfileClaudeSession(args []string, in io.Reader, out, stderr io.Writer) int {
	var req struct {
		Profile   launchProfileHome `json:"profile"`
		Cwd       string            `json:"cwd"`
		SessionID string            `json:"sessionId"`
		Operation string            `json:"operation"`
		Title     string            `json:"title,omitempty"`
	}
	if len(args) != 0 || readLaunchProfileRequest(in, &req) != nil ||
		(req.Operation != "history" && req.Operation != "rename") || !sessionIDRE.MatchString(req.SessionID) ||
		(req.Operation == "rename" && !renameSessionRE.MatchString(req.SessionID)) {
		fmt.Fprintln(stderr, "agent-profile-claude-session: invalid request")
		return 2
	}
	cwd, ok := threadsRoot("agent-profile-claude-session", req.Cwd, stderr)
	if !ok {
		return 2
	}
	root, err := openClaudeProfileProjects(req.Profile)
	if err != nil {
		fmt.Fprintln(stderr, "agent-profile-claude-session: unsafe or unavailable profile state")
		return 2
	}
	var files []transcriptFile
	if root != nil {
		defer root.Close()
		files = claudeTranscriptsFrom("", cwd, root)
	}
	if err := verifyLaunchProfileHome(req.Profile); err != nil {
		fmt.Fprintln(stderr, "agent-profile-claude-session:", err)
		return 2
	}
	if req.Operation == "history" {
		return claudeHistoryAnswer(files, req.SessionID, out, stderr)
	}
	title, err := renameTitle(req.Title)
	if err != nil {
		fmt.Fprintln(stderr, "agent-profile-claude-session:", err)
		return 2
	}
	return claudeRenameAnswer(files, req.SessionID, title, out, stderr)
}

func runAgentProfileTrust(args []string, in io.Reader, out, stderr io.Writer) int {
	const command = "agent-profile-trust"
	var req struct {
		Profile launchProfileHome `json:"profile"`
		Cwd     string            `json:"cwd"`
	}
	if len(args) != 0 || readLaunchProfileRequest(in, &req) != nil {
		fmt.Fprintln(stderr, command+": invalid request")
		return 2
	}
	cwd, ok := threadsRoot(command, req.Cwd, stderr)
	if !ok {
		return 2
	}
	env, err := codexProfileEnv(req.Profile, os.Environ())
	if err != nil {
		fmt.Fprintln(stderr, command+":", err)
		return 2
	}
	plan, err := planProfileTrust(cwd, req.Profile, env)
	if err != nil {
		fmt.Fprintln(stderr, command+":", err)
		return 1
	}
	printJSON(out, plan)
	return 0
}

func runAgentProfileAccount(args []string, in io.Reader, out, stderr io.Writer) int {
	const command = "agent-profile-account"
	var req struct {
		launchProfileHome
		Harness string `json:"harness,omitempty"`
	}
	if len(args) != 0 || readLaunchProfileRequest(in, &req) != nil ||
		(req.Harness != "" && req.Harness != "codex" && req.Harness != "claude" && req.Harness != "pi" && req.Harness != "grok" && req.Harness != "agy") {
		fmt.Fprintln(stderr, command+": invalid request")
		return 2
	}
	profile := req.launchProfileHome
	if req.Harness != "" && req.Harness != "codex" {
		probe := claudeProfileSubscriptionReady
		if req.Harness == "pi" {
			probe = piProfileChatGPTReady
		}
		if req.Harness == "grok" {
			probe = grokProfileAccountReady
		}
		if req.Harness == "agy" {
			probe = agyProfileAccountReady
		}
		ready, err := probe(profile)
		if err != nil {
			fmt.Fprintln(stderr, command+": could not check the account in this profile home")
			return 1
		}
		printJSON(out, map[string]bool{"ready": ready})
		return 0
	}
	env, err := codexProfileEnv(profile, os.Environ())
	if err != nil {
		fmt.Fprintln(stderr, command+":", err)
		return 2
	}
	raw, err := codexCallWithProcess(profile.Home, "account/read", map[string]any{}, codexProcessOptions{
		env: env, stateHome: filepath.Join(profile.Home, ".codex"),
	})
	var status struct {
		Account *struct {
			Type string `json:"type"`
		} `json:"account"`
		RequiresAuth *bool `json:"requiresOpenaiAuth"`
	}
	if err != nil || json.Unmarshal(raw, &status) != nil || status.RequiresAuth == nil {
		fmt.Fprintln(stderr, command+": could not check the account in this profile home")
		return 1
	}
	if err := verifyLaunchProfileHome(profile); err != nil {
		fmt.Fprintln(stderr, command+":", err)
		return 2
	}
	printJSON(out, map[string]bool{
		"ready":   status.Account != nil || !*status.RequiresAuth,
		"chatgpt": status.Account != nil && status.Account.Type == "chatgpt",
	})
	return 0
}

func claudeProfileSubscriptionReady(profile launchProfileHome) (bool, error) {
	env, err := claudeProfileEnv(profile, os.Environ())
	if err != nil {
		return false, err
	}
	lock, err := lockProfileCredentials(filepath.Join(profile.Home, ".claude"), syscall.LOCK_SH)
	if err != nil {
		return false, err
	}
	defer lock.Close()
	return readClaudeProfileSubscription(context.Background(), profile, env)
}

func readClaudeProfileSubscription(parent context.Context, profile launchProfileHome, env []string) (bool, error) {
	bin, _, err := harnessBinary("claude")
	if err != nil {
		return false, err
	}
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "auth", "status", "--json")
	cmd.Dir, cmd.Env = profile.Home, env
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = time.Second
	buf := limitedBuffer{max: 64 << 10}
	cmd.Stdout = &buf
	var status struct {
		LoggedIn        *bool  `json:"loggedIn"`
		AuthMethod      string `json:"authMethod"`
		ConfigDirectory string `json:"configDirectory"`
	}
	err = cmd.Run()
	var exit *exec.ExitError
	signedOutExit := errors.As(err, &exit) && exit.ExitCode() == 1
	if ctx.Err() != nil || (err != nil && !signedOutExit) || buf.over ||
		json.Unmarshal(buf.b.Bytes(), &status) != nil || status.LoggedIn == nil ||
		status.ConfigDirectory != filepath.Join(profile.Home, ".claude") || signedOutExit == *status.LoggedIn {
		return false, errors.New("invalid Claude authentication status")
	}
	return *status.LoggedIn && status.AuthMethod == "claude.ai", verifyLaunchProfileHome(profile)
}

func planProfileTrust(cwd string, profile launchProfileHome, env []string) (trustPlanReply, error) {
	cfg, err := readCodexConfigWithProcess(cwd, codexProcessOptions{
		env: env, stateHome: filepath.Join(profile.Home, ".codex"),
	})
	if err != nil {
		return trustPlanReply{}, errors.New("could not read the Codex launch profile configuration")
	}
	if err := verifyLaunchProfileHome(profile); err != nil {
		return trustPlanReply{}, err
	}
	return planTrust(cwd, cfg), nil
}
