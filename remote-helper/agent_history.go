package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"unicode/utf8"
)

// `agent-history claude <cwd> <id>` replays a Claude session's conversation: the newest
// historyMessages user/assistant messages of the chain from the newest message back through
// parentUuid (a rewound branch is left out), oldest first, and how many the chain holds in all.
//
// The transcript is read from its END in blocks and the walk stops once those messages are
// resolved, so the cost follows the tail, not the file: memory is one block, the current line,
// the kept messages (each string clipped, all of them within an output budget) and a capped index
// of the lines passed (uuid, parent, offset; never a body). After the kept messages, the walk goes
// on counting the chain without bodies for at most historyCountBudget more bytes; when it cannot
// reach the chain's root within that, `total` is a lower bound and `totalExact` is false.
//
// A failure prints `{"error":<code>,"reason":<short text>}` on stdout (and the reason on stderr)
// and exits 1. The success object is unchanged apart from the additive `totalExact`.

const historyMessages = 200

// Variables, not constants, so tests can make the window small.
var (
	historyBlock        = 1 << 20          // bytes read per step from the end
	historyMaxLine      = int64(64 << 20)  // a longer line is refused (64 MiB was the old whole-file cap)
	historyScanCeiling  = int64(1 << 30)   // the newest messages must be resolved within this many bytes
	historyCountBudget  = int64(256 << 20) // bytes read after that, to count the rest of the chain
	historyIndexCap     = 100_000          // lines remembered for a parent written after its child
	historyOutputBudget = 6 << 20          // kept message bytes (the app reads at most 8 MiB of output)
	historyStringClip   = 64 << 10         // a longer string in a message is cut (the app shows 20,000 characters)
)

// Failure codes on the wire (`error`); the app maps them to the reason it shows.
const (
	historyNoSession  = "no-session" // no transcript (yet): not an error to the app
	historyTooLarge   = "too-large"
	historyUnreadable = "unreadable"
)

type historyFailure struct{ code, reason string }

func (e *historyFailure) Error() string { return e.reason }

var errHistoryLineTooLong = &historyFailure{historyTooLarge, "a line of the transcript is too large to replay"}

// historyMessage is the shape the app's reader (`getSessionMessages`) yields.
type historyMessage struct {
	Type            string          `json:"type"`
	UUID            string          `json:"uuid"`
	Message         json.RawMessage `json:"message"`
	ParentToolUseID *string         `json:"parent_tool_use_id"`
}

type historyResult struct {
	messages []historyMessage // oldest first
	total    int
	exact    bool
	read     int64 // bytes read (tests)
}

// runAgentHistory is `helper agent-history claude <absolute cwd> <session id>` or
// `helper agent-history pi <absolute cwd> <session id> <session file>`.
func runAgentHistory(args []string, out, stderr io.Writer) int {
	if len(args) > 0 && args[0] == "pi" {
		return runPiHistory(args, out, stderr)
	}
	if len(args) != 3 || args[0] != "claude" || !sessionIDRE.MatchString(args[2]) {
		fmt.Fprintln(stderr, "usage: agent-history claude <absolute directory> <session id>")
		return 2
	}
	root, ok := threadsRoot("agent-history", args[1], stderr)
	if !ok {
		return 2
	}
	return claudeHistoryAnswer(claudeTranscripts(root), args[2], out, stderr)
}

func claudeHistoryAnswer(files []transcriptFile, id string, out, stderr io.Writer) int {
	for _, f := range files {
		if f.id == id {
			res, err := claudeHistory(f)
			return historyAnswer(out, stderr, res, err)
		}
	}
	return historyFail(out, stderr, &historyFailure{historyNoSession, "no such session: " + id})
}

func historyAnswer(out, stderr io.Writer, res historyResult, err error) int {
	if err != nil {
		var f *historyFailure
		if !errors.As(err, &f) {
			f = &historyFailure{historyUnreadable, shortIOError(err)}
		}
		return historyFail(out, stderr, f)
	}
	printJSON(out, map[string]any{"messages": res.messages, "total": res.total, "totalExact": res.exact})
	return 0
}

func historyFail(out, stderr io.Writer, f *historyFailure) int {
	fmt.Fprintln(stderr, "agent-history:", f.reason)
	printJSON(out, map[string]any{"error": f.code, "reason": f.reason})
	return 1
}

// shortIOError is an error without the file path (the app shows it).
func shortIOError(err error) string {
	var pe *fs.PathError
	if errors.As(err, &pe) {
		return pe.Op + ": " + pe.Err.Error()
	}
	return err.Error()
}

