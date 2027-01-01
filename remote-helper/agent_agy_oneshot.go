package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"sort"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"
)

// agy's earlier sessions, a fork and the plan limits (wave A3, ranks 34, 35 and 37 of
// docs/design/agent-harness-inventory.md), each a short command of its own on THIS host, never
// through a broker:
//
//   - `agent-threads agy <dir>` runs a short `agy acp` that sends `initialize` and `session/list`
//     with the directory (agy filters by exact directory; the answer is filtered again here). No
//     session is created, loaded or prompted, so the lister never holds one.
//   - `agent-fork agy <dir> <session id>` runs a short `agy acp` that sends `initialize` and
//     `session/fork` (a new session id with the whole conversation, no model call) and prints the
//     new id; the app then starts a new broker that loads it. The source's own broker binds one
//     session, so the fork cannot go through its proxy. Nothing else is sent: no mode, no config
//     option, no `_meta`, so a fork never changes a permission mode.
//   - `agent-usage agy` runs `agy usage --json` (outside ACP, no model call) in an empty directory
//     of its own and prints only the figures: per model group its name, the models it names, and a
//     five-hour and a weekly window of the fraction left and the reset time. Nothing else agy
//     prints (an account address, a conversation id) leaves the helper.
//
// agy's own text (stderr, an error's message) is never printed: an error is told by its code.

// agyOneShotTimeout bounds every short agy run (a variable so a test can shorten it).
var agyOneShotTimeout = 20 * time.Second

// After a short `agy acp` that answered was asked to end (stdin closed): how long it has to end on
// its own before its process group is sent SIGTERM, and then SIGKILL (variables for tests). One
// that did not answer in time is killed at once.
var (
	agyOneShotEndWait  = 3 * time.Second
	agyOneShotTermWait = 2 * time.Second
)

// agyUsageWaitDelay bounds how long `agy usage` may keep its output open after it ended or was
// killed (a child of it in another process group holding stdout): the run is then not waited for.
var agyUsageWaitDelay = 2 * time.Second

const (
	agyOneShotLine    = 4 << 20 // longest line read from a short agy
	agyListPages      = 5
	agyUsageMaxOutput = 1 << 20
	agyUsageGroups    = 20
	agyUsageModels    = 50
	agyNameRunes      = 100
)

// acpOneShotMethods is every method the helper's own short `agy acp` (and short `grok agent stdio`) sends, on purpose: session/list and
// session/fork are sent only here, never by a view (the agy acpTable refuses them from a view, and the
// adapter's ACP_CLIENT_REQUESTS does not hold them). No session/new, session/load, session/prompt,
// session/set_mode, session/set_config_option or authenticate.
var acpOneShotMethods = map[string]bool{"initialize": true, "session/list": true, "session/fork": true}

// agyCaller sends one request on a short agy and waits for its answer.
type agyCaller func(method string, params any) (json.RawMessage, error)

// agyRefusal is agy's error answer, kept by its code only (its message may name the account).
type agyRefusal struct{ code int }

func (e agyRefusal) Error() string {
	switch e.code {
	case -32000:
		return "agy is not signed in on this host"
	case -32002:
		return "agy does not have this conversation on this host"
	case -32601:
		return "this agy does not know the request"
	}
	return fmt.Sprintf("agy refused the request (code %d)", e.code)
}

var agyMinVersion = [3]int{1, 5, 30}

// acpOneShotHarness is what the short ACP run needs of one harness: how to find and start it, how its
// refusals and its own failures are told, and how its initialize answer is checked. agy's is
// agyOneShotHarness; grok's is grokOneShotHarness (agent_grok_oneshot.go).
type acpOneShotHarness struct {
	name      string
	find      func() (string, error)
	argv      []string
	env       func([]string) []string
	refusal   func(code int) error
	checkInit func(raw json.RawMessage, need string) error
}

var agyOneShotHarness = acpOneShotHarness{
	name: "agy",
	find: func() (string, error) {
		bin, err := exec.LookPath("agy")
		if err != nil {
			return "", errors.New("agy was not found on this host")
		}
		return bin, nil
	},
	argv:      []string{"acp"},
	env:       agyEnv,
	refusal:   func(code int) error { return agyRefusal{code} },
	checkInit: checkAgyOneShotInit,
}

