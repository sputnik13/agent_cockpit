package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"
)

// Folders on this host, for the app's Host and Folder controls (docs/ARCHITECTURE.md
// "Windows on Other Hosts", "Choosing a folder"). Two read-only methods, additive to
// protocol version 2 (an older helper answers `unknown method`, and the app then lets the
// path be typed and checks it when the window is created):
//
//   - folderList: the FOLDERS directly inside an absolute path. Names only: never a file,
//     a file's contents, a size or a date. Bounded in names (folderListMaxNames) and in
//     time (folderListBudget), and it says when it was cut short.
//   - folderCheck: whether an absolute path is a folder that can be listed, and the git
//     branch it is on. Nothing else about it.
//
// Neither walks below the path it is given: a link to a folder is reported (marked) by
// asking only whether it leads to a folder, and is never entered. The path itself is
// resolved by the operating system as typed, links included, so a link can be listed by
// naming it.

const (
	// folderListMaxNames is the most folder names one listing returns.
	folderListMaxNames = 500
	// folderListBudget bounds one listing. It is under the app's own 5 s limit, so a
	// listing that was cut short still arrives.
	folderListBudget = 4 * time.Second
	// folderStuckGrace is how long past its budget a read may sit in one system call (a
	// dead network mount) before the answer goes out without it.
	folderStuckGrace = 250 * time.Millisecond
	// folderCheckBudget bounds the file-system part of one check.
	folderCheckBudget = 1500 * time.Millisecond
	// folderGitTimeout bounds each of the two git reads of one check.
	folderGitTimeout = time.Second
	// folderPathMaxBytes bounds a path: the app accepts 4096 characters, each at most
	// four bytes.
	folderPathMaxBytes = 4 * 4096
	// folderNameMaxBytes bounds the name being typed.
	folderNameMaxBytes = 4 * 255
)

// folderPathError says why path cannot name a folder, or nil. The app checks the same
// shape before a path reaches a host; this is the helper's own check.
func folderPathError(path string) error {
	switch {
	case path == "":
		return errors.New("path must not be empty")
	case len(path) > folderPathMaxBytes:
		return errors.New("path is too long")
	case !strings.HasPrefix(path, "/"):
		return errors.New("path must be absolute")
	case hasControlByte(path):
		return errors.New("path holds a control character")
	}
	return nil
}

func hasControlByte(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 || s[i] == 0x7f {
			return true
		}
	}
	return false
}

// --- folderList ---

type folderListParams struct {
	// Path is the absolute path of the folder to list.
	Path string `json:"path"`
	// Prefix is the name being typed inside it. Only names that contain it (case
	// ignored) are returned, and a dot name only when it starts with a dot.
	Prefix string `json:"prefix,omitempty"`
}

type folderEntry struct {
	Name string `json:"name"`
	// Link is true for a link that leads to a folder.
	Link bool `json:"link,omitempty"`
}

type folderListResult struct {
	// Status is "ok", "missing" (no such folder, or not a folder) or "unreadable".
	Status  string        `json:"status"`
	Folders []folderEntry `json:"folders"`
	// Truncated is "" for a whole listing, "entries" when more than folderListMaxNames
	// folders matched, "time" when the budget ran out.
	Truncated string `json:"truncated,omitempty"`
}

func handleFolderList(raw json.RawMessage) (interface{}, error) {
	var p folderListParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, fmt.Errorf("folderList: decode params: %w", err)
	}
	if err := folderPathError(p.Path); err != nil {
		return nil, fmt.Errorf("folderList: %w", err)
	}
	if len(p.Prefix) > folderNameMaxBytes || strings.Contains(p.Prefix, "/") || hasControlByte(p.Prefix) {
		return nil, errors.New("folderList: prefix must be one name")
	}
	return listFolders(p.Path, p.Prefix, folderListMaxNames, folderListBudget)
}

// folderWanted reports whether a directory entry's name is one a listing may hold.
func folderWanted(name, prefix, lowerPrefix string) bool {
	if name == "" || name == "." || name == ".." {
		return false
	}
	// A dot name is listed only once the typed name starts with a dot.
	if strings.HasPrefix(name, ".") && !strings.HasPrefix(prefix, ".") {
		return false
	}
	// A name the folder field cannot hold, or one JSON would not carry as it is.
	if hasControlByte(name) || !utf8.ValidString(name) {
		return false
	}
	return lowerPrefix == "" || strings.Contains(strings.ToLower(name), lowerPrefix)
}

