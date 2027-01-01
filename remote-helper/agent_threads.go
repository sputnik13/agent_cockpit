package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"syscall"
	"unicode/utf8"
)

// Earlier sessions of a directory on THIS host (proposal H13): `agent-threads <harness> <cwd>`
// lists them and `agent-history claude <cwd> <id>` (agent_history.go) replays a Claude one. Both only READ: Codex
// is a throwaway app-server asked for `thread/list` (no thread is started or resumed, no trust
// override passed, so nothing can be recorded as trusted); Claude is the host's own
// `~/.claude/projects/<slug>/<id>.jsonl` files. The app asks the helper because the files and the
// codex state belong to the host, not to the machine the app runs on.

const (
	maxThreads    = 50
	maxThreadScan = 400      // newest files examined to find maxThreads titled sessions
	threadEdge    = 64 << 10 // head and tail read of a transcript for its title and branch
	maxTitleRunes = 200
)

// threadInfo is src/shared/agent/types.ts AgentSessionInfo (without fromCockpit, set by the app).
type threadInfo struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	UpdatedAt int64  `json:"updatedAt"` // ms since epoch
	Branch    string `json:"branch,omitempty"`
}

var sessionIDRE = regexp.MustCompile(`^[A-Za-z0-9_-]{8,128}$`)

// threadsRoot validates the shared argument: an absolute existing directory, symlinks resolved.
func threadsRoot(cmd, dir string, stderr io.Writer) (string, bool) {
	if !filepath.IsAbs(dir) || strings.ContainsRune(dir, 0) {
		fmt.Fprintln(stderr, "usage:", cmd, "<absolute directory>")
		return "", false
	}
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		fmt.Fprintf(stderr, "%s: not a directory: %s\n", cmd, dir)
		return "", false
	}
	return realPathOf(dir), true
}

// threadActions is what agent-thread-action can do for a harness's sessions on this host; the
// answer of agent-threads names it, so the app offers an action only where this helper has it (an
// older helper's answer names none). Claude's archive mark is kept by its SDK, which a host does
// not have, so a Claude session here offers none; Pi has no such operation at all.
var threadActions = map[string][]string{"codex": {"archive", "unarchive", "delete"}}

// runAgentThreads is `helper agent-threads <claude|codex|pi|agy|grok> <absolute cwd> [archived]`;
// `archived` (Codex only) lists the archived threads instead of the others. agy's list is a short
// `agy acp` asked for `session/list` (agent_agy_oneshot.go); agy has no archive or delete over ACP,
// so its sessions offer no action. grok's is the same over a short `grok agent stdio`
// (agent_grok_oneshot.go), with no action either.
func runAgentThreads(args []string, out, stderr io.Writer) int {
	archived := len(args) == 3 && args[2] == "archived"
	if (len(args) != 2 && !archived) || (args[0] != "claude" && args[0] != "codex" && args[0] != "pi" && args[0] != "agy" && args[0] != "grok") || (archived && args[0] != "codex") {
		fmt.Fprintln(stderr, "usage: agent-threads <claude|codex|pi|agy|grok> <absolute directory> [archived]")
		return 2
	}
	root, ok := threadsRoot("agent-threads", args[1], stderr)
	if !ok {
		return 2
	}
	var list []threadInfo
	var err error
	switch args[0] {
	case "codex":
		list, err = codexThreads(root, archived)
	case "claude":
		list, err = claudeThreads(root)
	case "pi":
		list, err = piThreads(root, []string{args[1], root})
	case "agy":
		list, err = agyThreads(root, []string{args[1], root})
	case "grok":
		list, err = grokThreads(root, []string{args[1], root})
	}
	if err != nil {
		fmt.Fprintln(stderr, "agent-threads:", err)
		return 1
	}
	printAgentThreads(out, list, threadActions[args[0]])
	return 0
}

func printAgentThreads(out io.Writer, list []threadInfo, actions []string) {
	sort.SliceStable(list, func(i, j int) bool { return list[i].UpdatedAt > list[j].UpdatedAt })
	if len(list) > maxThreads {
		list = list[:maxThreads]
	}
	if list == nil {
		list = []threadInfo{}
	}
	if actions == nil {
		actions = []string{}
	}
	printJSON(out, map[string]any{"sessions": list, "actions": actions})
}

// ---- Codex ----

func codexThreads(cwd string, archived bool) ([]threadInfo, error) {
	return codexThreadsWithProcess(cwd, archived, codexProcessOptions{})
}

