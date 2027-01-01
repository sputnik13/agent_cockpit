package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"
)

// The session primitives of the helper (proposal H12, H13): start, list, stop and
// collect brokers without any other process being involved. A broker started here is
// its own session; nothing about it depends on the process that asked for it.

const (
	startTimeout = 15 * time.Second
	stopTimeout  = 10 * time.Second
)

type agentArgs struct {
	profile, id, session, startedAt string
}

// parseAgentArgs reads `--profile <hash>` and `--id <id>`; an argument it does not know
// is an error, and a name is checked before it can become part of a path.
func parseAgentArgs(args []string, needProfile, needID bool, needSession ...bool) (agentArgs, error) {
	withSession := len(needSession) > 0 && needSession[0]
	var a agentArgs
	if len(args)%2 != 0 {
		return a, errors.New("odd argument list")
	}
	for i := 0; i < len(args); i += 2 {
		switch args[i] {
		case "--profile":
			a.profile = args[i+1]
		case "--id":
			a.id = args[i+1]
		case "--session":
			if !withSession {
				return a, fmt.Errorf("unknown argument %q", args[i])
			}
			a.session = args[i+1]
		case "--started-at":
			if !withSession {
				return a, fmt.Errorf("unknown argument %q", args[i])
			}
			stamp, err := time.Parse(time.RFC3339Nano, args[i+1])
			if err != nil {
				return a, errors.New("--started-at is not a valid broker start time")
			}
			a.startedAt = stamp.UTC().Format(time.RFC3339Nano)
		default:
			return a, fmt.Errorf("unknown argument %q", args[i])
		}
	}
	if needProfile && !agentProfileHashRE.MatchString(a.profile) {
		return a, errors.New("--profile is missing or not valid")
	}
	if needID && !brokerIDRE.MatchString(a.id) {
		return a, errors.New("--id is missing or not valid")
	}
	if withSession && !agentSessionIDRE.MatchString(a.session) {
		return a, errors.New("--session is missing or not valid")
	}
	return a, nil
}

func printJSON(out io.Writer, v any) {
	raw, _ := json.Marshal(v)
	fmt.Fprintf(out, "%s\n", raw)
}

// readBrokerMeta returns the metadata of one broker of this profile, or an error when
// there is none or it belongs to another profile.
func readBrokerMeta(profile, id string) (dir string, meta brokerMeta, err error) {
	root, err := brokerRoot(profile, false)
	if err != nil {
		return "", meta, err
	}
	dir = filepath.Join(root, id)
	raw, err := os.ReadFile(filepath.Join(dir, brokerMetaName))
	if err != nil {
		return "", meta, err
	}
	if json.Unmarshal(raw, &meta) != nil || meta.ProfileHash != profile || meta.ID != id {
		return "", meta, errors.New("the broker belongs to another profile")
	}
	return dir, meta, nil
}

