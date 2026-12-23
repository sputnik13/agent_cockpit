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
	profile, id, session string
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
	if _, err = resolveSpecPaths(spec); err != nil {
		fmt.Fprintln(stderr, "agent-start:", err)
		return 2
	}
	if spec.Harness == "pi" {
		if refusal := checkPi(spec.MinVersion); refusal != "" {
			fmt.Fprintln(stderr, "agent-start:", refusal)
			return 1
		}
	}
	if _, err = exec.LookPath(spec.Harness); err != nil {
		fmt.Fprintln(stderr, "agent-start:", err)
		return 1
	}
	root, err := brokerRoot(spec.ProfileHash, true)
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
	deadline := time.After(startTimeout)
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
	AllowBypass bool      `json:"allowBypass"`
	Harness     string    `json:"harness"`
	StartedAt   time.Time `json:"startedAt"`
	Pid         int       `json:"pid"`
	Live        bool      `json:"live"`
	Reachable   bool      `json:"reachable"`
	Attached    bool      `json:"attached"`
	Exited      bool      `json:"exited"`
	ExitCode    int       `json:"exitCode"`
	NextSeq     uint64    `json:"nextSeq"`
	DataDir     string    `json:"dataDir,omitempty"` // agy: its data directory on this host; absent from an older helper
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
				ID: b.Meta.ID, SessionID: b.Meta.SessionID, ProjectID: b.Meta.ProjectID, Root: b.Meta.ProjectRoot, Title: b.Meta.Title, TrustKeys: b.Meta.TrustKeys, TrustLevel: b.Meta.TrustLevel, AllowBypass: b.Meta.AllowBypass, DataDir: b.Meta.DataDir, Harness: b.Meta.Harness,
				StartedAt: b.Meta.StartedAt, Pid: b.Meta.Pid, Live: b.Live, Reachable: b.Reachable,
				Attached: b.Reply.Attached, Exited: b.Reply.Exited, ExitCode: b.Reply.ExitCode, NextSeq: b.Reply.NextSeq,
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
	conn, _, rep, err := dialBroker(dir, brokerRequest{Op: "session", SessionID: a.session})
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

// Why a Pi start is refused. Fixed words, never a path: the app maps each to the sentence its tab
// shows (piRefusal in electron/main/agent/host/pi/refusal.ts).
const (
	piRefusedNotFound   = "pi-refused: not-found"
	piRefusedUnreadable = "pi-refused: version-unreadable"
	piRefusedTooOld     = "pi-refused: too-old" // followed by the host's version and the floor
	piVersionTimeout    = 15 * time.Second
)

// checkPi runs `pi --version` under the environment Pi would start with (D4: Pi has no
// handshake, so its version is checked at every start) and returns why the start is refused, or
// "" when this Pi is at least minVersion. A Pi newer than tested is allowed.
func checkPi(minVersion string) string {
	need, ok := parsePiVersion(minVersion)
	if !ok {
		return piRefusedUnreadable
	}
	bin, err := exec.LookPath("pi")
	if err != nil {
		return piRefusedNotFound
	}
	cmd := exec.Command(bin, "--version")
	cmd.Env = piEnv(os.Environ())
	cmd.Dir = "/"
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	var out bytes.Buffer
	cmd.Stdout = &limitedWriter{w: &out, n: 4096}
	if err := cmd.Start(); err != nil {
		return piRefusedUnreadable
	}
	done := make(chan error, 1)
	go func() { done <- cmd.Wait() }()
	select {
	case err = <-done:
	case <-time.After(piVersionTimeout):
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		<-done
		return piRefusedUnreadable
	}
	if err != nil {
		return piRefusedUnreadable // typically node is missing: pi cannot run at all
	}
	first, _, _ := strings.Cut(strings.TrimSpace(out.String()), "\n")
	have, ok := parsePiVersion(first)
	if !ok {
		return piRefusedUnreadable
	}
	if !piVersionAtLeast(have, need) {
		return fmt.Sprintf("%s %d.%d.%d %d.%d.%d", piRefusedTooOld, have[0], have[1], have[2], need[0], need[1], need[2])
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
