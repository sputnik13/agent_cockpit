package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type threadsReply struct {
	Sessions []threadInfo `json:"sessions"`
}

// claudeHome points CLAUDE_CONFIG_DIR at a fixture and returns the slug directory of cwd.
func claudeHome(t *testing.T, cwd string) string {
	t.Helper()
	cfg := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", cfg)
	dir := filepath.Join(cfg, "projects", slugRE.ReplaceAllString(cwd, "-"))
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	return dir
}

func writeTranscript(t *testing.T, dir, id string, age time.Duration, lines ...string) string {
	t.Helper()
	p := filepath.Join(dir, id+".jsonl")
	if err := os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	at := time.Now().Add(-age)
	_ = os.Chtimes(p, at, at)
	return p
}

func user(text string) string {
	return fmt.Sprintf(`{"type":"user","uuid":"u","gitBranch":"main","message":{"role":"user","content":%q}}`, text)
}

func runThreads(t *testing.T, args ...string) (threadsReply, int, string) {
	t.Helper()
	var out, errb strings.Builder
	code := runAgentThreads(args, &out, &errb)
	var r threadsReply
	if code == 0 {
		if err := json.Unmarshal([]byte(out.String()), &r); err != nil {
			t.Fatalf("output %q: %v", out.String(), err)
		}
	}
	return r, code, errb.String()
}

func TestAgentThreadsClaudeListsNewestFirstWithTitleAndBranch(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	writeTranscript(t, dir, "aaaaaaaa-1", 3*time.Hour, user("first prompt  of\nthe old one"))
	writeTranscript(t, dir, "bbbbbbbb-2", time.Hour,
		user("<system-reminder>machine</system-reminder>"),
		user("real prompt"),
		`{"type":"ai-title","aiTitle":"An AI title"}`,
		`{"type":"assistant","uuid":"a","gitBranch":"feat/x","message":{"role":"assistant","content":[]}}`)
	writeTranscript(t, dir, "cccccccc-3", 2*time.Hour, `{"type":"user","isSidechain":true,"uuid":"s","message":{"content":"side"}}`, `{"type":"custom-title","customTitle":"Side"}`)
	writeTranscript(t, dir, "dddddddd-4", time.Minute, `{"type":"file-history-snapshot"}`)
	writeTranscript(t, dir, "eeeeeeee-5", 4*time.Hour, user("x"), `{"type":"custom-title","customTitle":"Named"}`)
	_ = os.WriteFile(filepath.Join(dir, "notes.txt"), []byte("x"), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "bad.jsonl"), []byte("x"), 0o644) // id too short

	r, code, errs := runThreads(t, "claude", cwd)
	if code != 0 {
		t.Fatalf("code %d %s", code, errs)
	}
	var got []string
	for _, s := range r.Sessions {
		got = append(got, s.ID+"|"+s.Title+"|"+s.Branch)
	}
	want := []string{"bbbbbbbb-2|An AI title|feat/x", "aaaaaaaa-1|first prompt of the old one|main", "eeeeeeee-5|Named|main"}
	if strings.Join(got, ";") != strings.Join(want, ";") {
		t.Fatalf("got %v want %v", got, want)
	}
	if age := time.Since(time.UnixMilli(r.Sessions[0].UpdatedAt)); age < 59*time.Minute || age > 61*time.Minute {
		t.Fatalf("updatedAt is not the file's mtime in ms: %v", r.Sessions[0].UpdatedAt)
	}
}

func TestAgentThreadsIsBoundedAndPrintsAnEmptyListForNoSessions(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	if r, code, _ := runThreads(t, "claude", cwd); code != 0 || r.Sessions == nil || len(r.Sessions) != 0 {
		t.Fatalf("empty: %+v %d", r, code)
	}
	for i := 0; i < 60; i++ {
		writeTranscript(t, dir, fmt.Sprintf("sess%04d-x", i), time.Duration(i)*time.Minute, user("p"))
	}
	r, _, _ := runThreads(t, "claude", cwd)
	if len(r.Sessions) != maxThreads || r.Sessions[0].ID != "sess0000-x" {
		t.Fatalf("%d sessions, first %s", len(r.Sessions), r.Sessions[0].ID)
	}
}

func TestAgentThreadsResolvesASymlinkedDirectoryAndRefusesBadArguments(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	writeTranscript(t, dir, "aaaaaaaa-1", 0, user("p"))
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(cwd, link); err != nil {
		t.Fatal(err)
	}
	if r, code, _ := runThreads(t, "claude", link); code != 0 || len(r.Sessions) != 1 {
		t.Fatalf("symlink: %+v %d", r, code)
	}
	for _, a := range [][]string{{"claude", "rel"}, {"claude", filepath.Join(cwd, "nope")}, {"other", cwd}, {"claude"}, {"claude", cwd, "x"}} {
		if _, code, _ := runThreads(t, a...); code == 0 {
			t.Fatalf("%v accepted", a)
		}
	}
}

func TestAgentThreadsReadsLongTranscriptsFromTheirEdges(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	pad := `{"type":"assistant","uuid":"p","message":{"content":"` + strings.Repeat("z", 1000) + `"}}`
	lines := []string{user("opening prompt")}
	for i := 0; i < 400; i++ {
		lines = append(lines, pad)
	}
	lines = append(lines, `{"type":"user","uuid":"t","gitBranch":"late-branch","message":{"content":"tail"}}`)
	writeTranscript(t, dir, "aaaaaaaa-1", 0, lines...)
	r, _, _ := runThreads(t, "claude", cwd)
	if len(r.Sessions) != 1 || r.Sessions[0].Title != "opening prompt" || r.Sessions[0].Branch != "late-branch" {
		t.Fatalf("%+v", r.Sessions)
	}
}

