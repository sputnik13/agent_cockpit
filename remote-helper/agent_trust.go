package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"
	"time"
)

// The Codex trust decision (proposal H13), made next to the binary so it works the same for a
// local and a remote helper: has the user rejected this project, and which paths does the
// app-server get a process-only `-c projects=...` override for. It mirrors the app's own
// `codex/trust.ts` plan; the app asks here before `agent-start` and passes the answer in the spec.

type repoLayout struct {
	real              string
	top, main, common string // "" is none
}

func realPathOf(p string) string {
	if r, err := filepath.EvalSymlinks(p); err == nil {
		return onDiskPath(r)
	}
	if a, err := filepath.Abs(p); err == nil {
		return a
	}
	return p
}

func readGitPointer(path string) string {
	// A trust check only needs a path. Opening nonblocking prevents a named pipe
	// in a checkout from stalling the broker before it starts.
	const maxPointerBytes = 16 * 1024
	file, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return ""
	}
	defer file.Close()
	info, err := file.Stat()
	if err != nil || !info.Mode().IsRegular() {
		return ""
	}
	raw, err := io.ReadAll(io.LimitReader(file, maxPointerBytes+1))
	if err != nil || len(raw) > maxPointerBytes {
		return ""
	}
	return strings.TrimSpace(string(raw))
}

var gitdirRE = regexp.MustCompile(`(?m)^gitdir:\s*(.+)$`)

func resolveFrom(base, p string) string {
	if filepath.IsAbs(p) {
		return filepath.Clean(p)
	}
	return filepath.Clean(filepath.Join(base, p))
}

// repoLayoutOf reads where a directory sits in git from the filesystem (no git process).
func repoLayoutOf(cwd string) repoLayout {
	info := repoLayout{real: realPathOf(cwd)}
	for dir := info.real; ; dir = filepath.Dir(dir) {
		dot := filepath.Join(dir, ".git")
		st, err := os.Stat(dot)
		if err != nil {
			if filepath.Dir(dir) == dir {
				return info
			}
			continue
		}
		info.top = dir
		if st.IsDir() {
			info.common = dot
		}
		if st.Mode().IsRegular() {
			if m := gitdirRE.FindStringSubmatch(readGitPointer(dot)); m != nil {
				abs := resolveFrom(dir, strings.TrimSpace(m[1]))
				common := readGitPointer(filepath.Join(abs, "commondir"))
				if common != "" {
					info.common = resolveFrom(abs, common)
				} else {
					info.common = abs
				}
				if common != "" && filepath.Base(info.common) == ".git" {
					info.main = filepath.Dir(info.common)
				}
			}
		}
		return info
	}
}

func uniqueNonEmpty(paths ...string) []string {
	seen := map[string]bool{}
	var out []string
	for _, p := range paths {
		if p != "" && !seen[p] {
			seen[p] = true
			out = append(out, p)
		}
	}
	return out
}

func (r repoLayout) codexKeys() []string { return uniqueNonEmpty(r.real, r.top, r.main) }

// trustKeysFor is the keys the override trusts: the codex keys and the cwd as given.
func trustKeysFor(cwd string, r repoLayout) []string {
	return uniqueNonEmpty(append([]string{cwd}, r.codexKeys()...)...)
}

func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= 0x80 {
			return false
		}
	}
	return true
}

// normalisePath resolves symlinks, drops a trailing separator and, where the file system folds
// case, the case.
func normalisePath(p string) string {
	out := realPathOf(p)
	for len(out) > 1 && strings.HasSuffix(out, string(filepath.Separator)) {
		out = out[:len(out)-1]
	}
	if runtime.GOOS == "darwin" {
		out = strings.ToLower(out)
	}
	return out
}

// pathCovers is whether key is target or an ancestor of it. The standard library has no Unicode
// normalisation, so two spellings of one non-ASCII name cannot be told apart from two names: a
// component with non-ASCII characters on both sides matches any such component. That can only
// over-match among non-ASCII names (a project may read as rejected), never miss a rejection.
func pathCovers(key, target string) bool {
	sep := string(filepath.Separator)
	k := strings.Split(strings.Trim(key, sep), sep)
	t := strings.Split(strings.Trim(target, sep), sep)
	if len(k) == 1 && k[0] == "" {
		return true // the root covers everything
	}
	if len(k) > len(t) {
		return false
	}
	for i := range k {
		if k[i] != t[i] && (isASCII(k[i]) || isASCII(t[i])) {
			return false
		}
	}
	return true
}

