package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// dialBroker connects to the broker in dir and sends one request.
func dialBroker(dir string, req brokerRequest) (net.Conn, *bufio.Reader, brokerReply, error) {
	key, err := os.ReadFile(filepath.Join(dir, brokerKeyName))
	if err != nil {
		return nil, nil, brokerReply{}, err
	}
	req.Key = strings.TrimSpace(string(key))
	conn, err := net.DialTimeout("unix", filepath.Join(dir, brokerSocketName), 5*time.Second)
	if err != nil {
		return nil, nil, brokerReply{}, err
	}
	// A broker that accepts and never answers must not hang the caller.
	_ = conn.SetDeadline(time.Now().Add(10 * time.Second))
	raw, _ := json.Marshal(req)
	if _, err := conn.Write(append(raw, '\n')); err != nil {
		conn.Close()
		return nil, nil, brokerReply{}, err
	}
	r := bufio.NewReaderSize(conn, 64<<10)
	line, err := r.ReadBytes('\n')
	if err != nil {
		conn.Close()
		return nil, nil, brokerReply{}, err
	}
	var rep brokerReply
	if err := json.Unmarshal(line, &rep); err != nil {
		conn.Close()
		return nil, nil, brokerReply{}, err
	}
	_ = conn.SetDeadline(time.Time{})
	return conn, r, rep, nil
}

// runAgentBridge is `helper agent-bridge --profile <hash> --id <id> --from <seq>`:
// the remote end of a channel. The broker's directory is derived here, never taken as
// a path. It prints the broker's reply, then relays broker frames to out and lines
// from in to the broker. When its input ends it closes its side, which frees the
// broker for the next client; that never reaches the binary's stdin.
func runAgentBridge(args []string, in io.Reader, out, stderr io.Writer) int {
	var profile, id string
	var from uint64
	for i := 0; i+1 < len(args); i += 2 {
		switch args[i] {
		case "--profile":
			profile = args[i+1]
		case "--id":
			id = args[i+1]
		case "--from":
			n, err := strconv.ParseUint(args[i+1], 10, 64)
			if err != nil {
				fmt.Fprintln(stderr, "agent-bridge: bad --from")
				return 2
			}
			from = n
		default:
			fmt.Fprintf(stderr, "agent-bridge: unknown argument %q\n", args[i])
			return 2
		}
	}
	if len(args)%2 != 0 || !brokerIDRE.MatchString(id) {
		fmt.Fprintln(stderr, "usage: agent-bridge --profile <hash> --id <id> --from <seq>")
		return 2
	}
	dir, _, err := readBrokerMeta(profile, id)
	if err != nil {
		fmt.Fprintln(stderr, "agent-bridge:", err)
		return 1
	}
	conn, r, rep, err := dialBroker(dir, brokerRequest{Op: "attach", From: from})
	if err != nil {
		fmt.Fprintln(stderr, "agent-bridge:", err)
		return 1
	}
	defer conn.Close()
	raw, _ := json.Marshal(rep)
	fmt.Fprintf(out, "%s\n", raw)
	if !rep.OK {
		return 1
	}
	go func() {
		_, _ = io.Copy(conn, in)
		if uc, ok := conn.(*net.UnixConn); ok {
			_ = uc.CloseWrite()
		}
	}()
	if _, err := io.Copy(out, r); err != nil {
		return 1
	}
	return 0
}

// agentInvocation dispatches the agent-* subcommands before anything else starts.
func agentInvocation(argv []string, in io.Reader, out, stderr io.Writer) (int, bool) {
	if len(argv) < 2 {
		return 0, false
	}
	switch argv[1] {
	case "agent-broker":
		return runAgentBroker(argv[2:], in, stderr), true
	case "agent-bridge":
		return runAgentBridge(argv[2:], in, out, stderr), true
	case "agent-start":
		return runAgentStart(argv[2:], in, out, stderr), true
	case "agent-list":
		return runAgentList(argv[2:], out, stderr), true
	case "agent-stop":
		return runAgentStop(argv[2:], out, stderr), true
	case "agent-trust":
		return runAgentTrust(argv[2:], out, stderr), true
	case "agent-threads":
		return runAgentThreads(argv[2:], out, stderr), true
	case "agent-profile-resolve":
		return runAgentProfileResolve(argv[2:], in, out, stderr), true
	case "agent-profile-threads":
		return runAgentProfileThreads(argv[2:], in, out, stderr), true
	case "agent-profile-claude-session":
		return runAgentProfileClaudeSession(argv[2:], in, out, stderr), true
	case "agent-profile-pi-history":
		return runAgentProfilePiHistory(argv[2:], in, out, stderr), true
	case "agent-profile-pi-login":
		return runAgentProfilePiLogin(argv[2:], in, out, stderr), true
	case "agent-profile-grok-login":
		return runAgentProfileGrokLogin(argv[2:], in, out, stderr), true
	case "agent-profile-agy-login":
		return runAgentProfileAgyLogin(argv[2:], in, out, stderr), true
	case "agent-profile-agy-fork":
		return runAgentProfileAgyFork(argv[2:], in, out, stderr), true
	case "agent-profile-agy-usage":
		return runAgentProfileAgyUsage(argv[2:], in, out, stderr), true
	case "agent-profile-trust":
		return runAgentProfileTrust(argv[2:], in, out, stderr), true
	case "agent-profile-account":
		return runAgentProfileAccount(argv[2:], in, out, stderr), true
	case "agent-profile-login":
		return runAgentProfileLogin(argv[2:], in, out, stderr), true
	case "agent-profile-claude-login":
		return runAgentProfileClaudeLogin(argv[2:], in, out, stderr), true
	case "agent-profile-claude-terminal":
		return runAgentProfileClaudeTerminal(argv[2:], in, out, stderr), true
	case "agent-profile-terminal":
		return runAgentProfileTerminal(argv[2:], in, out, stderr), true
	case "agent-which":
		return runAgentWhich(argv[2:], out, stderr), true
	case "agent-thread-action":
		return runAgentThreadAction(argv[2:], out, stderr), true
	case "agent-history":
		return runAgentHistory(argv[2:], out, stderr), true
	case "agent-rename":
		return runAgentRename(argv[2:], out, stderr), true
	case "agent-files":
		return runAgentFiles(argv[2:], out, stderr), true
	case "agent-fork":
		return runAgentFork(argv[2:], out, stderr), true
	case "agent-usage":
		return runAgentUsage(argv[2:], out, stderr), true
	case "agent-harness-config":
		return runAgentHarnessConfig(argv[2:], out, stderr), true
	case "agent-session":
		return runAgentSession(argv[2:], out, stderr), true
	case "agent-collect":
		return runAgentCollect(argv[2:], out, stderr), true
	}
	return 0, false
}