func claudeHistory(transcript transcriptFile) (historyResult, error) {
	f, err := transcript.open(os.O_RDONLY)
	if err != nil {
		return historyResult{}, err
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil {
		return historyResult{}, err
	}
	return walkHistory(f, st.Size(), false)
}

// walkHistory runs the walk over one transcript, in Claude's format or (pi) in Pi's.
func walkHistory(f io.ReaderAt, size int64, pi bool) (historyResult, error) {
	w := &historyWalk{file: f, index: map[string]*historyEntry{}, countFrom: -1, pi: pi}
	lines := &backLines{r: f, off: size, block: historyBlock, max: historyMaxLine}
	for !w.done {
		line, at, err := lines.prev()
		if err == io.EOF {
			break
		}
		if err != nil {
			if err == errHistoryLineTooLong && !w.collecting() {
				w.cut = true // counting only: the count stops short
				break
			}
			return historyResult{}, err
		}
		if err := w.line(line, at); err != nil {
			return historyResult{}, err
		}
		if w.collecting() {
			if lines.read > historyScanCeiling {
				return historyResult{}, &historyFailure{historyTooLarge, "the transcript is too large to replay"}
			}
		} else if !w.done {
			if w.countFrom < 0 {
				w.countFrom = lines.read
			} else if lines.read-w.countFrom > historyCountBudget {
				w.cut = true
				break
			}
		}
	}
	// The walk is exact when it ended at the root or a cycle, or at a parent that is in no line
	// read (the chain breaks there, as it always has), unless that parent may have been a line the
	// full index did not keep.
	exact := w.done || (!w.cut && !w.indexFull)
	out := make([]historyMessage, 0, len(w.kept))
	for i := len(w.kept) - 1; i >= 0; i-- {
		out = append(out, w.kept[i])
	}
	return historyResult{messages: out, total: w.total, exact: exact, read: lines.read}, nil
}

// historyEntry is what is remembered of a line passed: enough to follow the chain through it and
// to read its body again, never the body.
type historyEntry struct {
	typ       string // "user"/"assistant" for a replayed message, "" for any other line
	parent    string
	hasParent bool
	used      bool // on the chain already (a second visit is a cycle)
	off       int64
	n         int
}

type historyHead struct {
	Type        string  `json:"type"`
	IsSidechain bool    `json:"isSidechain"`
	IsMeta      bool    `json:"isMeta"`
	UUID        string  `json:"uuid"`
	ParentUUID  *string `json:"parentUuid"`
}

type historyWalk struct {
	file      io.ReaderAt
	index     map[string]*historyEntry // uuid -> its LAST line in the file (the first one met)
	indexFull bool
	started   bool   // the newest message was found
	want      string // the next uuid of the chain
	done      bool   // the chain ended: root, cycle
	cut       bool   // the count stopped short (budget or an over-long line)
	kept      []historyMessage
	keptBytes int
	full      bool // the output budget is spent: later (older) messages are counted only
	total     int
	countFrom int64 // bytes read when the kept messages were complete (-1 before)
	pi        bool  // Pi's session format: id/parentId, the role inside the message
}

func (w *historyWalk) collecting() bool {
	return !w.done && !w.full && len(w.kept) < historyMessages
}

// line takes the next line going backwards (its first byte at file offset at).
func (w *historyWalk) line(line []byte, at int64) error {
	if len(bytes.TrimSpace(line)) == 0 {
		return nil
	}
	var t historyHead
	if w.pi {
		if !piHead(line, &t) {
			return nil
		}
	} else if json.Unmarshal(line, &t) != nil || t.UUID == "" || t.IsSidechain {
		// Sidechain lines are not part of the conversation (a chain through one breaks, as before).
		return nil
	}
	e, known := w.index[t.UUID]
	if !known { // a later line with this uuid wins (every line links; the last one counts)
		e = &historyEntry{hasParent: t.ParentUUID != nil, off: at, n: len(line)}
		if t.ParentUUID != nil {
			e.parent = *t.ParentUUID
		}
		if replayed(t) {
			e.typ = t.Type
		}
		if len(w.index) < historyIndexCap {
			w.index[t.UUID] = e
		} else {
			w.indexFull = true
		}
	}
	if !w.started {
		if !replayed(t) {
			return nil
		}
		w.started, w.want = true, t.UUID
	}
	for w.want != "" {
		var cur *historyEntry
		if w.want == t.UUID {
			cur = e
		} else if x, ok := w.index[w.want]; ok {
			cur = x // a parent written after its child, or met before it was wanted
		} else {
			return nil // further back
		}
		if cur.used {
			w.done = true // a cycle
			return nil
		}
		cur.used = true
		if cur.typ != "" {
			w.total++
			if w.collecting() {
				if err := w.keep(w.want, cur, line, at); err != nil {
					return err
				}
			}
		}
		if !cur.hasParent || cur.parent == "" {
			w.done = true // the root
			return nil
		}
		w.want = cur.parent
	}
	return nil
}

// keep adds a chain message (newest first) unless the output budget is spent.
func (w *historyWalk) keep(id string, e *historyEntry, line []byte, at int64) error {
	raw := line
	if e.off != at {
		raw = make([]byte, e.n)
		if _, err := w.file.ReadAt(raw, e.off); err != nil {
			return err
		}
	}
	var body struct {
		Message json.RawMessage `json:"message"`
	}
	if err := json.Unmarshal(raw, &body); err != nil {
		return err
	}
	msg := clipMessage(body.Message)
	size := len(msg) + len(id) + 64
	if w.keptBytes+size > historyOutputBudget {
		w.full = true // counted, not shown: it is one of the earlier messages
		return nil
	}
	w.keptBytes += size
	w.kept = append(w.kept, historyMessage{Type: e.typ, UUID: id, Message: msg})
	return nil
}

// clipMessage cuts every string longer than historyStringClip (at a character boundary). A
// message with no such string is returned as it is.
func clipMessage(raw json.RawMessage) json.RawMessage {
	if len(raw) <= historyStringClip {
		return raw
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var v any
	if dec.Decode(&v) != nil {
		return raw
	}
	clipped := false
	v = clipStrings(v, &clipped)
	if !clipped {
		return raw
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if enc.Encode(v) != nil {
		return raw
	}
	return bytes.TrimRight(buf.Bytes(), "\n")
}

func clipStrings(v any, clipped *bool) any {
	switch x := v.(type) {
	case string:
		if len(x) > historyStringClip {
			i := historyStringClip
			for i > 0 && !utf8.RuneStart(x[i]) {
				i--
			}
			*clipped = true
			return x[:i]
		}
	case []any:
		for i := range x {
			x[i] = clipStrings(x[i], clipped)
		}
	case map[string]any:
		for k, e := range x {
			x[k] = clipStrings(e, clipped)
		}
	}
	return v
}

// backLines yields a file's lines from the last to the first, reading it in blocks from the end.
// A line is returned without its "\n" (a "\r" before it is left: JSON reads it as space); a file
// without a final newline yields its last line all the same.
type backLines struct {
	r      io.ReaderAt
	off    int64    // file offset of buf[0]
	buf    []byte   // read and not yet returned
	spill  [][]byte // pieces of the current line from later blocks, the last piece first
	spillN int64
	block  int
	max    int64
	read   int64 // bytes read so far
}

func (b *backLines) prev() ([]byte, int64, error) {
	for {
		if i := bytes.LastIndexByte(b.buf, '\n'); i >= 0 {
			line := b.join(b.buf[i+1:])
			at := b.off + int64(i) + 1
			b.buf = b.buf[:i]
			return b.checked(line, at)
		}
		if b.off == 0 {
			if len(b.buf) == 0 && b.spillN == 0 {
				return nil, 0, io.EOF
			}
			line := b.join(b.buf)
			b.buf = nil
			return b.checked(line, 0)
		}
		if len(b.buf) > 0 {
			b.spill = append(b.spill, b.buf)
			b.spillN += int64(len(b.buf))
		}
		if b.spillN > b.max {
			return nil, 0, errHistoryLineTooLong
		}
		n := int64(b.block)
		if n > b.off {
			n = b.off
		}
		b.off -= n
		blk := make([]byte, n)
		if _, err := b.r.ReadAt(blk, b.off); err != nil {
			if err == io.EOF {
				err = errors.New("the transcript got shorter while it was read")
			}
			return nil, 0, err
		}
		b.read += n
		b.buf = blk
	}
}

func (b *backLines) checked(line []byte, at int64) ([]byte, int64, error) {
	if int64(len(line)) > b.max {
		return nil, 0, errHistoryLineTooLong
	}
	return line, at, nil
}

func (b *backLines) join(first []byte) []byte {
	if b.spillN == 0 {
		return first
	}
	line := make([]byte, 0, int64(len(first))+b.spillN)
	line = append(line, first...)
	for i := len(b.spill) - 1; i >= 0; i-- {
		line = append(line, b.spill[i]...)
	}
	b.spill, b.spillN = nil, 0
	return line
}

// replayed reports whether a line is a message the history shows.
func replayed(t historyHead) bool {
	switch t.Type {
	case "user", "assistant":
		return !t.IsMeta
	case "toolResult": // Pi only: a tool's result is a message of its own
		return true
	}
	return false
}

// piHead reads a line of a Pi session file into the walk's shape: every entry links by
// id/parentId, and a "message" entry is shown when its role is user, assistant or toolResult.
// The header ("session") is no part of the chain.
func piHead(line []byte, t *historyHead) bool {
	var h struct {
		Type     string  `json:"type"`
		ID       string  `json:"id"`
		ParentID *string `json:"parentId"`
		Message  struct {
			Role string `json:"role"`
		} `json:"message"`
	}
	if json.Unmarshal(line, &h) != nil || h.ID == "" || h.Type == "session" {
		return false
	}
	*t = historyHead{UUID: h.ID, ParentUUID: h.ParentID, IsMeta: true}
	if h.Type == "message" {
		switch h.Message.Role {
		case "user", "assistant", "toolResult":
			t.Type, t.IsMeta = h.Message.Role, false
		}
	}
	return true
}

const piHeaderMax = 64 << 10

// runPiHistory is `helper agent-history pi <absolute cwd> <session id> <session file>`. The file is
// the path Pi reported in get_state, so it is untrusted: it is read only when it is absolute and
// clean, named for this session, a regular file (never a link) owned by this user, and its first
// line is a Pi session header with this id and directory. Any other case is `unreadable`, and no
// failure text holds the path.
func runPiHistory(args []string, out, stderr io.Writer) int {
	if len(args) != 4 || !piSessionIDRE.MatchString(args[2]) {
		fmt.Fprintln(stderr, "usage: agent-history pi <absolute directory> <session id> <session file>")
		return 2
	}
	root, ok := threadsRoot("agent-history", args[1], stderr)
	if !ok {
		return 2
	}
	f, size, fail := openPiSession(args[3], args[2], []string{args[1], root})
	if fail != nil {
		return historyFail(out, stderr, fail)
	}
	defer f.Close()
	res, err := walkHistory(f, size, true)
	return historyAnswer(out, stderr, res, err)
}

func piUnreadable(reason string) *historyFailure {
	return &historyFailure{historyUnreadable, "the session file " + reason}
}

// openPiSession opens a Pi session file after the checks runPiHistory names.
func openPiSession(path, id string, dirs []string) (*os.File, int64, *historyFailure) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path || strings.ContainsRune(path, 0) {
		return nil, 0, piUnreadable("path is not absolute and clean")
	}
	if !strings.HasSuffix(filepath.Base(path), "_"+id+".jsonl") {
		return nil, 0, piUnreadable("is not named for this session")
	}
	lst, err := os.Lstat(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, 0, &historyFailure{historyNoSession, "no session file"}
	}
	if err != nil {
		return nil, 0, piUnreadable("cannot be read")
	}
	if fail := ownRegularFile(lst); fail != nil {
		return nil, 0, fail
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW, 0)
	if err != nil {
		return nil, 0, piUnreadable("cannot be read")
	}
	st, err := f.Stat()
	if err != nil || !os.SameFile(st, lst) {
		f.Close()
		return nil, 0, piUnreadable("changed while it was opened")
	}
	return validateOpenPiSession(f, st.Size(), id, dirs)
}

func openScopedPiSession(file transcriptFile, id string, dirs []string) (*os.File, int64, *historyFailure) {
	if !strings.HasSuffix(file.path, "_"+id+".jsonl") {
		return nil, 0, piUnreadable("is not named for this session")
	}
	f, err := file.open(os.O_RDONLY)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, 0, &historyFailure{historyNoSession, "no session file"}
	}
	if err != nil {
		return nil, 0, piUnreadable("could not be opened in this profile")
	}
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return nil, 0, piUnreadable("cannot be read")
	}
	return validateOpenPiSession(f, st.Size(), id, dirs)
}

