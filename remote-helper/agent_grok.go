package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

// grok (Grok Build, `grok agent stdio`) under the broker: the argv, the environment of the Ask start,
// and finding the binary (docs/proposals/_active_grok-harness.md "Launch"). Its ACP row is
// acpGrokTable (agent_acp_grok.go).

// grokArgvTable is grok's whole argument list, for every start (new, restart, restore, resume): the
// session is created or loaded over the protocol, so no session argument exists. No update flag: grok
// updates itself as it does anywhere else (owner, 2026-12-29). A constant table: no positional word but the subcommand pair
// `agent stdio` (a positional word, a misspelled subcommand included, becomes a paid prompt [P1]),
// and never `--permission-mode` (parsed only before `agent`, no effect), `--no-leader`, `--leader`,
// `--always-approve`, `--yolo`, `--trust`, `--sandbox`, `-m`, `-s`, `-r` or `-p`. Checked against
// fixtures/grok-broker-argv.json.
var grokArgvTable = []string{"agent", "stdio"}

func grokArgv(s agentSpec) []string {
	if s.LaunchProfile != nil {
		return grokProfileArgv()
	}
	return append([]string(nil), grokArgvTable...)
}

// A configured shared leader could already be using another home's state.
func grokProfileArgv() []string { return []string{"agent", "--no-leader", "stdio"} }

// grokAskEnv is the one variable the cockpit adds to grok's environment: with it grok asks before
// it acts (`session/request_permission`), whatever a user's Claude `defaultMode` or grok's own
// configuration says, except an administrator's requirements.toml or MDM [P1]. Every start is Ask
// (Auto is not offered, OQ4), so every start gets it. GROK_ASK_ENV in src/shared/agent/grok.ts.
const grokAskEnv = "GROK_AUTO_PERMISSION_MODE=false"

// grokOwnEnv says whether a variable of the user's environment is one the cockpit sets or forbids
// for grok: its own Ask variable (removed first, so the user's value never wins or doubles) and every
// GROK_CONFIG* (an inline configuration or an overlay path: the cockpit never configures grok).
func grokOwnEnv(name string) bool {
	return name == "GROK_AUTO_PERMISSION_MODE" || strings.HasPrefix(name, "GROK_CONFIG")
}

// grokEnv is the account's own environment without the loader variables and the variables
// grokOwnEnv names, then grokAskEnv. The sign-in variables (XAI_API_KEY, CURSOR_API_KEY,
// CURSOR_AUTH_TOKEN, GROK_AUTH) reach grok only if the user's own environment sets them. A
// surrounding grok session's own variables are not known yet (GP15): none is removed for it.
func grokEnv(base []string) []string {
	out := make([]string, 0, len(base)+1)
	for _, kv := range base {
		i := strings.IndexByte(kv, '=')
		if i <= 0 || loaderEnv(kv[:i]) || grokOwnEnv(kv[:i]) {
			continue
		}
		out = append(out, kv)
	}
	return append(out, grokAskEnv)
}

// grokInstallDirs are the only places looked in when a name is not on PATH (a non-interactive ssh
// PATH may hold neither [P0]): grok's own install directory and ~/.local/bin, under the helper's
// HOME. Nothing else on the disk is searched. `cursor-agent` is never looked up.
func grokInstallDirs(home string) []string {
	if !filepath.IsAbs(home) {
		return nil
	}
	home = filepath.Clean(home)
	return []string{filepath.Join(home, ".grok", "bin"), filepath.Join(home, ".local", "bin")}
}

// errNoGrok is how a missing grok is told: fixed words, never a path.
var errNoGrok = errors.New("grok was not found on this host")

// errCursorAgentTerminalOnly refuses every native run (a broker start, a one-shot list, agent-start) on a host whose
// only grok is the older, date-versioned Cursor agent: it has no `agent stdio` and takes an unknown word as a paid
// prompt, so grok's argv is never run against it. CURSOR_AGENT_NATIVE_REFUSAL in src/shared/agent/grok.ts.
var errCursorAgentTerminalOnly = errors.New("this host has the older Cursor agent, which runs only in a terminal tab")