// agyOneShot is acpOneShot for agy.
func agyOneShot(dir, need string, work func(call agyCaller) error) error {
	return acpOneShot(agyOneShotHarness, dir, need, work)
}

// acpOneShot starts the harness's ACP server in dir (`agy acp`, never with
// --dangerously-skip-permissions; grok's fixed argv and Ask environment), sends initialize, checks
// the protocol, the version and the session capability `need` ("list" or "fork"), then lets work
// send the methods of acpOneShotMethods. The harness's requests are answered "method not
// found" (no prompt runs, so none is expected); its notifications are dropped. The whole run shares
// one time limit, which every write is held to too (one writer goroutine: an agy that never reads
// its input cannot block a call past it); agy is then asked to end (stdin closed), and its process
// group is killed if it does not, at once when the time limit passed.
func acpOneShot(h acpOneShotHarness, dir, need string, work func(call agyCaller) error) error {
	return acpOneShotContext(context.Background(), h, dir, need, work)
}

func acpOneShotContext(parent context.Context, h acpOneShotHarness, dir, need string, work func(call agyCaller) error) error {
	bin, err := h.find()
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(parent, agyOneShotTimeout)
	defer cancel()
	cmd := exec.Command(bin, h.argv...)
	cmd.Dir = dir
	cmd.Env = h.env(os.Environ())
	cmd.Stderr = io.Discard
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return errors.New(h.name + " could not be started")
	}
	exited := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(exited)
	}()
	defer func() {
		in.Close()
		if ctx.Err() != nil {
			// It did not answer in time (or never read its input): no grace.
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			<-exited
			return
		}
		select {
		case <-exited:
		case <-time.After(agyOneShotEndWait):
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGTERM)
			select {
			case <-exited:
			case <-time.After(agyOneShotTermWait):
				_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
				<-exited
			}
		}
	}()
	// One goroutine writes agy's input, in order; a write waits for it only until the time limit,
	// so a blocked pipe never holds a caller (closing stdin above ends a write in progress).
	writes := make(chan []byte, 16)
	go func() {
		for {
			select {
			case raw := <-writes:
				if _, err := in.Write(raw); err != nil {
					return
				}
			case <-ctx.Done():
				return
			}
		}
	}()
	write := func(v map[string]any) {
		v["jsonrpc"] = "2.0"
		raw, _ := json.Marshal(v)
		select {
		case writes <- append(raw, '\n'):
		case <-ctx.Done():
		}
	}
	type msg struct {
		ID     json.RawMessage `json:"id"`
		Method string          `json:"method"`
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Code int `json:"code"`
		} `json:"error"`
	}
	answers := make(chan msg, 8)
	ended := make(chan error, 1)
	go func() {
		r := bufio.NewReaderSize(out, 64<<10)
		for {
			line, err := readBoundedLine(r, agyOneShotLine)
			if len(line) > 0 {
				var m msg
				if json.Unmarshal(line, &m) == nil {
					switch {
					case m.Method != "" && len(m.ID) > 0 && string(m.ID) != "null":
						// A request of agy's: nothing here answers one.
						write(map[string]any{"id": m.ID, "error": map[string]any{"code": -32601, "message": "method not found"}})
					case m.Method == "" && len(m.ID) > 0:
						select {
						case answers <- m:
						case <-ctx.Done():
							return
						}
					}
				}
			}
			if err != nil {
				ended <- errors.New(h.name + " ended before answering")
				return
			}
		}
	}()
	next := 0
	call := func(method string, params any) (json.RawMessage, error) {
		if !acpOneShotMethods[method] {
			return nil, fmt.Errorf("the helper does not send %s to %s", method, h.name)
		}
		next++
		id := fmt.Sprintf(`"cockpit-%d"`, next)
		write(map[string]any{"id": json.RawMessage(id), "method": method, "params": params})
		answer := func(m msg) (json.RawMessage, error) {
			if m.Error != nil {
				return nil, h.refusal(m.Error.Code)
			}
			return m.Result, nil
		}
		for {
			select {
			case m := <-answers:
				if string(m.ID) == id {
					return answer(m)
				}
			case err := <-ended:
				ended <- err
				// agy may have ended right after answering: the reader queued every answer before it
				// told the end, so one ready here wins over the end.
				for {
					select {
					case m := <-answers:
						if string(m.ID) == id {
							return answer(m)
						}
						continue
					default:
					}
					break
				}
				return nil, err
			case <-ctx.Done():
				return nil, errors.New(h.name + " did not answer in time")
			}
		}
	}
	raw, err := call("initialize", map[string]any{
		"protocolVersion":    1,
		"clientCapabilities": map[string]any{},
		"clientInfo":         map[string]any{"name": "agent-cockpit", "title": "Agent Cockpit", "version": "1"},
	})
	if err != nil {
		return err
	}
	if err := h.checkInit(raw, need); err != nil {
		return err
	}
	return work(call)
}

