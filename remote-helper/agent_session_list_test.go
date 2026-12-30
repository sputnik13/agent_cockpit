package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// ---- agent-threads pi: Pi's session directory, read with the helper's path checks ----

const (
	piID1 = "11111111-1111-4111-8111-111111111111"
	piID2 = "22222222-2222-4222-8222-222222222222"
	piID3 = "33333333-3333-4333-8333-333333333333"
)

// piHome points PI_CODING_AGENT_DIR at a fixture and returns the session directory Pi uses for cwd.
func piHome(t *testing.T, cwd string) string {
	t.Helper()
	agent := t.TempDir()
	t.Setenv("PI_CODING_AGENT_DIR", agent)
	t.Setenv("PI_CODING_AGENT_SESSION_DIR", "")
	dir := filepath.Join(agent, "sessions", "--"+strings.ReplaceAll(strings.TrimPrefix(cwd, "/"), "/", "-")+"--")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	return dir
}

func aged(t *testing.T, path string, age time.Duration) {
	t.Helper()
	at := time.Now().Add(-age)
	if err := os.Chtimes(path, at, at); err != nil {
		t.Fatal(err)
	}
}

type threadsAnswer struct {
	Sessions []threadInfo `json:"sessions"`
	Actions  []string     `json:"actions"`
}

func threadsOf(t *testing.T, args ...string) (threadsAnswer, int, string) {
	t.Helper()
	var out, errb strings.Builder
	code := runAgentThreads(args, &out, &errb)
	var r threadsAnswer
	if code == 0 {
		if err := json.Unmarshal([]byte(out.String()), &r); err != nil {
			t.Fatalf("output %q: %v", out.String(), err)
		}
	}
	return r, code, errb.String()
}

func TestPiSessionDirIsPisOwnLayout(t *testing.T) {
	t.Setenv("PI_CODING_AGENT_SESSION_DIR", "")
	t.Setenv("PI_CODING_AGENT_DIR", "/h/agent")
	if got := piSessionDir("/srv/my app:x"); got != "/h/agent/sessions/--srv-my app-x--" {
		t.Fatalf("got %q", got)
	}
	t.Setenv("PI_CODING_AGENT_DIR", "rel")
	if got := piSessionDir("/srv/p"); got != "/srv/p/rel/sessions/--srv-p--" {
		t.Fatalf("a relative agent dir resolves against the session's directory: %q", got)
	}
	t.Setenv("PI_CODING_AGENT_SESSION_DIR", "/s/all")
	if got := piSessionDir("/srv/p"); got != "/s/all" {
		t.Fatalf("the session dir variable wins: %q", got)
	}
	home, _ := os.UserHomeDir()
	t.Setenv("PI_CODING_AGENT_SESSION_DIR", "~/pi-s")
	if got := piSessionDir("/srv/p"); got != filepath.Join(home, "pi-s") {
		t.Fatalf("tilde: %q", got)
	}
	t.Setenv("PI_CODING_AGENT_SESSION_DIR", "")
	t.Setenv("PI_CODING_AGENT_DIR", "")
	if got := piSessionDir("/srv/p"); got != filepath.Join(home, ".pi", "agent", "sessions", "--srv-p--") {
		t.Fatalf("default: %q", got)
	}
}

