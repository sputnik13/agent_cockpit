package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// agentSpec is everything a host may say about the binary a broker starts. It is
// typed on purpose: the broker builds the binary's argv and environment itself
// and takes no command line, argument list or environment from the host.
// Allowlisting the SDK's own flags would not hold (--settings, --mcp-config,
// plugin options and permission bypass all run code, and the set changes between
// SDK versions).
type agentSpec struct {
	Harness     string `json:"harness"`
	ProjectRoot string `json:"projectRoot"`
	Dir         string `json:"dir"`
	SessionID   string `json:"sessionId"`
	Resume      bool   `json:"resume"`
	ProjectID   string `json:"projectId"`
	ProfileHash string `json:"profileHash"`
	// LaunchProfile is a checked harness home, independent of the app profile.
	LaunchProfile *launchProfileHome `json:"launchProfile,omitempty"`
	// A label the app shows for the session; the helper only stores and lists it.
	Title string `json:"title"`
	// Codex only: the project paths to trust for this process alone (`-c projects=...`),
	// computed by the host from the repository layout, and the level to give them.
	TrustKeys  []string `json:"trustKeys"`
	TrustLevel string   `json:"trustLevel"`
	// Claude: start the binary allowing bypass mode (--allow-dangerously-skip-permissions).
	// The binary still starts in the default mode; the app switches it over the SDK control
	// channel, and only after the user confirmed it for a directory they approved.
	// agy: start `agy acp --dangerously-skip-permissions` (agy's "Skip permissions" level, a
	// process flag that cannot be seen or changed over ACP). Refused for every other harness.
	AllowBypass bool `json:"allowBypass"`
	// How long this broker may sit with no client attached and no activity before it stops
	// itself: 0 (or absent) is the default (defaultIdle), idleNever never, else that many
	// minutes (1..maxIdleMinutes). It applies to this broker only, for its whole life.
	IdleMinutes int `json:"idleMinutes"`
	// Pi only: which tools Pi starts with (piToolsConfigured: the user's own selection;
	// piToolsReadOnly: read, grep, find and ls only), and the oldest Pi the app runs. Both
	// are required for pi and refused for any other harness.
	ToolAccess string `json:"toolAccess"`
	MinVersion string `json:"minVersion"`
	// Claude only: the session this new one is a fork of. The binary loads that session and
	// writes a new one under SessionID (`--resume=<ForkFrom> --fork-session --session-id=...`),
	// leaving the source as it is. Never with Resume. Codex forks over its own protocol.
	ForkFrom string `json:"forkFrom"`
}

var agentSpecKeys = map[string]bool{"harness": true, "projectRoot": true, "dir": true, "sessionId": true, "resume": true, "projectId": true, "profileHash": true, "launchProfile": true, "title": true, "trustKeys": true, "trustLevel": true, "allowBypass": true, "idleMinutes": true, "toolAccess": true, "minVersion": true, "forkFrom": true}

const (
	piToolsConfigured = "tools-configured"
	piToolsReadOnly   = "tools-read-only"
)

const (
	// idleNever is the spec's `idleMinutes` for a broker that is never stopped for being idle.
	idleNever = -1
	// maxIdleMinutes bounds a chosen idle period: seven days.
	maxIdleMinutes = 7 * 24 * 60
)

// idle is the broker's idle period, and whether it is never stopped for being idle.
func (s agentSpec) idle() (time.Duration, bool) {
	switch {
	case s.IdleMinutes == idleNever:
		return defaultIdle, true
	case s.IdleMinutes > 0:
		return time.Duration(s.IdleMinutes) * time.Minute, false
	}
	return defaultIdle, false
}