type codexProject struct {
	TrustLevel string `json:"trust_level"`
}

// findRejection is the first `untrusted` entry that covers this directory or its repository.
func findRejection(cwd string, r repoLayout, projects map[string]codexProject) string {
	var targets []string
	for _, t := range uniqueNonEmpty(r.real, r.top, r.main, r.common, parentOf(r.common)) {
		targets = append(targets, normalisePath(t))
	}
	for key, p := range projects {
		if p.TrustLevel != "untrusted" {
			continue
		}
		k := normalisePath(key)
		for _, t := range targets {
			if pathCovers(k, t) {
				return key
			}
		}
	}
	return ""
}

func parentOf(p string) string {
	if p == "" {
		return ""
	}
	return filepath.Dir(p)
}

type trustPlanOverride struct {
	Key   string `json:"key"`
	Level string `json:"level"`
}

type trustPlanReply struct {
	Override  *trustPlanOverride `json:"override"`
	Keys      []string           `json:"keys"`
	Level     string             `json:"level"`
	Rejection string             `json:"rejection,omitempty"`
}

type codexConfig struct {
	Config *struct {
		Projects map[string]codexProject `json:"projects"`
	} `json:"config"`
	Layers []struct {
		Name struct {
			Type string `json:"type"`
		} `json:"name"`
	} `json:"layers"`
}

func (c codexConfig) projects() map[string]codexProject {
	if c.Config == nil {
		return nil
	}
	return c.Config.Projects
}

// planTrust is the decision for a session in cwd, given codex's own view of the user's config.
func planTrust(cwd string, cfg codexConfig) trustPlanReply {
	r := repoLayoutOf(cwd)
	rejection := findRejection(cwd, r, cfg.projects())
	plan := trustPlanReply{
		Override: &trustPlanOverride{Key: r.real, Level: "trusted"},
		Keys:     trustKeysFor(cwd, r),
		Level:    "trusted",
	}
	if rejection == "" {
		return plan
	}
	// With no override, codex records trust unless it recognises a decision itself.
	hasProjectLayer := false
	for _, l := range cfg.Layers {
		if l.Name.Type == "project" {
			hasProjectLayer = true
		}
	}
	decided := false
	for _, k := range r.codexKeys() {
		if cfg.projects()[k].TrustLevel != "" {
			decided = true
		}
	}
	recorded := (r.top != "" || hasProjectLayer) && !decided
	plan.Rejection, plan.Level = rejection, "untrusted"
	if recorded {
		key := r.top
		if key == "" {
			key = r.real
		}
		plan.Override, plan.Keys = &trustPlanOverride{Key: key, Level: "untrusted"}, []string{key}
	} else {
		plan.Override, plan.Keys = nil, []string{}
	}
	return plan
}

const preflightTimeout = 20 * time.Second

// codexCallWithProcess runs one request against a throwaway app-server without a trust override.
func codexCallWithProcess(cwd, method string, params map[string]any, options codexProcessOptions) (json.RawMessage, error) {
	var raw json.RawMessage
	err := codexSessionWithProcess(cwd, options, func(call codexCaller) error {
		var err error
		raw, err = call(method, params)
		return err
	})
	return raw, err
}

// codexCaller sends one request on a codexSession and waits for its answer (an error answer is
// returned as an error with codex's message).
type codexCaller func(method string, params map[string]any) (json.RawMessage, error)

// codexSession starts a throwaway `codex app-server` in cwd (no trust override), completes the
// handshake and lets work send requests one after the other, so a step can depend on the answer
// of the one before (a lookup, then a change). The whole session shares one preflightTimeout; the
// process group is killed when work returns.
func codexSession(cwd string, work func(call codexCaller) error) error {
	return codexSessionWithProcess(cwd, codexProcessOptions{}, work)
}

type codexProcessOptions struct {
	env           []string
	stateHome     string // Nonempty only for a validated launch profile.
	ctx           context.Context
	notify        func(string, json.RawMessage)
	closed        func()
	accountLocked bool
}

func codexProfileStateArgs(stateHome string) []string {
	return append(append([]string{"app-server"}, codexProfileConfigArgs(stateHome)...), "--log-dir", filepath.Join(stateHome, "log"))
}

func codexProfileConfigArgs(stateHome string) []string {
	// JSON string literals are valid TOML basic strings for normalized paths.
	sqliteHome, _ := json.Marshal(stateHome)
	return []string{
		"-c", "sqlite_home=" + string(sqliteHome), "-c", `cli_auth_credentials_store="file"`,
	}
}

