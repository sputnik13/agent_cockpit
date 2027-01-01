package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// withHistoryLimits sets the window variables for one test.
func withHistoryLimits(t *testing.T, block int, ceiling, count int64) {
	t.Helper()
	b, c, n := historyBlock, historyScanCeiling, historyCountBudget
	historyBlock, historyScanCeiling, historyCountBudget = block, ceiling, count
	t.Cleanup(func() { historyBlock, historyScanCeiling, historyCountBudget = b, c, n })
}

func msgLine(typ, id, parent, text string) string {
	p := "null"
	if parent != "" {
		p = fmt.Sprintf("%q", parent)
	}
	return fmt.Sprintf(`{"type":%q,"uuid":%q,"parentUuid":%s,"message":{"role":%q,"content":%q}}`, typ, id, p, typ, text)
}

func historyOf(t *testing.T, content string) historyResult {
	t.Helper()
	p := filepath.Join(t.TempDir(), "s.jsonl")
	if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	r, err := claudeHistory(transcriptFile{path: p})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func idsOf(r historyResult) string {
	var ids []string
	for _, m := range r.messages {
		ids = append(ids, m.UUID)
	}
	return strings.Join(ids, ",")
}

func TestBackLinesYieldsEveryLineAtItsOffsetForAnyBlockSize(t *testing.T) {
	for _, content := range []string{
		"", "a", "a\n", "\n", "\n\na\n", "ab\ncd\r\nef", "one\r\ntwo\r\n", strings.Repeat("x", 50) + "\nyy\n" + strings.Repeat("z", 23),
	} {
		var want []string // empty lines carry nothing and are not compared
		for _, l := range strings.Split(content, "\n") {
			if l != "" {
				want = append(want, l)
			}
		}
		for block := 1; block <= 9; block++ {
			b := &backLines{r: strings.NewReader(content), off: int64(len(content)), block: block, max: 1 << 20}
			var got []string
			for {
				line, at, err := b.prev()
				if err == io.EOF {
					break
				}
				if err != nil {
					t.Fatal(err)
				}
				if content[at:at+int64(len(line))] != string(line) {
					t.Fatalf("%q block %d: line %q at %d", content, block, line, at)
				}
				if len(line) > 0 {
					got = append([]string{string(line)}, got...)
				}
			}
			if strings.Join(got, "|") != strings.Join(want, "|") || len(got) != len(want) {
				t.Fatalf("%q block %d: %q want %q", content, block, got, want)
			}
		}
	}
}

func TestBackLinesRefusesALineOverTheLimit(t *testing.T) {
	content := "short\n" + strings.Repeat("x", 100) + "\n"
	b := &backLines{r: strings.NewReader(content), off: int64(len(content)), block: 8, max: 64}
	if _, _, err := b.prev(); err != nil { // the empty line after the last newline
		t.Fatal(err)
	}
	if _, _, err := b.prev(); err != errHistoryLineTooLong {
		t.Fatalf("err %v", err)
	}
}

func TestAgentHistoryTailFirstKeepsTheOldRules(t *testing.T) {
	// Rewound branch, a system line linking the chain, a sidechain, a meta prompt, CRLF line ends,
	// no final newline: the same answer for every block size.
	content := strings.Join([]string{
		msgLine("user", "1", "", "hi"),
		`{"type":"system","uuid":"2","parentUuid":"1","subtype":"x"}`,
		msgLine("assistant", "3", "2", "hello"),
		msgLine("assistant", "x", "1", "rewound branch"),
		`{"type":"user","uuid":"4","parentUuid":"3","isSidechain":true,"message":{"content":"side"}}`,
		`{"type":"user","uuid":"m","parentUuid":"3","isMeta":true,"message":{"content":"meta"}}`,
		msgLine("assistant", "5", "m", "more"),
		`{"type":"assistant","uuid":"6","parentUuid":"5","isSidechain":true,"message":{"content":"side, newest"}}`,
	}, "\r\n")
	for _, block := range []int{1, 7, 64, 1 << 20} {
		withHistoryLimits(t, block, 1<<30, 1<<30)
		r := historyOf(t, content)
		if idsOf(r) != "1,3,5" || r.total != 3 || !r.exact {
			t.Fatalf("block %d: %s total %d exact %v", block, idsOf(r), r.total, r.exact)
		}
	}
}

func TestAgentHistoryUsesTheLastLineOfAUUID(t *testing.T) {
	r := historyOf(t, strings.Join([]string{
		msgLine("user", "1", "", "first copy"),
		msgLine("user", "1", "", "second copy"),
	}, "\n")+"\n")
	if len(r.messages) != 1 || !strings.Contains(string(r.messages[0].Message), "second copy") || r.total != 1 {
		t.Fatalf("%+v", r)
	}
}

func TestAgentHistoryFollowsAParentWrittenAfterItsChild(t *testing.T) {
	r := historyOf(t, strings.Join([]string{
		msgLine("user", "1", "", "root"),
		msgLine("assistant", "3", "2", "child"),
		msgLine("user", "2", "1", "parent written late"),
		`{"type":"system","uuid":"s","parentUuid":"3"}`,
	}, "\n"))
	// The newest message is "2" (the last message line), whose chain is 2 -> 1.
	if idsOf(r) != "1,2" || r.total != 2 || !r.exact {
		t.Fatalf("%s total %d", idsOf(r), r.total)
	}
	r = historyOf(t, strings.Join([]string{
		msgLine("user", "1", "", "root"),
		msgLine("assistant", "3", "2", "child, newest"),
		`{"type":"system","uuid":"2","parentUuid":"1"}`,
	}, "\n"))
	// "3" is the newest message line: its parent is only after it in the file.
	if idsOf(r) != "1,3" || r.total != 2 {
		t.Fatalf("%s total %d", idsOf(r), r.total)
	}
}

func TestAgentHistoryStopsAtACycleAndAtAMissingParent(t *testing.T) {
	r := historyOf(t, strings.Join([]string{
		msgLine("user", "a", "b", "a"),
		msgLine("assistant", "b", "a", "b"),
	}, "\n"))
	if idsOf(r) != "a,b" || r.total != 2 || !r.exact {
		t.Fatalf("cycle: %s total %d", idsOf(r), r.total)
	}
	r = historyOf(t, strings.Join([]string{
		msgLine("user", "1", "", "old root"),
		msgLine("user", "2", "gone", "after a missing parent"),
		msgLine("assistant", "3", "2", "answer"),
	}, "\n"))
	if idsOf(r) != "2,3" || r.total != 2 || !r.exact {
		t.Fatalf("missing parent: %s total %d", idsOf(r), r.total)
	}
}

func TestAgentHistoryIgnoresAPartialLastLine(t *testing.T) {
	r := historyOf(t, msgLine("user", "1", "", "hi")+"\n"+msgLine("assistant", "2", "1", "yo")+"\n"+`{"type":"user","uuid":"3","parentUu`)
	if idsOf(r) != "1,2" || r.total != 2 {
		t.Fatalf("%s total %d", idsOf(r), r.total)
	}
}

// chain writes n messages linked in order, each with filler between it and its parent.
func chain(n int, filler string) string {
	var b strings.Builder
	parent := ""
	for i := 0; i < n; i++ {
		typ := "user"
		if i%2 == 1 {
			typ = "assistant"
		}
		id := fmt.Sprintf("m%d", i)
		b.WriteString(msgLine(typ, id, parent, fmt.Sprintf("text %d", i)) + "\n")
		if filler != "" {
			b.WriteString(filler + "\n")
		}
		parent = id
	}
	return b.String()
}

func TestAgentHistoryReadsOnlyTheTailItNeeds(t *testing.T) {
	content := chain(5000, `{"type":"progress","uuid":"","data":"`+strings.Repeat("p", 200)+`"}`)
	withHistoryLimits(t, 4096, 1<<30, 1<<30)
	r := historyOf(t, content)
	if r.total != 5000 || !r.exact || len(r.messages) != historyMessages || r.messages[0].UUID != "m4800" || r.messages[historyMessages-1].UUID != "m4999" {
		t.Fatalf("total %d exact %v n %d", r.total, r.exact, len(r.messages))
	}
	// With no count budget the walk stops right after the kept messages: a lower bound.
	withHistoryLimits(t, 4096, 1<<30, 0)
	r = historyOf(t, content)
	per := int64(len(content) / 5000)
	if r.exact || r.total < historyMessages || r.total > historyMessages+50 || r.read > per*(historyMessages+50) || idsOf(r) == "" {
		t.Fatalf("total %d exact %v read %d of %d", r.total, r.exact, r.read, len(content))
	}
	// The runner reports the lower bound as such.
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	if err := os.WriteFile(filepath.Join(dir, "aaaaaaaa-1.jsonl"), []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	var out, errb strings.Builder
	if code := runAgentHistory([]string{"claude", cwd, "aaaaaaaa-1"}, &out, &errb); code != 0 {
		t.Fatal(errb.String())
	}
	var res struct {
		Total      int   `json:"total"`
		TotalExact *bool `json:"totalExact"`
	}
	_ = json.Unmarshal([]byte(out.String()), &res)
	if res.TotalExact == nil || *res.TotalExact || res.Total < historyMessages {
		t.Fatalf("%s", out.String())
	}
}

func TestAgentHistoryFollowsAChainBackBeyondTheWindow(t *testing.T) {
	// The newest prompt was rewound to the first message: an abandoned branch many blocks long
	// sits between them.
	abandoned := chain(300, "")
	abandoned = strings.ReplaceAll(abandoned, `"uuid":"m`, `"uuid":"old`)
	abandoned = strings.ReplaceAll(abandoned, `"parentUuid":"m`, `"parentUuid":"old`)
	content := msgLine("user", "root", "", "first") + "\n" + abandoned + msgLine("user", "new", "root", "after rewind") + "\n"
	withHistoryLimits(t, 64, 1<<30, 1<<30)
	r := historyOf(t, content)
	if idsOf(r) != "root,new" || r.total != 2 || !r.exact || r.read != int64(len(content)) {
		t.Fatalf("%s total %d read %d", idsOf(r), r.total, r.read)
	}
	// The same file over the ceiling is refused as too large, with that reason.
	withHistoryLimits(t, 64, 1024, 1<<30)
	p := filepath.Join(t.TempDir(), "s.jsonl")
	_ = os.WriteFile(p, []byte(content), 0o644)
	if _, err := claudeHistory(transcriptFile{path: p}); err == nil || err.(*historyFailure).code != historyTooLarge {
		t.Fatalf("err %v", err)
	}
}

func TestAgentHistoryFailuresAreTypedOnStdout(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	run := func(id string) (map[string]any, int, string) {
		var out, errb strings.Builder
		code := runAgentHistory([]string{"claude", cwd, id}, &out, &errb)
		var r map[string]any
		_ = json.Unmarshal([]byte(out.String()), &r)
		return r, code, errb.String()
	}
	// No transcript yet: its own code (and the stderr line an older app reads).
	r, code, errs := run("zzzzzzzz-9")
	if code != 1 || r["error"] != historyNoSession || !strings.Contains(errs, "agent-history: no such session: zzzzzzzz-9") {
		t.Fatalf("%d %v %q", code, r, errs)
	}
	// A line over the limit: too large.
	defer func(m int64) { historyMaxLine = m }(historyMaxLine)
	historyMaxLine = 1024
	writeTranscript(t, dir, "aaaaaaaa-2", 0, msgLine("user", "1", "", strings.Repeat("y", 4096)))
	if r, code, _ = run("aaaaaaaa-2"); code != 1 || r["error"] != historyTooLarge || r["reason"] == "" {
		t.Fatalf("%d %v", code, r)
	}
	// An unreadable file: the reason without its path.
	p := writeTranscript(t, dir, "aaaaaaaa-3", 0, msgLine("user", "1", "", "x"))
	_ = os.Chmod(p, 0)
	defer os.Chmod(p, 0o644)
	if os.Geteuid() != 0 {
		if r, code, _ = run("aaaaaaaa-3"); code != 1 || r["error"] != historyUnreadable || strings.Contains(fmt.Sprint(r["reason"]), dir) {
			t.Fatalf("%d %v", code, r)
		}
	}
}

func TestAgentHistoryClipsLongStringsAndKeepsItsOutputBounded(t *testing.T) {
	long := strings.Repeat("é", historyStringClip) // two bytes each: the cut lands mid-character
	content := msgLine("user", "1", "", "small") + "\n" + msgLine("assistant", "2", "1", long) + "\n"
	r := historyOf(t, content)
	if len(r.messages) != 2 {
		t.Fatalf("%d", len(r.messages))
	}
	var m struct {
		Content string `json:"content"`
	}
	if err := json.Unmarshal(r.messages[1].Message, &m); err != nil {
		t.Fatal(err)
	}
	if len(m.Content) > historyStringClip || len(m.Content) < historyStringClip-1 || !strings.HasPrefix(long, m.Content) {
		t.Fatalf("clipped to %d", len(m.Content))
	}
	// Output budget: the older messages that do not fit are counted, not kept.
	defer func(b int) { historyOutputBudget = b }(historyOutputBudget)
	historyOutputBudget = 3000
	r = historyOf(t, chain(100, ""))
	n := 0
	for _, x := range r.messages {
		n += len(x.Message) + len(x.UUID) + 64
	}
	if n > 3000 || len(r.messages) == 0 || r.total != 100 || !r.exact || r.messages[len(r.messages)-1].UUID != "m99" {
		t.Fatalf("kept %d (%d bytes) total %d", len(r.messages), n, r.total)
	}
}

// A real large transcript: about 150 MB, the newest messages at its end.
func TestAgentHistoryOfALargeTranscript(t *testing.T) {
	if testing.Short() {
		t.Skip("writes about 150 MB")
	}
	p := filepath.Join(t.TempDir(), "big.jsonl")
	f, err := os.Create(p)
	if err != nil {
		t.Fatal(err)
	}
	w := bufio.NewWriterSize(f, 1<<20)
	body := strings.Repeat("lorem ipsum ", 1000) // ~12 KB per message
	parent := ""
	const n = 12000
	for i := 0; i < n; i++ {
		id := fmt.Sprintf("u%d", i)
		fmt.Fprintln(w, msgLine("user", id, parent, body))
		parent = id
	}
	if err := w.Flush(); err != nil {
		t.Fatal(err)
	}
	st, _ := f.Stat()
	f.Close()
	if st.Size() < 100<<20 {
		t.Fatalf("only %d bytes", st.Size())
	}
	withHistoryLimits(t, 1<<20, 1<<30, 0)
	r, err := claudeHistory(transcriptFile{path: p})
	if err != nil {
		t.Fatal(err)
	}
	if len(r.messages) != historyMessages || r.messages[historyMessages-1].UUID != fmt.Sprintf("u%d", n-1) || r.exact || r.read > 8<<20 {
		t.Fatalf("n %d exact %v read %d", len(r.messages), r.exact, r.read)
	}
	// With the default count budget the whole chain is counted exactly.
	withHistoryLimits(t, 1<<20, 1<<30, 256<<20)
	r, err = claudeHistory(transcriptFile{path: p})
	if err != nil || r.total != n || !r.exact || !bytes.Contains(r.messages[0].Message, []byte("lorem")) {
		t.Fatalf("total %d exact %v err %v", r.total, r.exact, err)
	}
}