const fakeThreadListSh = `#!/bin/sh
read l; echo '{"id":1,"result":{"userAgent":"fake"}}'
read l
read l
echo "$l" > "STAMP"
echo '{"id":2,"result":{"data":[{"id":"019a0000-aaaa","name":null,"preview":"older  thing","updatedAt":1700000000,"gitInfo":{"branch":"dev"}},{"id":"019b0000-bbbb","name":"Named","preview":"p","updatedAt":1800000000.5},{"id":"bad id","preview":"x","updatedAt":1}]}}'
sleep 5
`

func TestAgentThreadsCodexAsksThreadListOnlyAndMapsTheThreads(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	bin := t.TempDir()
	stamp := filepath.Join(bin, "request.json")
	_ = os.WriteFile(filepath.Join(bin, "codex"), []byte(strings.ReplaceAll(fakeThreadListSh, "STAMP", stamp)), 0o755)
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	r, code, errs := runThreads(t, "codex", cwd)
	if code != 0 {
		t.Fatalf("code %d %s", code, errs)
	}
	if len(r.Sessions) != 2 || r.Sessions[0] != (threadInfo{ID: "019b0000-bbbb", Title: "Named", UpdatedAt: 1800000000500}) ||
		r.Sessions[1] != (threadInfo{ID: "019a0000-aaaa", Title: "older thing", UpdatedAt: 1700000000000, Branch: "dev"}) {
		t.Fatalf("%+v", r.Sessions)
	}
	// Consent-neutral: exactly a thread/list for the directory, never a start or resume.
	raw, _ := os.ReadFile(stamp)
	if !strings.Contains(string(raw), `"method":"thread/list"`) || strings.Contains(string(raw), "thread/start") || strings.Contains(string(raw), "thread/resume") {
		t.Fatalf("request %s", raw)
	}
}

func TestAgentThreadsCodexReportsAnErrorAnswer(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	bin := t.TempDir()
	script := "#!/bin/sh\nread l; echo '{\"id\":1,\"result\":{}}'\nread l\nread l; echo '{\"id\":2,\"error\":{\"message\":\"nope\"}}'\nsleep 5\n"
	_ = os.WriteFile(filepath.Join(bin, "codex"), []byte(script), 0o755)
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	var out, errb strings.Builder
	if code := runAgentThreads([]string{"codex", cwd}, &out, &errb); code != 1 || out.Len() != 0 || !strings.Contains(errb.String(), "agent-threads: nope") {
		t.Fatalf("code %d out %q err %q", code, out.String(), errb.String())
	}
}

func TestAgentHistoryReplaysTheConversationChainOldestFirst(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	writeTranscript(t, dir, "aaaaaaaa-1", 0,
		`{"type":"user","uuid":"1","parentUuid":null,"message":{"role":"user","content":"hi"}}`,
		`{"type":"system","uuid":"2","parentUuid":"1","subtype":"x"}`,
		`{"type":"assistant","uuid":"3","parentUuid":"2","message":{"role":"assistant","content":[{"type":"text","text":"hello"}]}}`,
		`{"type":"assistant","uuid":"x","parentUuid":"1","message":{"role":"assistant","content":"rewound branch"}}`,
		`{"type":"user","uuid":"4","parentUuid":"3","isSidechain":true,"message":{"content":"side"}}`,
		`{"type":"assistant","uuid":"5","parentUuid":"3","message":{"role":"assistant","content":[{"type":"text","text":"more"}]}}`)
	var out, errb strings.Builder
	if code := runAgentHistory([]string{"claude", cwd, "aaaaaaaa-1"}, &out, &errb); code != 0 {
		t.Fatalf("code %d %s", code, errb.String())
	}
	var r struct {
		Messages []historyMessage `json:"messages"`
		Total    int              `json:"total"`
	}
	if err := json.Unmarshal([]byte(out.String()), &r); err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, m := range r.Messages {
		ids = append(ids, m.UUID)
	}
	if strings.Join(ids, ",") != "1,3,5" || r.Total != 3 || r.Messages[0].Type != "user" || !strings.Contains(out.String(), `"parent_tool_use_id":null`) {
		t.Fatalf("%v total %d %s", ids, r.Total, out.String())
	}
}

func TestAgentHistoryIsBoundedAndRefusesUnknownSessionsAndBadArguments(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	var lines []string
	parent := "null"
	for i := 0; i < historyMessages+25; i++ {
		lines = append(lines, fmt.Sprintf(`{"type":"user","uuid":"m%d","parentUuid":%s,"message":{"content":"p%d"}}`, i, parent, i))
		parent = fmt.Sprintf(`"m%d"`, i)
	}
	writeTranscript(t, dir, "aaaaaaaa-1", 0, lines...)
	var out, errb strings.Builder
	if code := runAgentHistory([]string{"claude", cwd, "aaaaaaaa-1"}, &out, &errb); code != 0 {
		t.Fatal(errb.String())
	}
	var r struct {
		Messages []historyMessage `json:"messages"`
		Total    int              `json:"total"`
	}
	_ = json.Unmarshal([]byte(out.String()), &r)
	if len(r.Messages) != historyMessages || r.Total != historyMessages+25 || r.Messages[len(r.Messages)-1].UUID != fmt.Sprintf("m%d", historyMessages+24) {
		t.Fatalf("%d messages total %d", len(r.Messages), r.Total)
	}
	for _, a := range [][]string{{"claude", cwd, "zzzzzzzz-9"}, {"claude", cwd, "../../etc"}, {"codex", cwd, "aaaaaaaa-1"}, {"claude", "rel", "aaaaaaaa-1"}} {
		if code := runAgentHistory(a, &out, &errb); code == 0 {
			t.Fatalf("%v accepted", a)
		}
	}
}
