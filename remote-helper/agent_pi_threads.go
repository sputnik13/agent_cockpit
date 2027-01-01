package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"syscall"
)

// Earlier Pi sessions of a directory (`agent-threads pi <cwd>`). Pi has no listing command over
// RPC, so the helper reads Pi's own session directory for that directory: the one Pi itself uses
// for it (PI_CODING_AGENT_SESSION_DIR, else `<agent dir>/sessions/--<cwd>--`, the agent dir being
// PI_CODING_AGENT_DIR or ~/.pi/agent). A `sessionDir` in Pi's settings file is not followed: the
// cockpit never reads Pi's files beyond its sessions. Only READ, and only what a session of THIS
// directory is: the session directory a real directory of this user (never a link), each file
// `<timestamp>_<uuid>.jsonl`, a regular file of this user (never a link, opened without following
// one and without blocking, the same regular file that was checked), whose first line is a Pi session header with the uuid of
// its name and this directory as its cwd. A file is read whole, a line at a time, since Pi takes the
// last session name anywhere in it; the newest maxThreadScan files at most. The app resumes one
// with `--session-id`.

var piSessionFileRE = regexp.MustCompile(`^[^/]+_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$`)

// piExpandHome is Pi's tilde expansion of a directory setting: `~` and `~/...` only.
func piExpandHome(p string) string {
	home, _ := os.UserHomeDir()
	if p == "~" {
		return home
	}
	if strings.HasPrefix(p, "~/") {
		return filepath.Join(home, p[2:])
	}
	return p
}

// piSessionDir is the directory Pi keeps root's sessions in, as Pi computes it (getDefaultSessionDirPath:
// the resolved cwd without its leading separator, every `/`, `\` and `:` made `-`, between `--`).
func piSessionDir(root string) string {
	// Pi resolves a relative directory against its own working directory, which is root.
	resolve := func(p string) string {
		p = piExpandHome(p)
		if !filepath.IsAbs(p) {
			p = filepath.Join(root, p)
		}
		return filepath.Clean(p)
	}
	if d := os.Getenv("PI_CODING_AGENT_SESSION_DIR"); d != "" {
		return resolve(d)
	}
	agent := os.Getenv("PI_CODING_AGENT_DIR")
	if agent == "" {
		home, _ := os.UserHomeDir()
		agent = filepath.Join(home, ".pi", "agent")
	}
	agent = resolve(agent)
	enc := root
	if strings.HasPrefix(enc, "/") || strings.HasPrefix(enc, "\\") {
		enc = enc[1:]
	}
	enc = strings.NewReplacer("/", "-", "\\", "-", ":", "-").Replace(enc)
	return filepath.Join(agent, "sessions", "--"+enc+"--")
}

type piFile struct {
	path  string
	id    string
	mtime int64
	root  *os.Root
}

// piThreads lists the Pi sessions whose header names one of dirs (the directory as given and as
// resolved), newest first. A missing session directory is no sessions; one that is not a real
// directory of this user is refused.
func piThreads(root string, dirs []string) ([]threadInfo, error) {
	dir := piSessionDir(root)
	return piThreadsFrom(dir, dirs, nil)
}

func piThreadsFrom(dir string, dirs []string, root *os.Root) ([]threadInfo, error) {
	var dirFS fs.FS = os.DirFS(dir)
	if root != nil {
		dirFS = root.FS()
	}
	var st fs.FileInfo
	var err error
	if root == nil {
		st, err = os.Lstat(dir)
	} else {
		st, err = root.Stat(".")
	}
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, errors.New("the Pi session directory cannot be read")
	}
	if !st.IsDir() {
		return nil, errors.New("the Pi session directory is not a directory")
	}
	if sys, ok := st.Sys().(*syscall.Stat_t); !ok || int(sys.Uid) != os.Getuid() {
		return nil, errors.New("the Pi session directory belongs to another user")
	}
	entries, err := fs.ReadDir(dirFS, ".")
	if err != nil {
		return nil, errors.New("the Pi session directory cannot be read")
	}
	var files []piFile
	for _, e := range entries {
		m := piSessionFileRE.FindStringSubmatch(e.Name())
		// ReadDir's type is the entry's own (a link is a link, never its target).
		if m == nil || !e.Type().IsRegular() {
			continue
		}
		info, err := e.Info()
		if err != nil {
			continue
		}
		files = append(files, piFile{path: filepath.Join(dir, e.Name()), id: m[1], mtime: info.ModTime().UnixMilli(), root: root})
	}
	sort.Slice(files, func(i, j int) bool { return files[i].mtime > files[j].mtime })
	if len(files) > maxThreadScan {
		files = files[:maxThreadScan]
	}
	var list []threadInfo
	for _, f := range files {
		if len(list) >= maxThreads {
			break
		}
		if info, ok := piThreadOf(f, dirs); ok {
			list = append(list, info)
		}
	}
	return list, nil
}