func TestAgentThreadsPiListsThisDirectorysSessionsNewestFirst(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := piHome(t, cwd)
	old := piSessionFile(t, dir, cwd, piID1, []string{piEntry("a", "", "user", "first  prompt\nof the old one"), piEntry("b", "a", "assistant", "ok")})
	aged(t, old, 3*time.Hour)
	named := piSessionFile(t, dir, cwd, piID2, []string{
		piEntry("a", "", "user", "something"),
		`{"type":"session_info","id":"n1","parentId":"a","name":"Earlier name"}`,
		`{"type":"session_info","id":"n2","parentId":"n1","name":"  Named  "}`,
	})
	aged(t, named, time.Hour)
	cleared := piSessionFile(t, dir, cwd, piID3, []string{
		piEntry("a", "", "user", "the prompt"),
		`{"type":"session_info","id":"n1","parentId":"a","name":"gone"}`,
		`{"type":"session_info","id":"n2","parentId":"n1"}`,
	})
	aged(t, cleared, 2*time.Hour)
	r, code, errs := threadsOf(t, "pi", cwd)
	if code != 0 {
		t.Fatalf("code %d %s", code, errs)
	}
	got := []string{}
	for _, s := range r.Sessions {
		got = append(got, s.ID+"="+s.Title)
	}
	want := []string{piID2 + "=Named", piID3 + "=the prompt", piID1 + "=first prompt of the old one"}
	if strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("got %v\nwant %v", got, want)
	}
	// Pi sessions offer no archive or delete.
	if r.Actions == nil || len(r.Actions) != 0 {
		t.Fatalf("actions %v", r.Actions)
	}
}

func TestAgentThreadsPiListsOnlyChecked(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := piHome(t, cwd)
	piSessionFile(t, dir, cwd, piID1, []string{piEntry("a", "", "user", "kept")})
	// Another directory's session in the same directory (a copied file): its header says so.
	piSessionFile(t, dir, "/elsewhere", piID2, []string{piEntry("a", "", "user", "other dir")})
	// A header whose id is not the file's.
	p := filepath.Join(dir, "2026-12-19T10-00-00-000Z_"+piID3+".jsonl")
	_ = os.WriteFile(p, []byte(fmt.Sprintf(`{"type":"session","id":%q,"cwd":%q}`+"\n%s\n", piID1, cwd, piEntry("a", "", "user", "wrong id"))), 0o600)
	// A link to a real session elsewhere, a name that is not Pi's, a directory, not a header.
	target := piSessionFile(t, t.TempDir(), cwd, "44444444-4444-4444-8444-444444444444", []string{piEntry("a", "", "user", "linked")})
	_ = os.Symlink(target, filepath.Join(dir, "2026-12-19T10-00-00-000Z_44444444-4444-4444-8444-444444444444.jsonl"))
	_ = os.WriteFile(filepath.Join(dir, "notes_"+piID3+".txt"), []byte("x"), 0o600)
	_ = os.Mkdir(filepath.Join(dir, "x_55555555-5555-4555-8555-555555555555.jsonl"), 0o700)
	_ = os.WriteFile(filepath.Join(dir, "2026_66666666-6666-4666-8666-666666666666.jsonl"), []byte(piEntry("a", "", "user", "no header")+"\n"), 0o600)
	// A first line that is not a session header, with the file's id and this directory.
	_ = os.WriteFile(filepath.Join(dir, "2026-12-19T10-00-00-000Z_88888888-8888-4888-8888-888888888888.jsonl"),
		[]byte(fmt.Sprintf(`{"type":"message","id":%q,"cwd":%q}`+"\n%s\n", "88888888-8888-4888-8888-888888888888", cwd, piEntry("a", "", "user", "not a header"))), 0o600)
	// A session with nothing to title it by is not listed.
	piSessionFile(t, dir, cwd, "77777777-7777-4777-8777-777777777777", []string{piEntry("a", "", "", "")})
	r, code, errs := threadsOf(t, "pi", cwd)
	if code != 0 {
		t.Fatalf("code %d %s", code, errs)
	}
	if len(r.Sessions) != 1 || r.Sessions[0].ID != piID1 || r.Sessions[0].Title != "kept" {
		t.Fatalf("%+v", r.Sessions)
	}
}

