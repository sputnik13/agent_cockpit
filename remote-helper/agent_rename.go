package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"syscall"
	"unicode"
	"unicode/utf8"
)

// `agent-rename claude <absolute cwd> <session id> <title>` titles a Claude session of a directory
// on THIS host, the way the Claude SDK's renameSession does on the app's own machine: one
// `{"type":"custom-title","customTitle":…,"sessionId":…}` line appended to the session's
// transcript (`~/.claude/projects/<slug>/<id>.jsonl`, found by the same lookup agent-threads and
// agent-history use). It is the one helper command that writes a transcript, and it only ever
// appends that one line to a transcript that already exists: it creates no file, follows no
// symlink, and writes no trust, settings or config. A session with no transcript yet (no turn has
// been saved) answers `found: false`, so the app can apply the title once there is one.

// maxRenameUnits is the longest title taken, in UTF-16 units: the app's one title rule
// (src/shared/agent/sessionTitle.ts, SESSION_TITLE_LIMIT), which the app applies before it sends one.
const maxRenameUnits = 200

var (
	errTitleEmpty   = errors.New("the title is empty")
	errTitleTooLong = fmt.Errorf("the title is longer than %d characters", maxRenameUnits)
)

// The SDK accepts only a UUID as a session id for a rename (its own check).
var renameSessionRE = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

// renameTitle is the title as stored: control and format characters (newlines, tabs, C1, bidi and
// zero-width marks) become spaces, runs of white space one space, ends trimmed. Empty, invalid UTF-8
// or longer than maxRenameUnits is refused rather than cut, so what is stored is what was asked for.
// It is the app's cleanSessionTitle (src/shared/agent/sessionTitle.ts): both replay
// src/shared/agent/fixtures/session-title.json, so a title the app cleaned is stored unchanged.
func renameTitle(raw string) (string, error) {
	if !utf8.ValidString(raw) {
		return "", fmt.Errorf("the title is not valid UTF-8")
	}
	clean := strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return ' '
		}
		return r
	}, raw)
	clean = oneLine(clean)
	if clean == "" {
		return "", errTitleEmpty
	}
	if utf16Len(clean) > maxRenameUnits {
		return "", errTitleTooLong
	}
	return clean, nil
}

// customTitleLine is the line the SDK appends, in its field order, without HTML escaping.
func customTitleLine(id, title string) []byte {
	var b bytes.Buffer
	enc := json.NewEncoder(&b) // Encode adds the line's newline
	enc.SetEscapeHTML(false)
	_ = enc.Encode(struct {
		Type        string `json:"type"`
		CustomTitle string `json:"customTitle"`
		SessionID   string `json:"sessionId"`
	}{"custom-title", title, id})
	return b.Bytes()
}

// appendTitle appends the line to an existing, non-empty, regular transcript (no symlink is
// followed, nothing is created). found is false when there is no such transcript.
func appendTitle(transcript transcriptFile, line []byte) (found bool, err error) {
	f, err := transcript.open(os.O_WRONLY | os.O_APPEND | syscall.O_NOFOLLOW)
	if err != nil {
		if os.IsNotExist(err) {
			return false, nil
		}
		return false, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return false, err
	}
	if !st.Mode().IsRegular() {
		return false, fmt.Errorf("the transcript is not a regular file")
	}
	if st.Size() == 0 {
		return false, nil // the SDK treats an empty transcript as no session too
	}
	if _, err := f.Write(line); err != nil {
		return false, err
	}
	return true, nil
}

// runAgentRename is `helper agent-rename claude <absolute cwd> <session id> <title>`.
func runAgentRename(args []string, out, stderr io.Writer) int {
	if len(args) != 4 || args[0] != "claude" || !renameSessionRE.MatchString(args[2]) {
		fmt.Fprintln(stderr, "usage: agent-rename claude <absolute directory> <session id (UUID)> <title>")
		return 2
	}
	title, err := renameTitle(args[3])
	if err != nil {
		fmt.Fprintln(stderr, "agent-rename:", err)
		return 2
	}
	root, ok := threadsRoot("agent-rename", args[1], stderr)
	if !ok {
		return 2
	}
	return claudeRenameAnswer(claudeTranscripts(root), args[2], title, out, stderr)
}

func claudeRenameAnswer(files []transcriptFile, id, title string, out, stderr io.Writer) int {
	line := customTitleLine(id, title)
	for _, f := range files {
		if f.id != id {
			continue
		}
		found, err := appendTitle(f, line)
		if err != nil {
			fmt.Fprintln(stderr, "agent-rename:", err)
			return 1
		}
		if found {
			printJSON(out, map[string]any{"ok": true, "found": true})
			return 0
		}
	}
	printJSON(out, map[string]any{"ok": true, "found": false})
	return 0
}