func codexSessionWithProcess(cwd string, options codexProcessOptions, work func(call codexCaller) error) error {
	bin, err := exec.LookPath("codex")
	if err != nil {
		return err
	}
	ctx := options.ctx
	if ctx == nil {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(context.Background(), preflightTimeout)
		defer cancel()
	}
	args := []string{"app-server"}
	if options.stateHome != "" {
		args = codexProfileStateArgs(options.stateHome)
		if !options.accountLocked {
			lock, err := lockProfileCredentials(options.stateHome, syscall.LOCK_SH)
			if err != nil {
				return err
			}
			defer lock.Close()
		}
	}
	cmd := exec.Command(bin, args...)
	cmd.Dir = cwd
	cmd.Env = options.env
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
		return err
	}
	defer func() {
		in.Close()
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = cmd.Wait()
	}()
	send := func(v any) {
		raw, _ := json.Marshal(v)
		_, _ = in.Write(append(raw, '\n'))
	}
	type msg struct {
		ID     *int            `json:"id"`
		Method string          `json:"method"`
		Params json.RawMessage `json:"params"`
		Result json.RawMessage `json:"result"`
		Error  *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	// Every answer (a line with an id and no method) in the order codex sent them; a read failure
	// ends the stream with that error.
	answers := make(chan msg, 8)
	ended := make(chan error, 1)
	go func() {
		if options.closed != nil {
			defer options.closed()
		}
		r := bufio.NewReaderSize(io.LimitReader(out, 16<<20), 1<<20)
		for {
			line, err := r.ReadBytes('\n')
			if len(line) > 0 {
				var m msg
				if json.Unmarshal(line, &m) == nil {
					if m.ID != nil && m.Method == "" {
						select {
						case answers <- m:
						case <-ctx.Done():
							return
						}
					} else if m.ID == nil && options.notify != nil {
						options.notify(m.Method, m.Params)
					}
				}
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					err = errors.New("codex ended before answering")
				}
				ended <- err
				return
			}
		}
	}()
	next := 0
	request := func(method string, params any) (json.RawMessage, error) {
		next++
		id := next
		send(map[string]any{"id": id, "method": method, "params": params})
		for {
			select {
			case m := <-answers:
				if *m.ID != id {
					continue
				}
				if m.Error != nil {
					return nil, errors.New(m.Error.Message)
				}
				return m.Result, nil
			case err := <-ended:
				ended <- err
				return nil, err
			case <-ctx.Done():
				return nil, errors.New("codex did not answer in time")
			}
		}
	}
	if _, err := request("initialize", map[string]any{
		"clientInfo":   map[string]any{"name": "agent_cockpit", "title": "Agent Cockpit", "version": "0"},
		"capabilities": map[string]any{"experimentalApi": true},
	}); err != nil {
		return err
	}
	send(map[string]any{"method": "initialized"})
	return work(func(method string, params map[string]any) (json.RawMessage, error) { return request(method, params) })
}

// readCodexConfig asks a throwaway `codex app-server` (no override) for the user's configuration.
func readCodexConfig(cwd string) (codexConfig, error) {
	return readCodexConfigWithProcess(cwd, codexProcessOptions{})
}

func readCodexConfigWithProcess(cwd string, options codexProcessOptions) (codexConfig, error) {
	raw, err := codexCallWithProcess(cwd, "config/read", map[string]any{"cwd": cwd, "includeLayers": true}, options)
	if err != nil {
		return codexConfig{}, err
	}
	var got codexConfig
	if err := json.Unmarshal(raw, &got); err != nil {
		return codexConfig{}, err
	}
	if got.Config == nil {
		return codexConfig{}, errors.New("codex returned no configuration")
	}
	return got, nil
}

// runAgentTrust is `helper agent-trust --root <path>`: prints the trust plan for a Codex session.
func runAgentTrust(args []string, out, stderr io.Writer) int {
	if len(args) != 2 || args[0] != "--root" || !filepath.IsAbs(args[1]) || strings.ContainsRune(args[1], 0) {
		fmt.Fprintln(stderr, "usage: agent-trust --root <absolute path>")
		return 2
	}
	root := args[1]
	if st, err := os.Stat(root); err != nil || !st.IsDir() {
		fmt.Fprintln(stderr, "agent-trust: not a directory:", root)
		return 2
	}
	cfg, err := readCodexConfig(root)
	if err != nil {
		fmt.Fprintln(stderr, "agent-trust:", err)
		return 1
	}
	printJSON(out, planTrust(root, cfg))
	return 0
}