// runAgentStart is `helper agent-start --id <id> < spec.json`: it launches a broker as
// its own session and returns once the broker answers, so a caller never has to wait
// on, or keep, anything. The spec is checked here too, so a bad one fails before a
// process exists.
func runAgentStart(args []string, stdin io.Reader, out, stderr io.Writer) int {
	a, err := parseAgentArgs(args, false, true)
	if err != nil {
		fmt.Fprintln(stderr, "usage: agent-start --id <id> < spec.json:", err)
		return 2
	}
	raw, err := io.ReadAll(io.LimitReader(stdin, 64<<10))
	if err != nil {
		fmt.Fprintln(stderr, "agent-start: read spec:", err)
		return 1
	}
	spec, err := parseAgentSpec(raw)
	if err != nil {
		fmt.Fprintln(stderr, "agent-start:", err)
		return 2
	}
	if spec, err = resolveSpecPaths(spec); err != nil {
		fmt.Fprintln(stderr, "agent-start:", err)
		return 2
	}
	var profileEnv []string
	if spec.LaunchProfile != nil {
		profileEnv, err = harnessEnv(spec, os.Environ())
		if err != nil {
			fmt.Fprintln(stderr, "agent-start:", err)
			return 2
		}
	}
	// The version floor of a harness the app checks it for (Pi, Claude), before anything else looks for the binary:
	// a missing or older binary is refused in fixed words, never with a path. An attach to a broker that already
	// runs never comes here: its binary keeps running whatever its version.
	if refusal := checkHarnessVersion(spec, profileEnv); refusal != "" {
		fmt.Fprintln(stderr, "agent-start:", refusal)
		return 1
	}
	if _, _, err = harnessBinary(spec.Harness); err != nil {
		fmt.Fprintln(stderr, "agent-start:", err)
		return 1
	}
	root, err := brokerRoot(spec.brokerNamespace(), true)
	if err != nil {
		fmt.Fprintln(stderr, "agent-start:", err)
		return 1
	}
	dir := filepath.Join(root, a.id)
	if _, err := os.Lstat(dir); err == nil {
		fmt.Fprintln(stderr, "agent-start: a broker with this id already exists")
		return 1
	}
	exe, err := os.Executable()
	if err != nil {
		fmt.Fprintln(stderr, "agent-start:", err)
		return 1
	}
	// The broker's own messages go to a file, not a pipe: a pipe would end the broker
	// (SIGPIPE) when this process, its reader, exits.
	logPath := filepath.Join(root, fmt.Sprintf("%s.start.%d.log", a.id, os.Getpid()))
	_ = os.Remove(logPath)
	lf, err := openPrivate(logPath, os.O_WRONLY|os.O_APPEND)
	if err != nil {
		fmt.Fprintln(stderr, "agent-start:", err)
		return 1
	}
	defer lf.Close()
	cmd := exec.Command(exe, "agent-broker", "--id", a.id)
	cmd.Stdin = bytes.NewReader(raw)
	cmd.Stderr = lf
	cmd.Dir = "/"
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if err := cmd.Start(); err != nil {
		_ = os.Remove(logPath)
		fmt.Fprintln(stderr, "agent-start:", err)
		return 1
	}
	exited := make(chan error, 1)
	go func() { exited <- cmd.Wait() }()
	wait := startTimeout
	if spec.LaunchProfile != nil && spec.Harness == "codex" {
		// Let the broker complete and clean up its scoped trust process before
		// the launcher kills it. Stay within the client's 30-second command bound.
		wait = preflightTimeout + 8*time.Second
	}
	if spec.LaunchProfile != nil && spec.Harness == "agy" {
		wait = 22 * time.Second
	}
	deadline := time.After(wait)
	for {
		select {
		case <-exited:
			msg, _ := os.ReadFile(logPath)
			_ = os.Remove(logPath)
			if len(msg) > 4096 {
				msg = msg[:4096]
			}
			fmt.Fprintf(stderr, "agent-start: the broker did not start: %s\n", bytes.TrimSpace(msg))
			return 1
		case <-deadline:
			// Stop only the broker this process started: with two starters for one id the
			// directory may belong to the other one's.
			raw, merr := os.ReadFile(filepath.Join(dir, brokerMetaName))
			var m brokerMeta
			if merr == nil && json.Unmarshal(raw, &m) == nil && m.Pid == cmd.Process.Pid {
				if conn, _, _, err := dialBroker(dir, brokerRequest{Op: "stop"}); err == nil {
					conn.Close()
				} else {
					_ = cmd.Process.Kill()
				}
			} else {
				_ = cmd.Process.Kill()
			}
			_ = os.Remove(logPath)
			fmt.Fprintln(stderr, "agent-start: the broker did not answer in time")
			return 1
		case <-time.After(50 * time.Millisecond):
		}
		if conn, _, rep, err := dialBroker(dir, brokerRequest{Op: "status"}); err == nil {
			conn.Close()
			// The broker that answers must be the one this process started: with two
			// starters for one id, only one broker wins the directory.
			raw, merr := os.ReadFile(filepath.Join(dir, brokerMetaName))
			var m brokerMeta
			if rep.OK && merr == nil && json.Unmarshal(raw, &m) == nil && m.Pid == cmd.Process.Pid {
				_ = os.Remove(logPath) // the broker keeps its open descriptor; nobody reads this again
				printJSON(out, map[string]any{"ok": true, "id": a.id, "pid": cmd.Process.Pid})
				return 0
			}
		}
	}
}