// grokCandidates are the paths a name is looked for at, in order: exec.LookPath, then grokInstallDirs.
func grokCandidates(name, home string) []string {
	candidates := []string{}
	if p, err := exec.LookPath(name); err == nil {
		candidates = append(candidates, p)
	}
	for _, d := range grokInstallDirs(home) {
		candidates = append(candidates, filepath.Join(d, name))
	}
	return candidates
}

// executableAt is a candidate as it is exec'd (absolute, never resolved) and its real path, when it resolves to a
// regular, executable file.
func executableAt(c string) (bin, real string, ok bool) {
	r, err := filepath.EvalSymlinks(c)
	if err != nil {
		return "", "", false
	}
	fi, err := os.Stat(r)
	if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0o111 == 0 {
		return "", "", false
	}
	if !filepath.IsAbs(c) { // LookPath may answer a relative path for a relative PATH entry
		if abs, err := filepath.Abs(c); err == nil {
			c = abs
		}
	}
	return c, r, true
}

// agentKind is what a found `agent` is, from its real path alone (it is never run to ask).
type agentKind int

const (
	agentNotGrok   agentKind = iota // a generic name: anything else is ignored
	agentUnified                    // the unified product (grok itself): its real path is under <home>/.grok/
	agentCursorOld                  // the older Cursor agent: <...>/cursor-agent/versions/<version>/cursor-agent
)

// classifyAgent tells an `agent` by where its real path lies. The legacy layout's version directory starts with a
// digit (its builds are date-versioned). TS: classifyAgentReal in electron/main/agent/grokExe.ts.
func classifyAgent(real, home string) agentKind {
	if filepath.IsAbs(home) {
		homes := []string{filepath.Clean(home)}
		if r, err := filepath.EvalSymlinks(home); err == nil {
			homes = append(homes, r)
		}
		for _, h := range homes {
			if strings.HasPrefix(real, filepath.Join(h, ".grok")+string(filepath.Separator)) {
				return agentUnified
			}
		}
	}
	if filepath.Base(real) != "cursor-agent" {
		return agentNotGrok
	}
	version := filepath.Dir(real)
	versions := filepath.Dir(version)
	v := filepath.Base(version)
	if filepath.Base(versions) != "versions" || filepath.Base(filepath.Dir(versions)) != "cursor-agent" || v == "" || v[0] < '0' || v[0] > '9' {
		return agentNotGrok
	}
	return agentCursorOld
}

// findGrokInstall is the grok of this host by the executable rule: `grok` first (PATH, then grokInstallDirs, the first
// regular, executable file); only when no `grok` is found anywhere, `agent` in the same places, taken only when its
// real path says what it is (classifyAgent): the unified product is grok; the older Cursor agent is found but
// `legacy` (a terminal tab only). Nothing is run.
func findGrokInstall(home string) (bin, real string, legacy bool, err error) {
	for _, c := range grokCandidates("grok", home) {
		if b, r, ok := executableAt(c); ok {
			return b, r, false, nil
		}
	}
	for _, c := range grokCandidates("agent", home) {
		b, r, ok := executableAt(c)
		if !ok {
			continue
		}
		switch classifyAgent(r, home) {
		case agentUnified:
			return b, r, false, nil
		case agentCursorOld:
			return b, r, true, nil
		}
	}
	return "", "", false, errNoGrok
}

// findGrok is the binary a native grok start runs (a broker, a one-shot), and its real path (recorded in the broker's
// meta: the real path is the versioned agent host, so a self-update between starts shows as a changed path). The
// found path (not the real one) is what is exec'd, directly, so an alias or a shell function never applies. A host
// whose only grok is the older Cursor agent is refused (errCursorAgentTerminalOnly): it is never run with grok's argv.
func findGrok(home string) (bin, real string, err error) {
	bin, real, legacy, err := findGrokInstall(home)
	if err != nil {
		return "", "", err
	}
	if legacy {
		return "", "", errCursorAgentTerminalOnly
	}
	return bin, real, nil
}

// harnessBinary is the binary a broker or a one-shot starts for a harness, and its real path when
// recorded ("" for every harness but grok). Every harness but grok is found on PATH only, as before.
func harnessBinary(harness string) (bin, real string, err error) {
	if harness == "grok" {
		return findGrok(os.Getenv("HOME"))
	}
	bin, err = exec.LookPath(harness)
	return bin, "", err
}