// checkAgyOneShotInit refuses an agy that speaks another protocol, is older than the app's
// floor (AGY_MIN_VERSION) or does not announce the session capability the command needs.
func checkAgyOneShotInit(raw json.RawMessage, need string) error {
	var init struct {
		ProtocolVersion json.RawMessage `json:"protocolVersion"`
		AgentInfo       struct {
			Version string `json:"version"`
		} `json:"agentInfo"`
		AgentCapabilities struct {
			SessionCapabilities map[string]json.RawMessage `json:"sessionCapabilities"`
		} `json:"agentCapabilities"`
	}
	if json.Unmarshal(raw, &init) != nil || string(init.ProtocolVersion) != "1" {
		return errors.New("this agy speaks another protocol version")
	}
	v, ok := parsePiVersion(init.AgentInfo.Version)
	if !ok || !piVersionAtLeast(v, agyMinVersion) {
		return errors.New("this agy is older than 1.5.30")
	}
	c, ok := init.AgentCapabilities.SessionCapabilities[need]
	if !ok || string(c) == "null" || string(c) == "false" {
		return fmt.Errorf("this agy cannot %s sessions", need)
	}
	return nil
}

// readBoundedLine reads one line of at most max bytes; a longer one is skipped whole.
func readBoundedLine(r *bufio.Reader, max int) ([]byte, error) {
	var buf []byte
	over := false
	for {
		part, err := r.ReadSlice('\n')
		if !over {
			if len(buf)+len(part) > max {
				over, buf = true, nil
			} else {
				buf = append(buf, part...)
			}
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		if over {
			return nil, err
		}
		return bytes.TrimRight(buf, "\r\n"), err
	}
}

// plainText is s on one line, with control and format characters (bidi, zero-width) dropped,
// at most n runes. agy's own text, shown as it is otherwise.
func plainText(s string, n int) string {
	if !utf8.ValidString(s) {
		s = strings.ToValidUTF8(s, "")
	}
	s = strings.Map(func(r rune) rune {
		if unicode.Is(unicode.Cc, r) {
			return ' '
		}
		if unicode.Is(unicode.Cf, r) {
			return -1
		}
		return r
	}, s)
	return clipRunes(oneLine(s), n)
}

// ---- Earlier sessions (rank 34) ----

// agyThreads is the directory's agy sessions through session/list: only those whose own `cwd` is
// the directory (as given, or resolved), with an id agy makes (a lowercase UUID).
func agyThreads(root string, dirs []string) ([]threadInfo, error) {
	return agyThreadsWithHarness(agyOneShotHarness, root, dirs)
}

func agyThreadsWithHarness(h acpOneShotHarness, root string, dirs []string) ([]threadInfo, error) {
	var list []threadInfo
	err := acpOneShot(h, root, "list", func(call agyCaller) error {
		cursor := ""
		for page := 0; page < agyListPages && len(list) < maxThreads; page++ {
			params := map[string]any{"cwd": root}
			if cursor != "" {
				params["cursor"] = cursor
			}
			raw, err := call("session/list", params)
			if err != nil {
				return err
			}
			var res struct {
				Sessions []struct {
					SessionID string          `json:"sessionId"`
					Cwd       string          `json:"cwd"`
					Title     *string         `json:"title"`
					UpdatedAt json.RawMessage `json:"updatedAt"`
				} `json:"sessions"`
				NextCursor *string `json:"nextCursor"`
			}
			if err := json.Unmarshal(raw, &res); err != nil {
				return errors.New("agy answered session/list with something else")
			}
			for _, s := range res.Sessions {
				if !agySessionIDRE.MatchString(s.SessionID) || !slicesContains(dirs, s.Cwd) {
					continue
				}
				title := ""
				if s.Title != nil {
					title = plainText(*s.Title, maxTitleRunes)
				}
				list = append(list, threadInfo{ID: s.SessionID, Title: title, UpdatedAt: agyTimeMs(s.UpdatedAt)})
			}
			if res.NextCursor == nil || *res.NextCursor == "" || *res.NextCursor == cursor {
				break
			}
			cursor = *res.NextCursor
		}
		return nil
	})
	return list, err
}

// agyTimeMs is an ACP time as ms since the epoch: an RFC 3339 text, or a number of seconds (ms
// when it is that large). 0 when it is neither.
func agyTimeMs(raw json.RawMessage) int64 {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		if t, err := time.Parse(time.RFC3339Nano, s); err == nil {
			return t.UnixMilli()
		}
		return 0
	}
	var f float64
	if json.Unmarshal(raw, &f) == nil && f > 0 && !math.IsInf(f, 0) {
		if f < 1e12 {
			return int64(f * 1000)
		}
		return int64(f)
	}
	return 0
}