type listedBroker struct {
	ID         string   `json:"id"`
	SessionID  string   `json:"sessionId"`
	ProjectID  string   `json:"projectId"`
	Root       string   `json:"root"`
	Title      string   `json:"title"`
	TrustKeys  []string `json:"trustKeys"`
	TrustLevel string   `json:"trustLevel"`
	// Claude: the binary was started allowing bypass mode. agy: it was started with
	// --dangerously-skip-permissions (what the app shows for a live agy session).
	AllowBypass   bool               `json:"allowBypass"`
	Harness       string             `json:"harness"`
	StartedAt     time.Time          `json:"startedAt"`
	Pid           int                `json:"pid"`
	Live          bool               `json:"live"`
	Reachable     bool               `json:"reachable"`
	Attached      bool               `json:"attached"`
	Exited        bool               `json:"exited"`
	ExitCode      int                `json:"exitCode"`
	NextSeq       uint64             `json:"nextSeq"`
	DataDir       string             `json:"dataDir,omitempty"` // agy: its data directory on this host; absent from an older helper
	Binary        string             `json:"binary,omitempty"`  // grok: the real path of the binary it started; absent for the others
	LaunchProfile *launchProfileHome `json:"launchProfile,omitempty"`
}

// runAgentList is `helper agent-list --profile <hash>`: one JSON object with this
// profile's brokers, and the stop records (stopRecords) of brokers whose stop had to SIGKILL
// their binary. A broker or record of another profile never appears.
func runAgentList(args []string, out, stderr io.Writer) int {
	a, err := parseAgentArgs(args, true, false)
	if err != nil || a.id != "" {
		fmt.Fprintln(stderr, "usage: agent-list --profile <hash>")
		return 2
	}
	list := []listedBroker{}
	records := []stopRecord{}
	root, err := brokerRoot(a.profile, false)
	if err == nil {
		records = listStopRecords(root, a.profile)
		for _, b := range listBrokers(root) {
			if b.Meta.ProfileHash != a.profile {
				continue
			}
			list = append(list, listedBroker{
				ID: b.Meta.ID, SessionID: b.Meta.SessionID, ProjectID: b.Meta.ProjectID, Root: b.Meta.ProjectRoot, Title: b.Meta.Title, TrustKeys: b.Meta.TrustKeys, TrustLevel: b.Meta.TrustLevel, AllowBypass: b.Meta.AllowBypass, DataDir: b.Meta.DataDir, Binary: b.Meta.Binary, Harness: b.Meta.Harness,
				StartedAt: b.Meta.StartedAt, Pid: b.Meta.Pid, Live: b.Live, Reachable: b.Reachable,
				Attached: b.Reply.Attached, Exited: b.Reply.Exited, ExitCode: b.Reply.ExitCode, NextSeq: b.Reply.NextSeq,
				LaunchProfile: b.Meta.LaunchProfile,
			})
		}
	} else if !os.IsNotExist(err) {
		fmt.Fprintln(stderr, "agent-list:", err)
		return 1
	}
	sort.Slice(list, func(i, j int) bool {
		if !list[i].StartedAt.Equal(list[j].StartedAt) {
			return list[i].StartedAt.Before(list[j].StartedAt)
		}
		return list[i].ID < list[j].ID
	})
	printJSON(out, map[string]any{"brokers": list, "stopRecords": records})
	return 0
}

