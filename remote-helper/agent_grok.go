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

func grokArgv(agentSpec) []string { return append([]string(nil), grokArgvTable...) }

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

// grokInstallDirs are the only places looked in when `grok` is not on PATH (a non-interactive ssh
// PATH may hold neither [P0]): grok's own install directory and ~/.local/bin, under the helper's
// HOME. Nothing else on the disk is searched, and `agent`/`cursor-agent` (legacy names of the
// same binary) are never looked up: `agent` is too generic a name to trust.
func grokInstallDirs(home string) []string {
	if !filepath.IsAbs(home) {
		return nil
	}
	home = filepath.Clean(home)
	return []string{filepath.Join(home, ".grok", "bin"), filepath.Join(home, ".local", "bin")}
}

// errNoGrok is how a missing grok is told: fixed words, never a path.
var errNoGrok = errors.New("grok was not found on this host")

// findGrok is the binary a grok start runs, and its real path (recorded in the broker's meta: the
// real path is the versioned agent host, so a self-update between starts shows as a changed path).
// exec.LookPath first; then grokInstallDirs, taking the first `grok` that resolves to a regular,
// executable file. The found path (not the real one) is what is exec'd, directly, so an alias or a
// shell function never applies.
func findGrok(home string) (bin, real string, err error) {
	candidates := []string{}
	if p, err := exec.LookPath("grok"); err == nil {
		candidates = append(candidates, p)
	}
	for _, d := range grokInstallDirs(home) {
		candidates = append(candidates, filepath.Join(d, "grok"))
	}
	for _, c := range candidates {
		r, err := filepath.EvalSymlinks(c)
		if err != nil {
			continue
		}
		fi, err := os.Stat(r)
		if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0o111 == 0 {
			continue
		}
		if !filepath.IsAbs(c) { // LookPath may answer a relative path for a relative PATH entry
			if abs, err := filepath.Abs(c); err == nil {
				c = abs
			}
		}
		return c, r, nil
	}
	return "", "", errNoGrok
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