// piThreadOf reads one session file after the checks piThreads names. The title is the
// last session name the file records (a later empty one clears it), else the first user message.
func piThreadOf(pf piFile, dirs []string) (threadInfo, bool) {
	f, st, ok := openPiThread(pf)
	if !ok {
		return threadInfo{}, false
	}
	defer f.Close()
	return piThreadFrom(f, st.Size(), pf, dirs)
}

func openPiThread(pf piFile) (*os.File, fs.FileInfo, bool) {
	if pf.root != nil {
		file := transcriptFile{path: pf.path, root: pf.root}
		f, err := file.open(os.O_RDONLY)
		if err != nil {
			return nil, nil, false
		}
		st, err := f.Stat()
		if err != nil {
			f.Close()
			return nil, nil, false
		}
		return f, st, true
	}
	lst, err := os.Lstat(pf.path)
	if err != nil || ownRegularFile(lst) != nil {
		return nil, nil, false
	}
	// O_NONBLOCK: a FIFO swapped in after the check must not block the open (it is then refused below).
	f, err := os.OpenFile(pf.path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, false
	}
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() || !os.SameFile(st, lst) {
		f.Close()
		return nil, nil, false
	}
	return f, st, true
}

func piThreadFrom(f *os.File, size int64, pf piFile, dirs []string) (threadInfo, bool) {
	// Only what the file held when it was checked: a session being written must not be chased.
	r := bufio.NewReaderSize(io.LimitReader(f, size), piLineMax)
	var h struct {
		Type string `json:"type"`
		ID   string `json:"id"`
		Cwd  string `json:"cwd"`
	}
	hl, ok := piLine(r)
	if !ok || json.Unmarshal(bytes.TrimSpace(hl), &h) != nil || h.Type != "session" || h.ID != pf.id {
		return threadInfo{}, false
	}
	if !slices.Contains(dirs, h.Cwd) {
		return threadInfo{}, false
	}
	name, first := "", ""
	for line, ok := piLine(r); ok; line, ok = piLine(r) {
		// Most lines are neither: only the two kinds a title comes from are parsed.
		if !bytes.Contains(line, []byte(`"session_info"`)) && (first != "" || !bytes.Contains(line, []byte(`"user"`))) {
			continue
		}
		var e struct {
			Type    string  `json:"type"`
			Name    *string `json:"name"`
			Message *struct {
				Role    string          `json:"role"`
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(bytes.TrimSpace(line), &e) != nil {
			continue
		}
		switch {
		case e.Type == "session_info":
			name = ""
			if e.Name != nil {
				name = strings.TrimSpace(*e.Name)
			}
		case first == "" && e.Type == "message" && e.Message != nil && e.Message.Role == "user":
			first = piMessageText(e.Message.Content)
		}
	}
	title := name
	if title == "" {
		title = first
	}
	title = clipRunes(oneLine(title), maxTitleRunes)
	if title == "" {
		return threadInfo{}, false
	}
	return threadInfo{ID: pf.id, Title: title, UpdatedAt: pf.mtime}, true
}

// piLineMax bounds one line of a session file held in memory; a longer one (a large tool result or
// image) is skipped.
const piLineMax = 1 << 20

// piLine is the next line that fits piLineMax, and false at the end of the file or on a read error.
func piLine(r *bufio.Reader) ([]byte, bool) {
	long := false
	for {
		line, err := r.ReadSlice('\n')
		switch {
		case errors.Is(err, bufio.ErrBufferFull):
			long = true
		case long:
			// The tail of a line that was too long.
			if err != nil {
				return nil, false
			}
			long = false
		case err == nil, errors.Is(err, io.EOF) && len(line) > 0:
			return line, true
		default:
			return nil, false
		}
	}
}

// piMessageText is a Pi message's text: a string, or its text blocks joined by a space.
func piMessageText(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return strings.TrimSpace(s)
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(raw, &blocks) != nil {
		return ""
	}
	var parts []string
	for _, b := range blocks {
		if b.Type == "text" {
			parts = append(parts, b.Text)
		}
	}
	return strings.TrimSpace(strings.Join(parts, " "))
}