// The per-file checks hold on their own, without the directory listing's type filter: a FIFO named
// like a session is never opened (an open would block the helper) and a link is never followed.
func TestPiThreadOfOpensOnlyThisUsersRegularFiles(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := t.TempDir()
	target := piSessionFile(t, t.TempDir(), cwd, piID1, []string{piEntry("a", "", "user", "linked")})
	link := filepath.Join(dir, "2026-12-19T10-00-00-000Z_"+piID1+".jsonl")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	fifo := filepath.Join(dir, "2026-12-19T10-00-00-000Z_"+piID2+".jsonl")
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		t.Skip("no FIFO here:", err)
	}
	done := make(chan []bool, 1)
	go func() {
		_, a := piThreadOf(piFile{path: link, id: piID1}, []string{cwd})
		_, b := piThreadOf(piFile{path: fifo, id: piID2}, []string{cwd})
		done <- []bool{a, b}
	}()
	select {
	case got := <-done:
		if got[0] || got[1] {
			t.Fatalf("read a link or a FIFO: %v", got)
		}
	case <-time.After(3 * time.Second):
		// Unblock the stuck open so the test process can end.
		if w, err := os.OpenFile(fifo, os.O_WRONLY|syscall.O_NONBLOCK, 0); err == nil {
			_ = w.Close()
		}
		t.Fatal("opened a FIFO named like a session")
	}
	if _, ok := piThreadOf(piFile{path: target, id: piID1}, []string{cwd}); !ok {
		t.Fatal("the real session file was not read")
	}
}

func TestAgentThreadsPiRefusesALinkedSessionDirectoryAndToleratesNone(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := piHome(t, cwd)
	_ = os.RemoveAll(dir)
	r, code, _ := threadsOf(t, "pi", cwd)
	if code != 0 || len(r.Sessions) != 0 {
		t.Fatalf("no session directory is no sessions: %d %+v", code, r)
	}
	real := t.TempDir()
	piSessionFile(t, real, cwd, piID1, []string{piEntry("a", "", "user", "behind a link")})
	if err := os.Symlink(real, dir); err != nil {
		t.Fatal(err)
	}
	var out, errb strings.Builder
	if code := runAgentThreads([]string{"pi", cwd}, &out, &errb); code != 1 || out.Len() != 0 || !strings.Contains(errb.String(), "not a directory") {
		t.Fatalf("a linked session directory: code %d out %q err %q", code, out.String(), errb.String())
	}
}

func TestAgentThreadsPiReadsALargeSessionAndHonoursTheSessionDirVariable(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	piHome(t, cwd)
	own := t.TempDir()
	t.Setenv("PI_CODING_AGENT_SESSION_DIR", own)
	big := strings.Repeat("x", 4*threadEdge)
	piSessionFile(t, own, cwd, piID1, []string{
		piEntry("a", "", "user", "the start"),
		piEntry("b", "a", "assistant", big),
		`{"type":"session_info","id":"n","parentId":"b","name":"At the end"}`,
	})
	r, code, errs := threadsOf(t, "pi", cwd)
	if code != 0 || len(r.Sessions) != 1 || r.Sessions[0].Title != "At the end" {
		t.Fatalf("code %d %s %+v", code, errs, r.Sessions)
	}
}

// Pi takes the last session name anywhere in a file, so the list must too.
func TestAgentThreadsPiTitlesASessionByItsLastNameWhereverItIs(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := piHome(t, cwd)
	pad := piEntry("p", "a", "assistant", strings.Repeat("x", 2*threadEdge))
	tooLong := piEntry("l", "a", "assistant", strings.Repeat("x", 2*piLineMax))
	named := func(name string) string {
		return `{"type":"session_info","id":"n","parentId":"a","name":"` + name + `"}`
	}
	for name, c := range map[string]struct {
		entries []string
		title   string
	}{
		"a name set between the two ends":          {[]string{piEntry("a", "", "user", "first words"), pad, named("middle"), pad}, "middle"},
		"a later name replaces an earlier one":     {[]string{piEntry("a", "", "user", "first words"), named("old"), pad, named("new"), pad}, "new"},
		"a cleared name falls back to the message": {[]string{piEntry("a", "", "user", "first words"), named("old"), pad, named(""), pad}, "first words"},
		"a name after a line too long to read":     {[]string{piEntry("a", "", "user", "first words"), tooLong, named("after")}, "after"},
		"a first message past the head":            {[]string{pad, piEntry("a", "p", "user", "late words")}, "late words"},
	} {
		t.Run(name, func(t *testing.T) {
			path := piSessionFile(t, dir, cwd, piID1, c.entries)
			defer os.Remove(path)
			r, code, errs := threadsOf(t, "pi", cwd)
			if code != 0 || len(r.Sessions) != 1 || r.Sessions[0].Title != c.title {
				t.Fatalf("code %d %s %+v", code, errs, r.Sessions)
			}
		})
	}
}