// folderWalk is what one listing has found so far. The walk runs in its own goroutine,
// so the answer can go out when a single system call outlasts the budget.
type folderWalk struct {
	mu        sync.Mutex
	opened    bool
	status    string
	folders   []folderEntry
	truncated string
	stop      bool
}

func (w *folderWalk) snapshot() folderListResult {
	w.mu.Lock()
	defer w.mu.Unlock()
	folders := append([]folderEntry{}, w.folders...)
	sort.Slice(folders, func(i, j int) bool {
		a, b := strings.ToLower(folders[i].Name), strings.ToLower(folders[j].Name)
		if a != b {
			return a < b
		}
		return folders[i].Name < folders[j].Name
	})
	return folderListResult{Status: w.status, Folders: folders, Truncated: w.truncated}
}

// openFolder opens path only when it is a folder. O_DIRECTORY makes anything else fail at
// once with ENOTDIR: a plain open of a named pipe would wait for its other end.
func openFolder(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_DIRECTORY, 0)
}

// folderOpenStatus maps a failure to reach a folder to a listing status, or "" for an
// error that is neither "not there" nor "not allowed".
func folderOpenStatus(err error) string {
	switch {
	case errors.Is(err, os.ErrNotExist), errors.Is(err, syscall.ENOTDIR), errors.Is(err, syscall.ELOOP), errors.Is(err, syscall.ENAMETOOLONG):
		return "missing"
	case errors.Is(err, os.ErrPermission):
		return "unreadable"
	}
	return ""
}

// listFolders lists the folders directly inside path whose names contain prefix, at
// most max of them, within budget.
func listFolders(path, prefix string, max int, budget time.Duration) (folderListResult, error) {
	walk := &folderWalk{status: "ok", folders: []folderEntry{}}
	deadline := time.Now().Add(budget)
	done := make(chan error, 1)
	go func() { done <- walk.run(path, prefix, max, deadline) }()
	stuck := time.NewTimer(budget + folderStuckGrace)
	defer stuck.Stop()
	select {
	case err := <-done:
		if err != nil {
			return folderListResult{}, err
		}
		return walk.snapshot(), nil
	case <-stuck.C:
		walk.mu.Lock()
		walk.stop = true
		opened := walk.opened
		walk.truncated = "time"
		walk.mu.Unlock()
		if !opened {
			// Nothing is known about the path yet: say so instead of calling it empty.
			return folderListResult{}, errors.New("folderList: timed out")
		}
		return walk.snapshot(), nil
	}
}

func (w *folderWalk) run(path, prefix string, max int, deadline time.Time) error {
	dir, err := openFolder(path)
	if err != nil {
		return w.failed(err)
	}
	defer dir.Close()
	w.mu.Lock()
	w.opened = true
	w.mu.Unlock()
	lowerPrefix := strings.ToLower(prefix)
	for {
		if w.stopped() {
			return nil
		}
		entries, readErr := dir.ReadDir(128)
		for _, e := range entries {
			if time.Now().After(deadline) {
				w.cut("time")
				return nil
			}
			name := e.Name()
			if !folderWanted(name, prefix, lowerPrefix) {
				continue
			}
			link := false
			switch {
			case e.IsDir():
			case e.Type()&os.ModeSymlink != 0:
				// Only whether the link leads to a folder: it is never entered.
				info, err := os.Stat(filepath.Join(path, name))
				if err != nil || !info.IsDir() {
					continue
				}
				link = true
			default:
				continue // a file, a socket, a device: never listed
			}
			w.mu.Lock()
			if w.stop {
				w.mu.Unlock()
				return nil
			}
			if len(w.folders) >= max {
				w.truncated = "entries"
				w.mu.Unlock()
				return nil
			}
			w.folders = append(w.folders, folderEntry{Name: name, Link: link})
			w.mu.Unlock()
		}
		if readErr == io.EOF {
			return nil
		}
		if readErr != nil {
			if w.count() == 0 {
				return w.failed(readErr)
			}
			// Part of the folder was read: what was found stands, marked as cut short.
			w.cut("time")
			return nil
		}
		if time.Now().After(deadline) {
			w.cut("time")
			return nil
		}
	}
}

