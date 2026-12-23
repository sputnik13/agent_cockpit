package main

import (
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

// `agent-files <absolute directory> <query>` lists, for an `@` file mention in an agent pane, the
// files and directories of a session's directory ON THIS HOST whose path matches <query>. It only
// reads directory entries; it never opens a file. It prints {"ok":true,"files":[{"path","dir"}],
// "truncated":bool} with paths relative to the directory, best match first.
//
// Confinement: the directory is resolved (EvalSymlinks) and the walk stays inside it. A symbolic
// link is never listed and never followed (WalkDir does not follow links), so no listed path can
// lead out of the directory. Version control directories and node_modules are not entered. A name
// that starts with "." is neither listed nor entered (.env, .aws, .ssh hold secrets), except the
// few in filesDotAllowed; a name holding ":" is not offered either (Claude reads `@server:x` as an
// MCP resource). The walk is bounded in entries and time; a cut-short walk says so (`truncated`).

const (
	filesMaxResults    = 50
	filesMaxQuery      = 200
	filesMaxPath       = 1024
	filesTimeBudget    = 2 * time.Second
	filesMaxCandidates = 5000
)

// filesMaxVisited bounds the entries one search looks at (a var so a test can lower it).
var filesMaxVisited = 60000

var filesSkipDirs = map[string]bool{".git": true, ".hg": true, ".svn": true, ".jj": true, "node_modules": true}

// filesDotAllowed are the only names starting with "." that are listed (and, for a directory,
// entered): repository metadata that holds no credentials.
var filesDotAllowed = map[string]bool{".github": true, ".gitignore": true, ".gitattributes": true, ".editorconfig": true}

// filesBlank are letters that draw as nothing without being format characters (Hangul fillers,
// the braille blank, the Mongolian vowel separator): a name holding one could read as another.
var filesBlank = map[rune]bool{0x115f: true, 0x1160: true, 0x180e: true, 0x2800: true, 0x3164: true, 0xffa0: true}

type fileHit struct {
	Path  string `json:"path"`
	Dir   bool   `json:"dir"`
	score int
}

// filesHiddenRune is a control or format character (a bidi control, a zero-width character), a
// blank letter, a quote or a backslash: text holding one could read as other text.
func filesHiddenRune(r rune) bool {
	return r < 0x20 || (r >= 0x7f && r <= 0x9f) || r == '"' || r == '\\' || unicode.Is(unicode.Cf, r) || filesBlank[r]
}

// filesHidden reports a name that could read as another (a hidden rune, invalid UTF-8) or, holding
// a colon, as an MCP resource mention (`@server:resource`): such a path is not offered.
func filesHidden(name string) bool {
	if !utf8.ValidString(name) {
		return true
	}
	for _, r := range name {
		if r == ':' || filesHiddenRune(r) {
			return true
		}
	}
	return false
}

// filesBadQuery reports a query that is not a file name to search for.
func filesBadQuery(q string) bool {
	if len(q) > filesMaxQuery || !utf8.ValidString(q) || strings.ContainsAny(q, " \t\n") {
		return true
	}
	for _, r := range q {
		if filesHiddenRune(r) {
			return true
		}
	}
	return false
}

// fileScore ranks a relative path against a lower-cased query: the name starting with it, the name
// holding it, the path holding it, then its letters in order; -1 when it does not match at all.
// Shorter paths rank higher among equals.
func fileScore(rel, q string) int {
	if q == "" {
		return 1000 - strings.Count(rel, "/")*100 - len(rel)/8
	}
	lower := strings.ToLower(rel)
	name := lower[strings.LastIndex(lower, "/")+1:]
	base := 0
	switch {
	case strings.HasPrefix(name, q):
		base = 4000
	case strings.Contains(name, q):
		base = 3000
	case strings.Contains(lower, q):
		base = 2000
	default:
		// Each query letter in order; a run of adjacent letters scores more.
		i, run, gaps := 0, 0, 0
		for j := 0; j < len(lower) && i < len(q); j++ {
			if lower[j] == q[i] {
				i++
				run++
			} else if run > 0 {
				gaps++
				run = 0
			}
		}
		if i < len(q) {
			return -1
		}
		base = 1000 - gaps*20
	}
	return base - len(rel)/4
}

// searchFiles walks root (already resolved) for paths matching query. truncated: the walk stopped
// at a bound before it had seen everything.
func searchFiles(root, query string, deadline time.Time) ([]fileHit, bool) {
	q := strings.ToLower(query)
	var hits []fileHit
	visited := 0
	truncated := false
	stop := errors.New("stop")
	_ = filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if path == root {
			return nil
		}
		if err != nil {
			if d != nil && d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		visited++
		if visited > filesMaxVisited || (visited%256 == 0 && time.Now().After(deadline)) {
			truncated = true
			return stop
		}
		name := d.Name()
		mode := d.Type()
		if mode&fs.ModeSymlink != 0 {
			return nil // never listed, never followed
		}
		if d.IsDir() && filesSkipDirs[name] {
			return filepath.SkipDir
		}
		if !d.IsDir() && !mode.IsRegular() {
			return nil // sockets, devices, pipes
		}
		if filesHidden(name) || (strings.HasPrefix(name, ".") && !filesDotAllowed[name]) {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		rel, rerr := filepath.Rel(root, path)
		if rerr != nil || rel == "." || strings.HasPrefix(rel, "..") || len(rel) > filesMaxPath {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		rel = filepath.ToSlash(rel)
		if s := fileScore(rel, q); s >= 0 {
			hits = append(hits, fileHit{Path: rel, Dir: d.IsDir(), score: s})
			if len(hits) >= filesMaxCandidates {
				// Keep the best and go on: memory stays bounded on a huge tree.
				hits = bestHits(hits, filesMaxResults)
			}
		}
		return nil
	})
	return bestHits(hits, filesMaxResults), truncated
}

func bestHits(hits []fileHit, n int) []fileHit {
	sort.SliceStable(hits, func(i, j int) bool {
		if hits[i].score != hits[j].score {
			return hits[i].score > hits[j].score
		}
		return hits[i].Path < hits[j].Path
	})
	if len(hits) > n {
		hits = hits[:n]
	}
	return hits
}

// runAgentFiles is `helper agent-files <absolute directory> <query>`.
func runAgentFiles(args []string, out, stderr io.Writer) int {
	if len(args) != 2 {
		fmt.Fprintln(stderr, "usage: agent-files <absolute directory> <query>")
		return 2
	}
	dir, query := args[0], args[1]
	if !filepath.IsAbs(dir) {
		fmt.Fprintln(stderr, "agent-files: the directory must be absolute")
		return 2
	}
	if filesBadQuery(query) {
		fmt.Fprintln(stderr, "agent-files: that is not a file name to search for")
		return 2
	}
	root, err := filepath.EvalSymlinks(dir)
	if err != nil {
		fmt.Fprintln(stderr, "agent-files: the directory cannot be read")
		return 1
	}
	if fi, err := os.Stat(root); err != nil || !fi.IsDir() {
		fmt.Fprintln(stderr, "agent-files: not a directory")
		return 1
	}
	hits, truncated := searchFiles(root, query, time.Now().Add(filesTimeBudget))
	if hits == nil {
		hits = []fileHit{}
	}
	printJSON(out, map[string]any{"ok": true, "files": hits, "truncated": truncated})
	return 0
}