func validateOpenPiSession(f *os.File, size int64, id string, dirs []string) (*os.File, int64, *historyFailure) {
	head := make([]byte, piHeaderMax)
	n, _ := f.ReadAt(head, 0)
	first, _, _ := bytes.Cut(head[:n], []byte("\n"))
	var h struct {
		Type string `json:"type"`
		ID   string `json:"id"`
		Cwd  string `json:"cwd"`
	}
	if json.Unmarshal(first, &h) != nil || h.Type != "session" {
		f.Close()
		return nil, 0, piUnreadable("does not start with a Pi session header")
	}
	if h.ID != id {
		f.Close()
		return nil, 0, piUnreadable("belongs to another session")
	}
	if !slices.Contains(dirs, h.Cwd) {
		f.Close()
		return nil, 0, piUnreadable("belongs to another directory")
	}
	return f, size, nil
}

// ownRegularFile refuses a link, a directory or a device, and a file another user owns.
func ownRegularFile(st fs.FileInfo) *historyFailure {
	if !st.Mode().IsRegular() {
		return piUnreadable("is not a regular file")
	}
	if sys, ok := st.Sys().(*syscall.Stat_t); !ok || int(sys.Uid) != os.Getuid() {
		return piUnreadable("belongs to another user")
	}
	return nil
}