// ---- Fork (rank 37) ----

// runAgentFork is `helper agent-fork agy <absolute directory> <session id>`: a short agy forks the
// session (session/fork in the resolved directory, no MCP server) and the new id is printed.
func runAgentFork(args []string, out, stderr io.Writer) int {
	if len(args) != 3 || args[0] != "agy" || !agySessionIDRE.MatchString(args[2]) {
		fmt.Fprintln(stderr, "usage: agent-fork agy <absolute directory> <agy session id>")
		return 2
	}
	root, ok := threadsRoot("agent-fork", args[1], stderr)
	if !ok {
		return 2
	}
	return agyForkAnswer(agyOneShotHarness, root, args[2], nil, out, stderr)
}

func agyForkAnswer(h acpOneShotHarness, root, source string, profile *launchProfileHome, out, stderr io.Writer) int {
	var forked string
	err := acpOneShot(h, root, "fork", func(call agyCaller) error {
		raw, err := call("session/fork", map[string]any{"sessionId": source, "cwd": root, "mcpServers": []any{}})
		if err != nil {
			return err
		}
		var res struct {
			SessionID string `json:"sessionId"`
		}
		if json.Unmarshal(raw, &res) != nil || !agySessionIDRE.MatchString(res.SessionID) || res.SessionID == source {
			return errors.New("agy answered the fork with a session id the cockpit does not accept")
		}
		forked = res.SessionID
		return nil
	})
	if err == nil && profile != nil {
		err = verifyLaunchProfileHome(*profile)
	}
	if err != nil {
		fmt.Fprintln(stderr, "agent-fork:", err)
		return 1
	}
	printJSON(out, map[string]any{"ok": true, "sessionId": forked})
	return 0
}

// ---- Plan limits (rank 35) ----

type agyWindow struct {
	Remaining float64 `json:"remaining"`
	ResetsAt  int64   `json:"resetsAt,omitempty"` // seconds since the epoch
}

type agyUsageGroup struct {
	Name     string     `json:"name"`
	Models   []string   `json:"models"`
	FiveHour *agyWindow `json:"fiveHour,omitempty"`
	Weekly   *agyWindow `json:"weekly,omitempty"`
}

// runAgentUsage is `helper agent-usage agy`: `agy usage --json` and its figures only.
func runAgentUsage(args []string, out, stderr io.Writer) int {
	if len(args) != 1 || args[0] != "agy" {
		fmt.Fprintln(stderr, "usage: agent-usage agy")
		return 2
	}
	return agyUsageAnswer(agyEnv(os.Environ()), nil, out, stderr)
}

func agyUsageAnswer(env []string, profile *launchProfileHome, out, stderr io.Writer) int {
	raw, err := agyUsageOutput(env)
	if err != nil {
		fmt.Fprintln(stderr, "agent-usage:", err)
		return 1
	}
	groups, err := agyUsageGroupsOf(raw)
	if err == nil && profile != nil {
		err = verifyLaunchProfileHome(*profile)
	}
	if err != nil {
		fmt.Fprintln(stderr, "agent-usage:", err)
		return 1
	}
	printJSON(out, map[string]any{"ok": true, "groups": groups})
	return 0
}