func TestAgentThreadsArgumentsAndActionsPerHarness(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	claudeHome(t, cwd)
	r, code, _ := threadsOf(t, "claude", cwd)
	// This helper cannot archive a Claude session (the SDK keeps that mark): it says so by naming none.
	if code != 0 || r.Actions == nil || len(r.Actions) != 0 {
		t.Fatalf("claude: %d %+v", code, r)
	}
	for _, args := range [][]string{{"claude", cwd, "archived"}, {"pi", cwd, "archived"}, {"codex", cwd, "other"}, {"codex", cwd, "archived", "x"}} {
		var out, errb strings.Builder
		if code := runAgentThreads(args, &out, &errb); code != 2 || !strings.Contains(errb.String(), "usage: agent-threads ") {
			t.Fatalf("%v: code %d err %q", args, code, errb.String())
		}
	}
}

// ---- agent-threads codex archived, agent-thread-action ----

// fakeCodexSteps answers the handshake, then each request in turn with the next answer, and
// records every line it was sent in STAMP.
func fakeCodexSteps(t *testing.T, answers ...string) string {
	t.Helper()
	bin := t.TempDir()
	stamp := filepath.Join(bin, "sent.jsonl")
	script := "#!/bin/sh\nread l; echo \"$l\" >> '" + stamp + "'; echo '{\"id\":1,\"result\":{}}'\nread l; echo \"$l\" >> '" + stamp + "'\n"
	for i, a := range answers {
		script += fmt.Sprintf("read l; echo \"$l\" >> '%s'; echo '{\"id\":%d,%s}'\n", stamp, i+2, a)
	}
	script += "sleep 5\n"
	if err := os.WriteFile(filepath.Join(bin, "codex"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	return stamp
}

type sentLine struct {
	Method string         `json:"method"`
	Params map[string]any `json:"params"`
}

func sentOf(t *testing.T, stamp string) []sentLine {
	t.Helper()
	raw, _ := os.ReadFile(stamp)
	var out []sentLine
	for _, l := range strings.Split(strings.TrimSpace(string(raw)), "\n") {
		var s sentLine
		if json.Unmarshal([]byte(l), &s) == nil {
			out = append(out, s)
		}
	}
	return out
}

func TestAgentThreadsCodexListsArchivedAndNamesItsActions(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	stamp := fakeCodexSteps(t, `"result":{"data":[{"id":"019a0000-aaaa","preview":"gone","updatedAt":1700000000}]}`)
	r, code, errs := threadsOf(t, "codex", cwd, "archived")
	if code != 0 || len(r.Sessions) != 1 || strings.Join(r.Actions, ",") != "archive,unarchive,delete" {
		t.Fatalf("code %d %s %+v", code, errs, r)
	}
	sent := sentOf(t, stamp)
	if len(sent) != 3 || sent[2].Method != "thread/list" || sent[2].Params["archived"] != true || sent[2].Params["cwd"] != cwd {
		t.Fatalf("%+v", sent)
	}
}

func runThreadAction(args ...string) (int, string, string) {
	var out, errb strings.Builder
	code := runAgentThreadAction(args, &out, &errb)
	return code, out.String(), errb.String()
}

func TestAgentThreadActionLooksTheThreadUpInTheDirectoryFirst(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	const id = "019a0000-aaaa"
	cases := []struct {
		action, state string
		wantArchived  bool
	}{
		{"archive", "archived", false}, // archive looks among the listed whatever the state given
		{"unarchive", "listed", true},  // unarchive among the archived
		{"delete", "archived", true},   // delete in the state the list showed
		{"delete", "listed", false},
	}
	for _, c := range cases {
		stamp := fakeCodexSteps(t, `"result":{"data":[{"id":"`+id+`"}]}`, `"result":{}`)
		code, out, errs := runThreadAction("codex", cwd, id, c.action, c.state)
		if code != 0 || strings.TrimSpace(out) != `{"ok":true}` {
			t.Fatalf("%v: code %d out %q err %q", c, code, out, errs)
		}
		sent := sentOf(t, stamp)
		if len(sent) != 4 || sent[2].Method != "thread/list" || sent[3].Method != "thread/"+c.action {
			t.Fatalf("%v: %+v", c, sent)
		}
		p := sent[2].Params
		ids, _ := p["includedThreadIds"].([]any)
		if p["cwd"] != cwd || p["archived"] != c.wantArchived || len(ids) != 1 || ids[0] != id || sent[3].Params["threadId"] != id {
			t.Fatalf("%v: %+v", c, sent)
		}
		for _, s := range sent {
			if s.Method == "thread/start" || s.Method == "thread/resume" {
				t.Fatalf("%v started a thread: %+v", c, sent)
			}
		}
	}
}

func TestAgentThreadActionRefusesAThreadNotListedForTheDirectory(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	stamp := fakeCodexSteps(t, `"result":{"data":[]}`, `"result":{}`)
	code, out, errs := runThreadAction("codex", cwd, "019a0000-aaaa", "delete", "listed")
	if code != 1 || out != "" || !strings.Contains(errs, "no Codex session 019a0000-aaaa in this directory") {
		t.Fatalf("code %d out %q err %q", code, out, errs)
	}
	for _, s := range sentOf(t, stamp) {
		if s.Method == "thread/delete" {
			t.Fatal("deleted a thread the directory does not list")
		}
	}
	// Codex's own refusal of the change is said as codex said it.
	fakeCodexSteps(t, `"result":{"data":[{"id":"019a0000-aaaa"}]}`, `"error":{"code":-32600,"message":"no rollout found"}`)
	if code, _, errs := runThreadAction("codex", cwd, "019a0000-aaaa", "archive", "listed"); code != 1 || !strings.Contains(errs, "agent-thread-action: no rollout found") {
		t.Fatalf("code %d err %q", code, errs)
	}
}

func TestAgentThreadActionRefusesBadArguments(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	for _, args := range [][]string{
		{"claude", cwd, "019a0000-aaaa", "archive", "listed"},
		{"pi", cwd, "019a0000-aaaa", "delete", "listed"},
		{"codex", cwd, "bad id", "archive", "listed"},
		{"codex", cwd, "019a0000-aaaa", "fork", "listed"},
		{"codex", cwd, "019a0000-aaaa", "archive", "maybe"},
		{"codex", cwd, "019a0000-aaaa", "archive"},
		{"codex", "relative", "019a0000-aaaa", "archive", "listed"},
	} {
		if code, out, _ := runThreadAction(args...); code != 2 || out != "" {
			t.Fatalf("%v: code %d out %q", args, code, out)
		}
	}
	// Dispatched by name, before anything else starts.
	var out, errb strings.Builder
	if code, ok := agentInvocation([]string{"helper", "agent-thread-action"}, strings.NewReader(""), &out, &errb); !ok || code != 2 {
		t.Fatalf("dispatch: %v %d", ok, code)
	}
}
