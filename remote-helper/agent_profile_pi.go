package main

import (
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"
)

const piProfileAgentDir = ".pi/agent"
const piProfileSessions = piProfileAgentDir + "/sessions"

// A stable directory for the canonical working directory. Pi's default slug
// loses path separators, so two different projects can otherwise collide.
func piProfileSessionDir(cwd string) string {
	return filepath.Join(piProfileSessions, fmt.Sprintf("%x", sha256.Sum256([]byte(cwd))))
}

func piProfileDirs(cwd string) []string {
	if cwd == "" {
		return []string{".pi", piProfileAgentDir}
	}
	return []string{".pi", piProfileAgentDir, piProfileSessions, piProfileSessionDir(cwd)}
}

func piProfileEnv(profile launchProfileHome, base []string, cwd string) ([]string, error) {
	dirs := piProfileDirs(cwd)
	env, err := launchProfileEnv(profile, base, dirs...)
	if err != nil {
		return nil, err
	}
	for _, dir := range dirs {
		if err := ensureProfileStateDir(filepath.Join(profile.Home, dir)); err != nil {
			return nil, err
		}
	}
	auth := filepath.Join(profile.Home, piProfileAgentDir, "auth.json")
	st, err := os.Lstat(auth)
	if !os.IsNotExist(err) && (err != nil || ownRegularFile(st) != nil ||
		st.Mode().Perm()&0o077 != 0 || st.Sys().(*syscall.Stat_t).Nlink != 1) {
		return nil, errors.New("unsafe Pi credential file in profile home")
	}
	env = append(env, "PI_CODING_AGENT_DIR="+filepath.Join(profile.Home, piProfileAgentDir))
	if cwd != "" {
		env = append(env, "PI_CODING_AGENT_SESSION_DIR="+filepath.Join(profile.Home, piProfileSessionDir(cwd)))
	}
	return env, nil
}

func checkPiProfileSessionFiles(profile launchProfileHome, cwd string) error {
	dir := filepath.Join(profile.Home, piProfileSessionDir(cwd))
	entries, err := os.ReadDir(dir)
	if err != nil {
		return errors.New("could not inspect the Pi session directory in this profile")
	}
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".jsonl") {
			continue
		}
		st, err := entry.Info()
		if err != nil || ownRegularFile(st) != nil || st.Sys().(*syscall.Stat_t).Nlink != 1 {
			return errors.New("unsafe Pi session file in profile home")
		}
	}
	return nil
}

func openPiProfileSessions(profile launchProfileHome, cwd string) (*os.Root, error) {
	if _, err := launchProfileEnv(profile, nil, piProfileDirs(cwd)...); err != nil {
		return nil, err
	}
	return openLaunchProfileDir(profile, piProfileSessionDir(cwd))
}

func runAgentProfilePiHistory(args []string, in io.Reader, out, stderr io.Writer) int {
	const command = "agent-profile-pi-history"
	var req struct {
		Profile     launchProfileHome `json:"profile"`
		Cwd         string            `json:"cwd"`
		SessionID   string            `json:"sessionId"`
		SessionFile string            `json:"sessionFile"`
	}
	if len(args) != 0 || readLaunchProfileRequest(in, &req) != nil || !piSessionIDRE.MatchString(req.SessionID) {
		fmt.Fprintln(stderr, command+": invalid request")
		return 2
	}
	cwd, ok := threadsRoot(command, req.Cwd, stderr)
	if !ok {
		return 2
	}
	dir := filepath.Join(req.Profile.Home, piProfileSessionDir(cwd))
	name := filepath.Base(req.SessionFile)
	if filepath.Dir(req.SessionFile) != dir || filepath.Join(dir, name) != req.SessionFile || !piSessionFileRE.MatchString(name) {
		return historyFail(out, stderr, piUnreadable("does not belong to this profile and directory"))
	}
	root, err := openPiProfileSessions(req.Profile, cwd)
	if err != nil {
		fmt.Fprintln(stderr, command+": could not open the selected profile's sessions")
		return 2
	}
	if root == nil {
		return historyFail(out, stderr, &historyFailure{historyNoSession, "no session file"})
	}
	defer root.Close()
	file := transcriptFile{path: name, root: root}
	f, size, failure := openScopedPiSession(file, req.SessionID, []string{req.Cwd, cwd})
	if failure != nil {
		return historyFail(out, stderr, failure)
	}
	defer f.Close()
	res, err := walkHistory(f, size, true)
	if bindingErr := verifyLaunchProfileHome(req.Profile); bindingErr != nil {
		fmt.Fprintln(stderr, command+":", bindingErr)
		return 2
	}
	return historyAnswer(out, stderr, res, err)
}