// agyUsageOutput runs `agy usage --json` in an empty directory of its own, removed after: whether
// agy leaves a conversation for it is not known, and one would name that directory, which no
// project lists.
func agyUsageOutput(env []string) ([]byte, error) {
	bin, err := exec.LookPath("agy")
	if err != nil {
		return nil, errors.New("agy was not found on this host")
	}
	dir, err := os.MkdirTemp("", "cockpit-agy-usage-")
	if err != nil {
		return nil, errors.New("no directory to run agy usage in")
	}
	defer os.RemoveAll(dir)
	ctx, cancel := context.WithTimeout(context.Background(), agyOneShotTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, bin, "usage", "--json")
	cmd.Dir = dir
	cmd.Env = env
	cmd.Stdin = nil
	cmd.Stderr = io.Discard
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	// A child of agy that left its process group and holds stdout open must not hold this run past
	// the limit: once agy ended (or was killed), its output is waited for only this long.
	cmd.WaitDelay = agyUsageWaitDelay
	var buf limitedBuffer
	buf.max = agyUsageMaxOutput
	cmd.Stdout = &buf
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			return nil, errors.New("agy usage did not finish in time")
		}
		// agy ended well and only its output stayed open (exec.ErrWaitDelay): what it printed before
		// it ended is kept, and is checked as any other answer.
		if !errors.Is(err, exec.ErrWaitDelay) {
			return nil, errors.New("agy usage failed")
		}
	}
	if buf.over {
		return nil, errors.New("agy usage printed too much")
	}
	return buf.b.Bytes(), nil
}

type limitedBuffer struct {
	b    bytes.Buffer
	max  int
	over bool
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	if l.b.Len()+len(p) > l.max {
		l.over = true
		return len(p), nil
	}
	return l.b.Write(p)
}

var (
	agyGroupListKeys  = []string{"groups", "modelGroups", "model_groups", "quotas", "quota", "usage", "limits"}
	agyGroupNameKeys  = []string{"name", "displayName", "display_name", "group", "title", "label"}
	agyBucketSetKeys  = []string{"buckets", "windows", "quotas", "limits"}
	agyBucketNameKeys = []string{"window", "name", "type", "period", "id", "bucket"}
	agyModelKeys      = []string{"models", "modelIds", "model_ids"}
	agyFiveHourNames  = map[string]bool{"5h": true, "five_hour": true, "fivehour": true, "5_hour": true, "5hour": true, "five-hour": true}
	agyWeeklyNames    = map[string]bool{"weekly": true, "week": true, "7d": true, "seven_day": true, "sevenday": true, "seven-day": true}
)

// agyUsageGroupsOf reads `agy usage --json` (shape recorded only in outline, P: groups such as
// "Gemini Models" and "Claude and GPT models", each with a `weekly` and a `5h` bucket of
// `remaining_fraction` and `reset_time`), tolerantly: the groups as a list under a known key, a
// list at the top, or a map of name to group; a group's buckets as its own keys, or under a
// known key as a map or a list naming each window. A group with neither window is dropped; an
// answer with no group is an error.
func agyUsageGroupsOf(raw []byte) ([]agyUsageGroup, error) {
	var top any
	if json.Unmarshal(raw, &top) != nil {
		return nil, errors.New("agy usage printed something that is not JSON")
	}
	var named []struct {
		name string
		v    map[string]any
	}
	addList := func(list []any) {
		for _, e := range list {
			if o, ok := e.(map[string]any); ok {
				named = append(named, struct {
					name string
					v    map[string]any
				}{firstString(o, agyGroupNameKeys), o})
			}
		}
	}
	switch t := top.(type) {
	case []any:
		addList(t)
	case map[string]any:
		for _, k := range agyGroupListKeys {
			switch g := t[k].(type) {
			case []any:
				addList(g)
			case map[string]any:
				keys := make([]string, 0, len(g))
				for name := range g {
					keys = append(keys, name)
				}
				sort.Strings(keys)
				for _, name := range keys {
					if o, ok := g[name].(map[string]any); ok {
						n := firstString(o, agyGroupNameKeys)
						if n == "" {
							n = name
						}
						named = append(named, struct {
							name string
							v    map[string]any
						}{n, o})
					}
				}
			}
			if len(named) > 0 {
				break
			}
		}
		if len(named) == 0 {
			named = append(named, struct {
				name string
				v    map[string]any
			}{firstString(t, agyGroupNameKeys), t})
		}
	}
	// Every group is kept, also one with no window this reader can read: main picks the group of the model in use,
	// and "the only group" must mean the only one agy reported, never the only readable one.
	groups := []agyUsageGroup{}
	readable := false
	for _, n := range named {
		if len(groups) >= agyUsageGroups {
			break
		}
		g := agyUsageGroup{Name: plainText(n.name, agyNameRunes), Models: agyModelsOf(n.v)}
		agyBucketsOf(n.v, &g)
		readable = readable || g.FiveHour != nil || g.Weekly != nil
		groups = append(groups, g)
	}
	if !readable {
		return nil, errors.New("agy usage named no limit")
	}
	return groups, nil
}