func codexThreadsWithProcess(cwd string, archived bool, options codexProcessOptions) ([]threadInfo, error) {
	params := map[string]any{"cwd": cwd, "limit": maxThreads, "sortKey": "updated_at"}
	if archived {
		params["archived"] = true
	}
	raw, err := codexCallWithProcess(cwd, "thread/list", params, options)
	if err != nil {
		return nil, err
	}
	var res struct {
		Data []struct {
			ID        string  `json:"id"`
			Name      *string `json:"name"`
			Preview   string  `json:"preview"`
			UpdatedAt float64 `json:"updatedAt"` // seconds
			GitInfo   *struct {
				Branch string `json:"branch"`
			} `json:"gitInfo"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &res); err != nil {
		return nil, err
	}
	var list []threadInfo
	for _, t := range res.Data {
		if !sessionIDRE.MatchString(t.ID) {
			continue
		}
		title := t.Preview
		if t.Name != nil && *t.Name != "" {
			title = *t.Name
		}
		info := threadInfo{ID: t.ID, Title: clipRunes(oneLine(title), maxTitleRunes), UpdatedAt: int64(t.UpdatedAt * 1000)}
		if t.GitInfo != nil {
			info.Branch = t.GitInfo.Branch
		}
		list = append(list, info)
	}
	return list, nil
}

// ---- Claude ----

func claudeProjectsDir() string {
	if d := os.Getenv("CLAUDE_CONFIG_DIR"); d != "" {
		return filepath.Join(d, "projects")
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".claude", "projects")
}

var slugRE = regexp.MustCompile(`[^a-zA-Z0-9]`)

// claudeSlugDirs is the directories under ~/.claude/projects that hold a directory's sessions:
// the path with every non-alphanumeric byte replaced by "-". Claude shortens a slug past 200
// characters with a hash suffix this does not reproduce, so a long one matches by its prefix.
func claudeSlugDirs(base fs.FS, cwd string) []string {
	slug := slugRE.ReplaceAllString(cwd, "-")
	if len(slug) <= 200 {
		return []string{slug}
	}
	var dirs []string
	entries, _ := fs.ReadDir(base, ".")
	for _, e := range entries {
		if e.IsDir() && strings.HasPrefix(e.Name(), slug[:200]+"-") {
			dirs = append(dirs, e.Name())
		}
	}
	return dirs
}

type transcriptFile struct {
	path  string
	id    string
	mtime int64 // ms
	root  *os.Root
}

func claudeTranscripts(cwd string) []transcriptFile {
	return claudeTranscriptsFrom(claudeProjectsDir(), cwd, nil)
}

func claudeTranscriptsFrom(base, cwd string, root *os.Root) []transcriptFile {
	projectFS := os.DirFS(base)
	if root != nil {
		projectFS = root.FS()
	}
	var files []transcriptFile
	for _, dir := range claudeSlugDirs(projectFS, cwd) {
		if root != nil {
			st, err := root.Lstat(dir)
			if err != nil || !st.IsDir() || !ownedBy(st, os.Getuid()) || st.Mode().Perm()&0o022 != 0 {
				continue
			}
		}
		entries, _ := fs.ReadDir(projectFS, dir)
		for _, e := range entries {
			id := strings.TrimSuffix(e.Name(), ".jsonl")
			if e.IsDir() || id == e.Name() || !sessionIDRE.MatchString(id) {
				continue
			}
			path := filepath.Join(dir, e.Name())
			var st fs.FileInfo
			var err error
			if root == nil {
				path = filepath.Join(base, path)
				st, err = os.Stat(path)
			} else {
				st, err = root.Lstat(path)
			}
			if err != nil || !st.Mode().IsRegular() {
				continue
			}
			files = append(files, transcriptFile{path: path, id: id, mtime: st.ModTime().UnixMilli(), root: root})
		}
	}
	sort.Slice(files, func(i, j int) bool { return files[i].mtime > files[j].mtime })
	return files
}

func claudeThreads(cwd string) ([]threadInfo, error) {
	return claudeThreadsFrom(claudeTranscripts(cwd)), nil
}

func claudeThreadsFrom(files []transcriptFile) []threadInfo {
	var list []threadInfo
	if len(files) > maxThreadScan {
		files = files[:maxThreadScan]
	}
	for _, f := range files {
		if len(list) >= maxThreads {
			break
		}
		if info, ok := claudeThreadOf(f); ok {
			list = append(list, info)
		}
	}
	return list
}

// Scoped files must stay inside the opened profile root and cannot alias files
// through symlinks at the transcript leaf or through hard links.
func (t transcriptFile) open(flags int) (*os.File, error) {
	if t.root == nil {
		return os.OpenFile(t.path, flags, 0)
	}
	f, err := t.root.OpenFile(t.path, flags|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || !ownedBy(st, os.Getuid()) || st.Sys().(*syscall.Stat_t).Nlink != 1 {
		_ = f.Close()
		return nil, fmt.Errorf("unsafe transcript in profile home")
	}
	return f, nil
}

// readEdges is a transcript's first and last threadEdge bytes (all of it when it is small),
// split into complete lines (a partial line at a cut is dropped).
func readEdges(transcript transcriptFile) (head, tail [][]byte, err error) {
	f, err := transcript.open(os.O_RDONLY)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	return readFileEdges(f, st.Size())
}

// readFileEdges is readEdges of a file already open, of the size given.
func readFileEdges(f *os.File, size int64) (head, tail [][]byte, err error) {
	if size <= 2*threadEdge {
		all, err := io.ReadAll(io.NewSectionReader(f, 0, 2*threadEdge+1))
		if err != nil {
			return nil, nil, err
		}
		lines := bytes.Split(all, []byte("\n"))
		return lines, lines, nil
	}
	h := make([]byte, threadEdge)
	if _, err := f.ReadAt(h, 0); err != nil {
		return nil, nil, err
	}
	t := make([]byte, threadEdge)
	if _, err := f.ReadAt(t, size-threadEdge); err != nil {
		return nil, nil, err
	}
	hl := bytes.Split(h, []byte("\n"))
	tl := bytes.Split(t, []byte("\n"))
	return hl[:len(hl)-1], tl[1:], nil
}

type transcriptLine struct {
	Type        string          `json:"type"`
	IsSidechain bool            `json:"isSidechain"`
	IsMeta      bool            `json:"isMeta"`
	IsCompact   bool            `json:"isCompactSummary"`
	CustomTitle string          `json:"customTitle"`
	AITitle     string          `json:"aiTitle"`
	LastPrompt  string          `json:"lastPrompt"`
	Summary     string          `json:"summary"`
	GitBranch   string          `json:"gitBranch"`
	UUID        string          `json:"uuid"`
	ParentUUID  *string         `json:"parentUuid"`
	Message     json.RawMessage `json:"message"`
}

func parseLines(lines [][]byte) []transcriptLine {
	var out []transcriptLine
	for _, l := range lines {
		if len(bytes.TrimSpace(l)) == 0 {
			continue
		}
		var t transcriptLine
		if json.Unmarshal(l, &t) == nil {
			out = append(out, t)
		}
	}
	return out
}

// promptTextOf is the text a person typed in a user message, "" for tool results.
func promptTextOf(raw json.RawMessage) string {
	var m struct {
		Content json.RawMessage `json:"content"`
	}
	if json.Unmarshal(raw, &m) != nil {
		return ""
	}
	var s string
	if json.Unmarshal(m.Content, &s) == nil {
		return strings.TrimSpace(s)
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(m.Content, &blocks) != nil {
		return ""
	}
	var parts []string
	for _, b := range blocks {
		if b.Type == "text" {
			parts = append(parts, b.Text)
		}
	}
	return strings.TrimSpace(strings.Join(parts, "\n"))
}

var machineTextRE = regexp.MustCompile(`^<(local-command|system-reminder|task-notification|command-)`)

// claudeThreadOf mirrors how the Claude SDK lists a session: a transcript whose first line is a
// sidechain, or that has nothing to title it with, is not a session; the title is the custom
// title, else the AI title, else the last prompt, else the summary, else the first prompt.
func claudeThreadOf(f transcriptFile) (threadInfo, bool) {
	hl, tl, err := readEdges(f)
	if err != nil {
		return threadInfo{}, false
	}
	head, tail := parseLines(hl), parseLines(tl)
	if len(head) > 0 && head[0].IsSidechain {
		return threadInfo{}, false
	}
	last := func(pick func(transcriptLine) string) string {
		for _, set := range [][]transcriptLine{tail, head} {
			for i := len(set) - 1; i >= 0; i-- {
				if v := pick(set[i]); v != "" {
					return v
				}
			}
		}
		return ""
	}
	lastOfType := func(typ string, pick func(transcriptLine) string) string {
		return last(func(l transcriptLine) string {
			if l.Type == typ {
				return pick(l)
			}
			return ""
		})
	}
	title := lastOfType("custom-title", func(l transcriptLine) string { return l.CustomTitle })
	if title == "" {
		title = lastOfType("ai-title", func(l transcriptLine) string { return l.AITitle })
	}
	if title == "" {
		title = lastOfType("last-prompt", func(l transcriptLine) string { return l.LastPrompt })
	}
	if title == "" {
		title = lastOfType("summary", func(l transcriptLine) string { return l.Summary })
	}
	if title == "" {
		for _, l := range head {
			if l.Type != "user" || l.IsMeta || l.IsCompact || l.IsSidechain {
				continue
			}
			if t := promptTextOf(l.Message); t != "" && !machineTextRE.MatchString(t) {
				title = t
				break
			}
		}
	}
	title = clipRunes(oneLine(title), maxTitleRunes)
	if title == "" {
		return threadInfo{}, false
	}
	return threadInfo{
		ID:        f.id,
		Title:     title,
		UpdatedAt: f.mtime,
		Branch:    last(func(l transcriptLine) string { return l.GitBranch }),
	}, true
}

func oneLine(s string) string { return strings.Join(strings.Fields(s), " ") }

func clipRunes(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n])
}