// runAgentStop is `helper agent-stop --profile <hash> --id <id>`: it asks the broker to
// end its binary and remove itself, and returns once the directory is gone. An unknown
// id, or one of another profile, changes nothing.
func runAgentStop(args []string, out, stderr io.Writer) int {
	a, err := parseAgentArgs(args, true, true)
	if err != nil {
		fmt.Fprintln(stderr, "usage: agent-stop --profile <hash> --id <id>:", err)
		return 2
	}
	dir, meta, err := readBrokerMeta(a.profile, a.id)
	if err != nil {
		fmt.Fprintln(stderr, "agent-stop:", err)
		return 1
	}
	conn, _, _, err := dialBroker(dir, brokerRequest{Op: "stop"})
	switch {
	case err == nil:
		conn.Close()
	case socketDead(err):
		_ = os.RemoveAll(dir) // it crashed: the pid, if alive, is someone else's
	case processAlive(meta.Pid):
		// No socket but a live process: a broker that is already stopping removes its own
		// directory when its binary is gone; wait for that, never remove it from here.
		if !waitGone(dir, stopTimeout) {
			fmt.Fprintln(stderr, "agent-stop: the broker is running but does not answer:", err)
			return 1
		}
	default:
		_ = os.RemoveAll(dir) // a dead broker's leftovers, in a directory this user owns
	}
	deadline := time.Now().Add(stopTimeout)
	for {
		if _, err := os.Lstat(dir); os.IsNotExist(err) {
			printJSON(out, map[string]any{"ok": true, "id": a.id})
			return 0
		}
		if time.Now().After(deadline) {
			fmt.Fprintln(stderr, "agent-stop: the broker did not finish in time")
			return 1
		}
		time.Sleep(25 * time.Millisecond)
	}
}

// runAgentCollect is `helper agent-collect --profile <hash>`: it removes this profile's
// brokers whose binary has ended or whose process is gone, and nothing else.
func runAgentCollect(args []string, out, stderr io.Writer) int {
	a, err := parseAgentArgs(args, true, false)
	if err != nil || a.id != "" {
		fmt.Fprintln(stderr, "usage: agent-collect --profile <hash>")
		return 2
	}
	collected := []string{}
	if root, err := brokerRoot(a.profile, false); err == nil {
		for _, d := range collectBrokers(root, a.profile) {
			collected = append(collected, filepath.Base(d))
		}
		pruneStopRecords(root, a.profile, time.Now().Add(-stopRecordKeep))
	} else if !os.IsNotExist(err) {
		fmt.Fprintln(stderr, "agent-collect:", err)
		return 1
	}
	printJSON(out, map[string]any{"collected": collected})
	return 0
}

// runAgentSession is `helper agent-session --profile <hash> --id <id> --session <sid>`: it
// records the harness's own session id in the broker's metadata (a Codex thread id exists only
// once the thread has started), so any later process can resume the session from `agent-list`.
func runAgentSession(args []string, out, stderr io.Writer) int {
	a, err := parseAgentArgs(args, true, true, true)
	if err != nil {
		fmt.Fprintln(stderr, "usage: agent-session --profile <hash> --id <id> --session <sid>:", err)
		return 2
	}
	dir, _, err := readBrokerMeta(a.profile, a.id)
	if err != nil {
		fmt.Fprintln(stderr, "agent-session:", err)
		return 1
	}
	conn, _, rep, err := dialBroker(dir, brokerRequest{Op: "session", SessionID: a.session, StartedAt: a.startedAt})
	if err != nil {
		fmt.Fprintln(stderr, "agent-session: no such broker:", err)
		return 1
	}
	conn.Close()
	if !rep.OK {
		fmt.Fprintln(stderr, "agent-session:", rep.Error)
		return 1
	}
	printJSON(out, map[string]any{"ok": true, "id": a.id, "sessionId": a.session})
	return 0
}