func firstString(o map[string]any, keys []string) string {
	for _, k := range keys {
		if s, ok := o[k].(string); ok && s != "" {
			return s
		}
	}
	return ""
}

func agyModelsOf(o map[string]any) []string {
	out := []string{}
	for _, k := range agyModelKeys {
		list, ok := o[k].([]any)
		if !ok {
			continue
		}
		for _, e := range list {
			s, _ := e.(string)
			if m, ok := e.(map[string]any); ok {
				s = firstString(m, []string{"id", "modelId", "model_id", "value", "name"})
			}
			if s = plainText(s, agyNameRunes); s != "" && len(out) < agyUsageModels && !slicesContains(out, s) {
				out = append(out, s)
			}
		}
	}
	return out
}

func agyWindowKind(name string) string {
	n := strings.ToLower(strings.TrimSpace(name))
	switch {
	case agyFiveHourNames[n]:
		return "5h"
	case agyWeeklyNames[n]:
		return "weekly"
	}
	return ""
}

func agyBucketsOf(o map[string]any, g *agyUsageGroup) {
	put := func(kind string, b map[string]any) {
		w := agyWindowOf(b)
		if w == nil {
			return
		}
		if kind == "5h" && g.FiveHour == nil {
			g.FiveHour = w
		}
		if kind == "weekly" && g.Weekly == nil {
			g.Weekly = w
		}
	}
	keys := make([]string, 0, len(o))
	for k := range o {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if b, ok := o[k].(map[string]any); ok {
			if kind := agyWindowKind(k); kind != "" {
				put(kind, b)
			}
		}
	}
	for _, k := range agyBucketSetKeys {
		switch set := o[k].(type) {
		case map[string]any:
			names := make([]string, 0, len(set))
			for name := range set {
				names = append(names, name)
			}
			sort.Strings(names)
			for _, name := range names {
				if b, ok := set[name].(map[string]any); ok {
					put(agyWindowKind(name), b)
				}
			}
		case []any:
			for _, e := range set {
				if b, ok := e.(map[string]any); ok {
					put(agyWindowKind(firstString(b, agyBucketNameKeys)), b)
				}
			}
		}
	}
}

// agyWindowOf is a bucket's fraction left (0 to 1) and its reset time; nil without a fraction.
func agyWindowOf(b map[string]any) *agyWindow {
	var f float64
	found := false
	for _, k := range []string{"remaining_fraction", "remainingFraction"} {
		if v, ok := b[k].(float64); ok && !math.IsNaN(v) && !math.IsInf(v, 0) {
			f, found = v, true
			break
		}
	}
	if !found {
		return nil
	}
	w := &agyWindow{Remaining: math.Min(1, math.Max(0, f))}
	for _, k := range []string{"reset_time", "resetTime", "resets_at", "resetsAt"} {
		raw, err := json.Marshal(b[k])
		if b[k] == nil || err != nil {
			continue
		}
		if ms := agyTimeMs(raw); ms > 0 {
			w.ResetsAt = ms / 1000
			break
		}
	}
	return w
}