func (w *folderWalk) stopped() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.stop
}

func (w *folderWalk) count() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.folders)
}

func (w *folderWalk) cut(why string) {
	w.mu.Lock()
	if w.truncated == "" {
		w.truncated = why
	}
	w.mu.Unlock()
}

// failed records that the folder could not be reached; an error with no status of its
// own is returned to the caller.
func (w *folderWalk) failed(err error) error {
	status := folderOpenStatus(err)
	if status == "" {
		return fmt.Errorf("folderList: %w", err)
	}
	w.mu.Lock()
	w.opened, w.status = true, status
	w.mu.Unlock()
	return nil
}

// --- folderCheck ---

type folderCheckParams struct {
	Path string `json:"path"`
}

type folderCheckResult struct {
	// Status is "ok" (a folder that can be listed), "missing" (no such folder, or not a
	// folder) or "unreadable".
	Status string `json:"status"`
	// Git is "repo" when the folder is inside a git work tree, "none" when it is in none,
	// and "unknown" when git could not say (no git, a slow read, a repository git refuses).
	Git string `json:"git"`
	// Branch is the branch checked out there; empty for a detached head and outside a
	// repository.
	Branch string `json:"branch,omitempty"`
}

func handleFolderCheck(raw json.RawMessage) (interface{}, error) {
	var p folderCheckParams
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, fmt.Errorf("folderCheck: decode params: %w", err)
	}
	if err := folderPathError(p.Path); err != nil {
		return nil, fmt.Errorf("folderCheck: %w", err)
	}
	status, err := folderStatusWithin(p.Path, folderCheckBudget)
	if err != nil {
		return nil, err
	}
	result := folderCheckResult{Status: status, Git: "none"}
	if status == "ok" {
		result.Git, result.Branch = folderGit(p.Path, folderGitTimeout)
	}
	return result, nil
}

// folderStatusWithin is folderStatus with a time limit (a dead network mount).
func folderStatusWithin(path string, budget time.Duration) (string, error) {
	type answer struct {
		status string
		err    error
	}
	done := make(chan answer, 1)
	go func() {
		status, err := folderStatus(path)
		done <- answer{status, err}
	}()
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case a := <-done:
		return a.status, a.err
	case <-timer.C:
		return "", errors.New("folderCheck: timed out")
	}
}

// folderStatus says whether path is a folder that can be listed. It reads at most one
// entry and reports none.
func folderStatus(path string) (string, error) {
	dir, err := openFolder(path)
	if err != nil {
		if status := folderOpenStatus(err); status != "" {
			return status, nil
		}
		return "", fmt.Errorf("folderCheck: %w", err)
	}
	defer dir.Close()
	if _, err := dir.ReadDir(1); err != nil && err != io.EOF {
		return "unreadable", nil
	}
	return "ok", nil
}

// folderGit reports whether dir is inside a git work tree and, there, its branch. Two
// reads of the repository's own state; neither changes anything or reaches a network.
func folderGit(dir string, timeout time.Duration) (state string, branch string) {
	out, stderr, err := folderGitRun(dir, timeout, "rev-parse", "--is-inside-work-tree")
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && strings.Contains(stderr, "not a git repository") {
			return "none", ""
		}
		return "unknown", ""
	}
	if strings.TrimSpace(out) != "true" {
		return "none", "" // inside a .git directory or a bare repository
	}
	out, _, err = folderGitRun(dir, timeout, "symbolic-ref", "--short", "-q", "HEAD")
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() == 1 {
			return "repo", "" // a detached head
		}
		return "unknown", ""
	}
	return "repo", strings.TrimSpace(out)
}

func folderGitRun(dir string, timeout time.Duration, args ...string) (stdout string, stderr string, err error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	// Messages in one language (the "not a repository" answer is recognized by its text),
	// and no lock taken for a read.
	cmd.Env = append(os.Environ(), "LC_ALL=C", "LANGUAGE=C", "GIT_OPTIONAL_LOCKS=0")
	var out, errOut bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errOut
	err = cmd.Run()
	if ctx.Err() != nil {
		return "", "", ctx.Err()
	}
	return out.String(), errOut.String(), err
}