var (
	agentSessionIDRE   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{7,63}$`)
	agentProfileHashRE = regexp.MustCompile(`^[0-9a-f]{8,64}$`)
	// piSessionIDRE is PI_SESSION_ID_RE (src/shared/agent/pi.ts): the lowercase UUID the app
	// generates. Checked on both sides against fixtures/pi-broker-argv.json.
	piSessionIDRE = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	piVersionRE   = regexp.MustCompile(`^v?(\d+)\.(\d+)\.(\d+)`)
	// agySessionIDRE is agy's own session id: a lowercase UUID agy makes at session/new (a client
	// cannot choose it). agyLaunchIDRE adds the `pending-` id main launches a new session under
	// until session/new has answered. Checked against fixtures/agy-broker-argv.json.
	agySessionIDRE = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	agyLaunchIDRE  = regexp.MustCompile(`^(pending-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	// grokSessionIDRE is grok's own session id (a lowercase UUID grok makes at session/new [P0]);
	// grokLaunchIDRE adds the `pending-` id main launches a new session under until session/new has
	// answered, as for agy. Checked against fixtures/grok-broker-argv.json on both sides.
	grokSessionIDRE = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
	grokLaunchIDRE  = regexp.MustCompile(`^(pending-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

// launchPermissionMode mirrors LAUNCH_PERMISSION_MODE in the Claude adapter's mapper: every
// binary starts in it, and the app applies the session's mode after start.
const launchPermissionMode = "default"

// parseAgentSpec decodes a spec strictly: an unknown field is an error, so a host
// that sends SDK argv or environment is refused instead of ignored silently.
func parseAgentSpec(raw []byte) (agentSpec, error) {
	var spec agentSpec
	// Keys are matched exactly (Go's decoder is case-insensitive) and nothing may follow
	// the object, so a spec cannot carry a second, unexamined one.
	var keys map[string]json.RawMessage
	if err := json.Unmarshal(raw, &keys); err != nil {
		return agentSpec{}, fmt.Errorf("agent spec: %w", err)
	}
	for k := range keys {
		if !agentSpecKeys[k] {
			return agentSpec{}, fmt.Errorf("agent spec: unknown field %q", k)
		}
	}
	if value, present := keys["launchProfile"]; present && bytes.Equal(bytes.TrimSpace(value), []byte("null")) {
		return agentSpec{}, fmt.Errorf("agent spec: launch profile must be a binding when present")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&spec); err != nil {
		return agentSpec{}, fmt.Errorf("agent spec: %w", err)
	}
	if _, err := dec.Token(); err != io.EOF {
		return agentSpec{}, fmt.Errorf("agent spec: data after the object")
	}
	if err := spec.validate(); err != nil {
		return agentSpec{}, err
	}
	return spec, nil
}

func (s agentSpec) validate() error {
	if s.LaunchProfile != nil {
		if s.Harness != "codex" && s.Harness != "claude" && s.Harness != "pi" && s.Harness != "grok" && s.Harness != "agy" {
			return fmt.Errorf("agent spec: launch profiles are unavailable for %q", s.Harness)
		}
		if !launchProfileIdentity.MatchString(s.LaunchProfile.Identity) {
			return fmt.Errorf("agent spec: launch profile binding is not valid")
		}
		// A named home must never receive trust computed against the unprofiled home.
		if len(s.TrustKeys) != 0 || s.TrustLevel != "" {
			return fmt.Errorf("agent spec: launch profile trust is resolved by the helper")
		}
	}
	if s.Harness != "pi" && s.ToolAccess != "" {
		return fmt.Errorf("agent spec: tool access belongs to pi")
	}
	if s.Harness != "pi" && s.Harness != "claude" && s.MinVersion != "" {
		return fmt.Errorf("agent spec: a minimum version belongs to pi and claude")
	}
	if s.ForkFrom != "" {
		if s.Harness != "claude" {
			return fmt.Errorf("agent spec: a fork by argument belongs to claude")
		}
		if s.Resume {
			return fmt.Errorf("agent spec: a fork starts a new session, it does not resume one")
		}
		if !agentSessionIDRE.MatchString(s.ForkFrom) || s.ForkFrom == s.SessionID {
			return fmt.Errorf("agent spec: the session to fork is not valid")
		}
	}
	switch s.Harness {
	case "claude":
		if len(s.TrustKeys) > 0 || s.TrustLevel != "" {
			return fmt.Errorf("agent spec: trust settings belong to codex")
		}
		// The CLI is the host's own: the app names the oldest one its SDK speaks to (checkClaude).
		if _, ok := parsePiVersion(s.MinVersion); !ok {
			return fmt.Errorf("agent spec: claude needs a minimum version")
		}
	case "pi":
		if len(s.TrustKeys) > 0 || s.TrustLevel != "" {
			return fmt.Errorf("agent spec: trust settings belong to codex")
		}
		if s.AllowBypass {
			return fmt.Errorf("agent spec: bypass mode belongs to claude")
		}
		if s.Resume {
			return fmt.Errorf("agent spec: pi opens its session by id, not by resume")
		}
		if s.ToolAccess != piToolsConfigured && s.ToolAccess != piToolsReadOnly {
			return fmt.Errorf("agent spec: pi needs tool access %s or %s", piToolsConfigured, piToolsReadOnly)
		}
		if _, ok := parsePiVersion(s.MinVersion); !ok {
			return fmt.Errorf("agent spec: pi needs a minimum version")
		}
		if !piSessionIDRE.MatchString(s.SessionID) {
			return fmt.Errorf("agent spec: a pi session id must be a lowercase uuid")
		}
	case "codex":
		if s.AllowBypass {
			return fmt.Errorf("agent spec: bypass mode belongs to claude and agy")
		}
		if s.Resume {
			return fmt.Errorf("agent spec: codex resumes a thread over its protocol, not by argument")
		}
		if err := s.validateTrust(); err != nil {
			return err
		}
	case "agy":
		if len(s.TrustKeys) > 0 || s.TrustLevel != "" {
			return fmt.Errorf("agent spec: trust settings belong to codex")
		}
		if s.Resume {
			return fmt.Errorf("agent spec: agy loads its session over its protocol, not by argument")
		}
		if !agyLaunchIDRE.MatchString(s.SessionID) {
			return fmt.Errorf("agent spec: an agy session id must be a lowercase uuid, or pending- and one")
		}
	case "grok":
		if len(s.TrustKeys) > 0 || s.TrustLevel != "" {
			return fmt.Errorf("agent spec: trust settings belong to codex")
		}
		// Every grok start is Ask (GROK_AUTO_PERMISSION_MODE=false): no level is sent, and no flag
		// that loosens it exists in the spec. Auto is not offered (OQ4).
		if s.AllowBypass {
			return fmt.Errorf("agent spec: grok has no bypass level")
		}
		if s.Resume {
			return fmt.Errorf("agent spec: grok loads its session over its protocol, not by argument")
		}
		if !grokLaunchIDRE.MatchString(s.SessionID) {
			return fmt.Errorf("agent spec: a grok session id must be a lowercase uuid, or pending- and one")
		}
	default:
		return fmt.Errorf("agent spec: harness %q is not supported", s.Harness)
	}
	if s.IdleMinutes != idleNever && (s.IdleMinutes < 0 || s.IdleMinutes > maxIdleMinutes) {
		return fmt.Errorf("agent spec: idle minutes must be %d (never), 0 (default) or 1..%d", idleNever, maxIdleMinutes)
	}
	if !agentSessionIDRE.MatchString(s.SessionID) {
		return fmt.Errorf("agent spec: session id is not valid")
	}
	if !agentProfileHashRE.MatchString(s.ProfileHash) {
		return fmt.Errorf("agent spec: profile hash is not valid")
	}
	if len(s.Title) > 200 || strings.ContainsFunc(s.Title, unicode.IsControl) {
		return fmt.Errorf("agent spec: title is not valid")
	}
	if s.ProjectID == "" || strings.ContainsAny(s.ProjectID, "\x00\n") {
		return fmt.Errorf("agent spec: project id is not valid")
	}
	for name, p := range map[string]string{"project root": s.ProjectRoot, "dir": s.Dir} {
		if !filepath.IsAbs(p) || strings.ContainsRune(p, 0) || filepath.Clean(p) != p {
			return fmt.Errorf("agent spec: %s must be a clean absolute path", name)
		}
	}
	rel, err := filepath.Rel(s.ProjectRoot, s.Dir)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return fmt.Errorf("agent spec: dir is outside the project root")
	}
	return nil
}

func (s agentSpec) brokerNamespace() string {
	if s.LaunchProfile != nil {
		return profileBrokerNamespace(s.ProfileHash, *s.LaunchProfile)
	}
	return s.ProfileHash
}

func (s agentSpec) validateTrust() error {
	if len(s.TrustKeys) == 0 {
		if s.TrustLevel != "" {
			return fmt.Errorf("agent spec: a trust level needs trust keys")
		}
		return nil
	}
	if len(s.TrustKeys) > 16 {
		return fmt.Errorf("agent spec: too many trust keys")
	}
	if s.TrustLevel != "trusted" && s.TrustLevel != "untrusted" {
		return fmt.Errorf("agent spec: trust level must be trusted or untrusted")
	}
	for _, k := range s.TrustKeys {
		if !filepath.IsAbs(k) || filepath.Clean(k) != k || len(k) > 4096 {
			return fmt.Errorf("agent spec: a trust key must be a clean absolute path")
		}
		for _, r := range k {
			if r < 0x20 || r == 0x7f {
				return fmt.Errorf("agent spec: a trust key holds a control character")
			}
		}
	}
	return nil
}

// resolveSpecPaths checks the spec against the filesystem: both directories must
// exist, and the working directory must still be inside the project root after
// symlinks are resolved (a link inside the project that points out of it would
// otherwise start the binary, and load its settings and hooks, from anywhere).
func resolveSpecPaths(s agentSpec) (agentSpec, error) {
	root, err := filepath.EvalSymlinks(s.ProjectRoot)
	if err != nil {
		return s, fmt.Errorf("agent spec: project root: %w", err)
	}
	dir, err := filepath.EvalSymlinks(s.Dir)
	if err != nil {
		return s, fmt.Errorf("agent spec: dir: %w", err)
	}
	if s.LaunchProfile != nil {
		root, dir = onDiskPath(root), onDiskPath(dir)
	}
	for _, p := range []string{root, dir} {
		if st, err := os.Stat(p); err != nil || !st.IsDir() {
			return s, fmt.Errorf("agent spec: %s is not a directory", p)
		}
	}
	rel, err := filepath.Rel(root, dir)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
		return s, fmt.Errorf("agent spec: dir is outside the project root once symlinks are resolved")
	}
	s.ProjectRoot, s.Dir = root, dir
	return s, nil
}

// claudeArgv is the whole argument list, built from typed fields only. It must equal
// what the SDK builds for the adapter's options, in form and order, so the real
// binary sees the same command line through a broker as through the SDK. The shared
// fixture src/shared/agent/fixtures/claude-broker-argv.json is checked against the
// SDK in TypeScript and against this function here, so an SDK change fails a test.
func claudeArgv(s agentSpec) []string {
	head := []string{
		"--output-format", "stream-json",
		"--verbose",
		"--input-format", "stream-json",
		"--permission-prompt-tool=stdio",
	}
	tail := []string{
		"--disallowedTools=EnterPlanMode",
		"--setting-sources=user,project,local",
		"--permission-mode=" + launchPermissionMode,
	}
	if s.AllowBypass {
		tail = append(tail, "--allow-dangerously-skip-permissions")
	}
	tail = append(tail, "--include-partial-messages")
	if s.Resume {
		return append(append(head, "--resume="+s.SessionID), tail...)
	}
	if s.ForkFrom != "" {
		tail = append(tail, "--fork-session", "--session-id="+s.SessionID)
		return append(append(head, "--resume="+s.ForkFrom), tail...)
	}
	return append(append(head, tail...), "--session-id="+s.SessionID)
}

// codexArgv is `codex app-server`, plus the process-level project trust override when the
// host named keys. It equals what the Codex adapter's `trustArgs` builds: the shared
// fixture src/shared/agent/fixtures/codex-broker-argv.json is checked on both sides.
func codexArgv(s agentSpec) []string {
	argv := []string{"app-server"}
	if s.LaunchProfile != nil {
		argv = codexProfileStateArgs(filepath.Join(s.LaunchProfile.Home, ".codex"))
	}
	if len(s.TrustKeys) == 0 {
		return argv
	}
	var b strings.Builder
	b.WriteString("projects={")
	for i, k := range s.TrustKeys {
		if i > 0 {
			b.WriteByte(',')
		}
		var q bytes.Buffer
		enc := json.NewEncoder(&q)
		enc.SetEscapeHTML(false)
		_ = enc.Encode(k) // a JSON string is a valid TOML basic string
		b.WriteString(strings.TrimSuffix(q.String(), "\n"))
		b.WriteString(`={trust_level="` + s.TrustLevel + `"}`)
	}
	b.WriteString("}")
	return append(argv, "-c", b.String())
}

// brokerArgv is the harness binary's whole argument list. Every harness is named: one this
// helper does not know is refused, never given another harness's command line.
func brokerArgv(s agentSpec) ([]string, error) {
	switch s.Harness {
	case "claude":
		return claudeArgv(s), nil
	case "codex":
		return codexArgv(s), nil
	case "pi":
		return piArgv(s), nil
	case "agy":
		return agyArgv(s), nil
	case "grok":
		return grokArgv(s), nil
	}
	return nil, fmt.Errorf("agent spec: harness %q is not supported", s.Harness)
}

// harnessEnv is the environment the harness binary starts with.
func harnessEnv(s agentSpec, base []string) ([]string, error) {
	if s.LaunchProfile != nil {
		var env []string
		var err error
		switch s.Harness {
		case "claude":
			env, err = claudeProfileEnv(*s.LaunchProfile, base)
			env = claudeEnv(env)
		case "codex":
			env, err = codexProfileEnv(*s.LaunchProfile, base)
		case "pi":
			env, err = piProfileEnv(*s.LaunchProfile, base, s.Dir)
		case "grok":
			env, err = grokProfileEnv(*s.LaunchProfile, base)
		case "agy":
			env, err = agyProfileEnv(*s.LaunchProfile, base)
		default:
			return nil, fmt.Errorf("agent spec: launch profiles are unavailable for %q", s.Harness)
		}
		if err != nil {
			return nil, err
		}
		for _, item := range base {
			key, _, _ := strings.Cut(item, "=")
			switch key {
			case "COCKPIT_CLI", "COCKPIT_CALLBACK_SOCK", "COCKPIT_CALLBACK_VERSION":
				env = append(env, item)
			}
		}
		return env, nil
	}
	switch s.Harness {
	case "claude":
		return claudeEnv(base), nil
	case "codex":
		return codexEnv(base), nil
	case "pi":
		return piEnv(base), nil
	case "agy":
		return agyEnv(base), nil
	case "grok":
		return grokEnv(base), nil
	}
	return nil, fmt.Errorf("agent spec: harness %q is not supported", s.Harness)
}

// agySkipPermissions is agy's "always proceed" process flag: every tool permission request is
// approved without asking. Passed only when the spec's allowBypass says so (the app's Skip
// permissions level, behind its own gates), never otherwise.
const agySkipPermissions = "--dangerously-skip-permissions"

// agyArgv is `agy acp` for every start (new, restart, restore): the session is created or loaded
// over the protocol (session/new, session/load), so no session argument exists. Never `login`,
// `--login`, `--add-dir`, `--agent`, `--ide-mcp-port`, `--log-file`, `--disable-telemetry`,
// `--process-per-session` or `--sandbox` (docs/design/agent-pane-controls.md "Launch").
// Checked against fixtures/agy-broker-argv.json.
func agyArgv(s agentSpec) []string {
	argv := []string{"acp"}
	if s.LaunchProfile != nil {
		argv = agyProfileArgs()
	}
	if s.AllowBypass {
		argv = append(argv, agySkipPermissions)
	}
	return argv
}

// agyOuterEnv names what an OUTER agy session exports to the commands it runs (probed, agy 1.6.1).
// An agy started from inside one of those commands must not take them as its own: the CSRF token
// and language-server address belong to the outer process.
var agyOuterEnv = map[string]bool{
	"ANTIGRAVITY_AGENT": true, "ANTIGRAVITY_AGENTAPI_EXE": true, "ANTIGRAVITY_APP_DATA_DIR": true,
	"ANTIGRAVITY_CONVERSATION_ID": true, "ANTIGRAVITY_CSRF_TOKEN": true, "ANTIGRAVITY_LS_ADDRESS": true,
	"ANTIGRAVITY_LS_VERSION": true, "ANTIGRAVITY_ROOT_CONVERSATION_ID": true,
	"ANTIGRAVITY_SOURCE_METADATA": true, "ANTIGRAVITY_TRAJECTORY_ID": true,
}

// agyEnv is the account's own environment without the loader variables and an outer agy session's
// identity. Nothing is added: an API key, a cloud project, an endpoint override or the update
// opt-out reach agy only if the user's own environment sets them.
func agyEnv(base []string) []string {
	out := make([]string, 0, len(base))
	for _, kv := range base {
		i := strings.IndexByte(kv, '=')
		if i <= 0 || loaderEnv(kv[:i]) || agyOuterEnv[kv[:i]] {
			continue
		}
		out = append(out, kv)
	}
	return out
}

// agyDataDir is where agy keeps its own data for the environment it starts with:
// <HOME>/.gemini/antigravity-cli, computed on the session's host from the HOME of that environment
// (never the app's). "" when that environment has no absolute HOME. The app uses it only to tell
// agy's own plan file (brain/<session id>/) from an edit it did not ask about.
func agyDataDir(env []string) string {
	home := ""
	for _, kv := range env {
		if v, ok := strings.CutPrefix(kv, "HOME="); ok {
			home = v
		}
	}
	if !filepath.IsAbs(home) {
		return ""
	}
	return filepath.Join(filepath.Clean(home), ".gemini", "antigravity-cli")
}

// piReadOnlyArgs is PI_READ_ONLY_ARGS (src/shared/agent/pi.ts). A plain --tools list replaces the
// whole selection (the user's extension tools included); --no-mcp removes MCP tools that list
// does not; --exclude-tools applies after every other selection option.
var piReadOnlyArgs = []string{"--tools", "read,grep,find,ls", "--no-mcp", "--exclude-tools", "bash,edit,write"}

// piArgv is `pi --mode rpc --session-id <uuid>` for every start (new, restart, restore), plus the
// read-only flags at that level. --session-id opens exactly that id in the current directory or
// creates it; --session is never used (it matches a partial id, looks in other directories and can
// offer to fork, a prompt nobody can answer over RPC). For a named home, --session-dir keeps
// Pi's lookup and writes in the home even if a project or global setting supplies another path.
// The ordinary launch is checked against fixtures/pi-broker-argv.json on both sides.
func piArgv(s agentSpec) []string {
	argv := []string{"--mode", "rpc", "--session-id", s.SessionID}
	if s.LaunchProfile != nil {
		argv = append(argv, "--session-dir", filepath.Join(s.LaunchProfile.Home, piProfileSessionDir(s.Dir)))
	}
	if s.ToolAccess == piToolsReadOnly {
		argv = append(argv, piReadOnlyArgs...)
	}
	return argv
}

// piOuterEnv names what an OUTER Pi session sets for the commands its tools run: its own session,
// model and level. A Pi started from inside one must not take them as its own.
var piOuterEnv = map[string]bool{
	"AI_AGENT": true, "PI_CODING_AGENT": true, "PI_SESSION_ID": true, "PI_SESSION_FILE": true,
	"PI_PROVIDER": true, "PI_MODEL": true, "PI_REASONING_LEVEL": true,
}

// piEnv is the remote account's own environment without the loader variables and an outer Pi
// session's identity. The user's Pi directory (PI_CODING_AGENT_DIR) and provider keys are kept:
// they are how the user set Pi up on this host.
func piEnv(base []string) []string {
	out := make([]string, 0, len(base))
	for _, kv := range base {
		i := strings.IndexByte(kv, '=')
		if i <= 0 || loaderEnv(kv[:i]) || piOuterEnv[kv[:i]] {
			continue
		}
		out = append(out, kv)
	}
	return out
}

// parsePiVersion reads `major.minor.patch` from the start of a version string.
func parsePiVersion(text string) ([3]int, bool) {
	m := piVersionRE.FindStringSubmatch(strings.TrimSpace(text))
	if m == nil {
		return [3]int{}, false
	}
	var v [3]int
	for i := range v {
		n, err := strconv.Atoi(m[i+1])
		if err != nil {
			return [3]int{}, false
		}
		v[i] = n
	}
	return v, true
}

// piVersionAtLeast reports whether have is at least need.
func piVersionAtLeast(have, need [3]int) bool {
	for i := range have {
		if have[i] != need[i] {
			return have[i] > need[i]
		}
	}
	return true
}

// codexEnv is the remote account's own environment without variables that load code
// into the binary. Nothing is added: the app-server takes its configuration from its
// own files and flags.
func codexEnv(base []string) []string {
	out := make([]string, 0, len(base))
	for _, kv := range base {
		if i := strings.IndexByte(kv, '='); i > 0 && !loaderEnv(kv[:i]) {
			out = append(out, kv)
		}
	}
	return out
}

// claudeFixedEnv is what the SDK adds or the adapter sets, beyond the remote's own
// environment. CLAUDE_AGENT_SDK_VERSION is left out: it only names the SDK, and no
// SDK is attached to the binary on the remote.
var claudeFixedEnv = []string{
	"BUN_ENABLE_CRASH_REPORTING=0",
	"CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS=1",
	// File checkpointing (the SDK's enableFileCheckpointing), so the pane can rewind the files a
	// session edited (docs/design/agent-pane-controls.md "Rewind").
	"CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING=true",
	"CLAUDE_CODE_ENTRYPOINT=cli",
	"CLAUDE_CODE_SDK_READS_SESSION_STATE=1",
}

// claudeEnv is the broker's own environment (the remote machine's: its credentials
// and configuration) plus the fixed variables. No variable from the host is added.
func claudeEnv(base []string) []string {
	fixed := map[string]bool{}
	for _, kv := range claudeFixedEnv {
		fixed[kv[:strings.IndexByte(kv, '=')]] = true
	}
	out := make([]string, 0, len(base)+len(claudeFixedEnv))
	for _, kv := range base {
		i := strings.IndexByte(kv, '=')
		if i <= 0 || fixed[kv[:i]] || loaderEnv(kv[:i]) {
			continue
		}
		out = append(out, kv)
	}
	return append(out, claudeFixedEnv...)
}

// loaderEnv names variables that load code into the binary itself. The helper's
// environment can include whatever sshd accepted from the client (AcceptEnv), so these
// never reach it. It is deliberately narrow: a user's own settings (PYTHONPATH,
// LD_LIBRARY_PATH, GIT_SSH_COMMAND, ...) belong to the remote account and are kept. It
// is not a trust boundary either: a host that can send input to the binary can already
// approve tool use (--permission-prompt-tool=stdio), so the typed argv and environment
// are defence in depth against injection, not a limit on what an attached host can have run.
func loaderEnv(name string) bool {
	switch name {
	case "NODE_OPTIONS", "LD_PRELOAD", "LD_AUDIT", "DYLD_INSERT_LIBRARIES":
		return true
	}
	return strings.HasPrefix(name, "BUN_")
}