// Why a Pi or Claude start is refused. Fixed words, never a path: the app maps each to the sentence its tab
// shows (piRefusal in electron/main/agent/host/pi/refusal.ts, claudeRefusal in
// electron/main/agent/host/claude/refusal.ts).
const (
	piRefusedNotFound       = "pi-refused: not-found"
	piRefusedUnreadable     = "pi-refused: version-unreadable"
	piRefusedTooOld         = "pi-refused: too-old" // followed by the host's version and the floor
	claudeRefusedNotFound   = "claude-refused: not-found"
	claudeRefusedUnreadable = "claude-refused: version-unreadable"
	claudeRefusedTooOld     = "claude-refused: too-old" // followed by the host's version and the floor
	harnessVersionTimeout   = 15 * time.Second
)

// versionRefusals are the fixed words of one harness's version check.
type versionRefusals struct{ notFound, unreadable, tooOld string }

var (
	piVersionRefusals     = versionRefusals{piRefusedNotFound, piRefusedUnreadable, piRefusedTooOld}
	claudeVersionRefusals = versionRefusals{claudeRefusedNotFound, claudeRefusedUnreadable, claudeRefusedTooOld}
)

// checkHarnessVersion is the version check of a start, for the harnesses whose spec names a floor (validate requires
// one for Pi and Claude), and "" for any other harness.
func checkHarnessVersion(spec agentSpec, profileEnv []string) string {
	switch spec.Harness {
	case "pi":
		if profileEnv != nil {
			return checkVersion("pi", profileEnv, spec.MinVersion, piVersionRefusals)
		}
		return checkPi(spec.MinVersion)
	case "claude":
		if profileEnv != nil {
			return checkVersion("claude", profileEnv, spec.MinVersion, claudeVersionRefusals)
		}
		return checkClaude(spec.MinVersion)
	}
	return ""
}

// checkPi runs `pi --version` under the environment Pi would start with (D4: Pi has no
// handshake, so its version is checked at every start) and returns why the start is refused, or
// "" when this Pi is at least minVersion. A Pi newer than tested is allowed.
func checkPi(minVersion string) string {
	return checkVersion("pi", piEnv(os.Environ()), minVersion, piVersionRefusals)
}

// checkClaude runs `claude --version` under the environment the broker starts Claude with: the app's SDK speaks a
// protocol the CLI must be at least as new as (the SDK's claudeCodeVersion), and the CLI is the host's own, found on
// its login PATH. A newer CLI is allowed.
func checkClaude(minVersion string) string {
	return checkVersion("claude", claudeEnv(os.Environ()), minVersion, claudeVersionRefusals)
}

// checkVersion runs `<name> --version` (found on PATH) with env, from /, in its own process group, for at most
// harnessVersionTimeout and 4 KB of output, and compares the leading major.minor.patch of its first line with
// minVersion. It returns why the start is refused, or "" when the binary is at least minVersion.
func checkVersion(name string, env []string, minVersion string, words versionRefusals) string {
	need, ok := parsePiVersion(minVersion)
	if !ok {
		return words.unreadable
	}
	bin, err := exec.LookPath(name)
	if err != nil {
		return words.notFound
	}
	cmd := exec.Command(bin, "--version")
	cmd.Env = env
	cmd.Dir = "/"
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var out bytes.Buffer
	cmd.Stdout = &limitedWriter{w: &out, n: 4096}
	if err := cmd.Start(); err != nil {
		return words.unreadable
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err = <-done:
	case <-time.After(harnessVersionTimeout):
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-done
		return words.unreadable
	}
	if err != nil {
		return words.unreadable // typically a missing interpreter: the binary cannot run at all
	}
	first, _, _ := strings.Cut(strings.TrimSpace(out.String()), "\n")
	have, ok := parsePiVersion(first)
	if !ok {
		return words.unreadable
	}
	if !piVersionAtLeast(have, need) {
		return fmt.Sprintf("%s %d.%d.%d %d.%d.%d", words.tooOld, have[0], have[1], have[2], need[0], need[1], need[2])
	}
	return ""
}

// limitedWriter keeps at most n bytes and drops the rest.
type limitedWriter struct {
	w io.Writer
	n int
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	if l.n > 0 {
		k := min(len(p), l.n)
		_, _ = l.w.Write(p[:k])
		l.n -= k
	}
	return len(p), nil
}
