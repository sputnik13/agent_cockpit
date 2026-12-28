package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const renameID = "0f8fad5b-d9cb-469f-a165-70867728950e"

func runRename(t *testing.T, args ...string) (map[string]any, int, string) {
	t.Helper()
	var out, errb strings.Builder
	code := runAgentRename(args, &out, &errb)
	var r map[string]any
	if code == 0 {
		if err := json.Unmarshal([]byte(out.String()), &r); err != nil {
			t.Fatalf("output %q: %v", out.String(), err)
		}
	} else if out.Len() != 0 {
		t.Fatalf("a refusal printed %q", out.String())
	}
	return r, code, errb.String()
}

func readFile(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestAgentRenameAppendsTheSDKLineAndListsTheNewTitle(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	p := writeTranscript(t, dir, renameID, time.Hour, user("first prompt"))
	before := readFile(t, p)

	r, code, msg := runRename(t, "claude", cwd, renameID, "fix <login> & \"auth\"")
	if code != 0 || r["ok"] != true || r["found"] != true {
		t.Fatalf("code %d reply %v stderr %q", code, r, msg)
	}
	after := readFile(t, p)
	if !strings.HasPrefix(after, before) {
		t.Fatal("the transcript was not appended to")
	}
	want := `{"type":"custom-title","customTitle":"fix <login> & \"auth\"","sessionId":"` + renameID + `"}` + "\n"
	if got := after[len(before):]; got != want {
		t.Fatalf("appended %q, want %q", got, want)
	}
	list, _, _ := threadsOf(t, "claude", cwd)
	if len(list.Sessions) != 1 || list.Sessions[0].Title != `fix <login> & "auth"` {
		t.Fatalf("listed %+v", list.Sessions)
	}
}

func TestAgentRenameStripsControlAndFormatCharacters(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	p := writeTranscript(t, dir, renameID, time.Hour, user("x"))
	if _, code, msg := runRename(t, "claude", cwd, renameID, "  one\nline\ttwo\x1b[31m‮evil​\u0085end  "); code != 0 {
		t.Fatalf("code %d: %s", code, msg)
	}
	lines := strings.Split(strings.TrimRight(readFile(t, p), "\n"), "\n")
	var last struct {
		CustomTitle string `json:"customTitle"`
	}
	if err := json.Unmarshal([]byte(lines[len(lines)-1]), &last); err != nil {
		t.Fatal(err)
	}
	if last.CustomTitle != "one line two [31m evil end" {
		t.Fatalf("stored %q", last.CustomTitle)
	}
}

// The app cleans a title with the same rule before it sends one (src/shared/agent/sessionTitle.ts):
// both replay one fixture, and a title the app cleaned is stored unchanged here.
func TestAgentRenameTitleMatchesTheAppsRule(t *testing.T) {
	var fx struct {
		Limit int `json:"limit"`
		Cases []struct {
			Name    string   `json:"name"`
			Input   *string  `json:"input"`
			RawPart [][2]any `json:"parts"`
			Title   *string  `json:"title"`
			Same    bool     `json:"same"`
			Refused string   `json:"refused"`
		} `json:"cases"`
	}
	readFixture(t, "../../agent/fixtures/session-title.json", &fx)
	if fx.Limit != maxRenameUnits {
		t.Fatalf("fixture limit %d, helper %d", fx.Limit, maxRenameUnits)
	}
	if len(fx.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range fx.Cases {
		var input string
		if c.Input != nil {
			input = *c.Input
		} else {
			for _, p := range c.RawPart {
				input += strings.Repeat(p[0].(string), int(p[1].(float64)))
			}
		}
		got, err := renameTitle(input)
		switch c.Refused {
		case "empty":
			if !errors.Is(err, errTitleEmpty) {
				t.Errorf("%s: got %q, %v; want refused empty", c.Name, got, err)
			}
			continue
		case "too-long":
			if !errors.Is(err, errTitleTooLong) {
				t.Errorf("%s: got %q, %v; want refused too long", c.Name, got, err)
			}
			continue
		}
		want := input
		if !c.Same {
			want = *c.Title
		}
		if err != nil || got != want {
			t.Errorf("%s: got %q, %v; want %q", c.Name, got, err, want)
			continue
		}
		if again, err := renameTitle(want); err != nil || again != want {
			t.Errorf("%s: a cleaned title is stored as %q, %v", c.Name, again, err)
		}
	}
}

func TestAgentRenameRefusesBadInput(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	p := writeTranscript(t, dir, renameID, time.Hour, user("x"))
	before := readFile(t, p)
	cases := map[string][]string{
		"not claude":      {"codex", cwd, renameID, "t"},
		"missing title":   {"claude", cwd, renameID},
		"not a uuid":      {"claude", cwd, "abcdefgh-1", "t"},
		"traversal id":    {"claude", cwd, "../../../etc/passwd", "t"},
		"traversal uuid":  {"claude", cwd, renameID + "/../x", "t"},
		"relative cwd":    {"claude", "srv/x", renameID, "t"},
		"missing cwd":     {"claude", filepath.Join(cwd, "nope"), renameID, "t"},
		"empty title":     {"claude", cwd, renameID, " \n\t​ "},
		"too long":        {"claude", cwd, renameID, strings.Repeat("é", maxRenameUnits+1)},
		"invalid utf8":    {"claude", cwd, renameID, "bad\xff"},
		"nul in cwd":      {"claude", cwd + "\x00", renameID, "t"},
		"extra arguments": {"claude", cwd, renameID, "t", "u"},
	}
	for name, args := range cases {
		if _, code, msg := runRename(t, args...); code != 2 || msg == "" {
			t.Errorf("%s: code %d stderr %q", name, code, msg)
		}
	}
	if readFile(t, p) != before {
		t.Fatal("a refused rename wrote")
	}
	// The longest accepted title is stored whole.
	if _, code, msg := runRename(t, "claude", cwd, renameID, strings.Repeat("é", maxRenameUnits)); code != 0 {
		t.Fatalf("code %d: %s", code, msg)
	}
}

func TestAgentRenameWithoutATranscriptCreatesNothing(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	r, code, msg := runRename(t, "claude", cwd, renameID, "early")
	if code != 0 || r["found"] != false {
		t.Fatalf("code %d reply %v stderr %q", code, r, msg)
	}
	// An empty transcript is no session yet (the SDK's rule), and is left empty.
	empty := filepath.Join(dir, renameID+".jsonl")
	if err := os.WriteFile(empty, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if r, code, _ := runRename(t, "claude", cwd, renameID, "early"); code != 0 || r["found"] != false {
		t.Fatalf("empty transcript: code %d reply %v", code, r)
	}
	if readFile(t, empty) != "" {
		t.Fatal("wrote to an empty transcript")
	}
	// Another session's transcript is not touched.
	other := writeTranscript(t, dir, "11111111-2222-4333-8444-555555555555", time.Hour, user("x"))
	before := readFile(t, other)
	if r, _, _ := runRename(t, "claude", cwd, renameID, "early"); r["found"] != false {
		t.Fatalf("reply %v", r)
	}
	if readFile(t, other) != before {
		t.Fatal("another session was renamed")
	}
	entries, _ := os.ReadDir(dir)
	if len(entries) != 2 {
		t.Fatalf("files created: %v", entries)
	}
}

func TestAgentRenameFollowsNoSymlink(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	target := filepath.Join(t.TempDir(), "elsewhere.jsonl")
	if err := os.WriteFile(target, []byte(user("x")+"\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(dir, renameID+".jsonl")); err != nil {
		t.Fatal(err)
	}
	before := readFile(t, target)
	if _, code, _ := runRename(t, "claude", cwd, renameID, "t"); code != 1 {
		t.Fatalf("code %d, want a refusal", code)
	}
	if readFile(t, target) != before {
		t.Fatal("wrote through a symlink")
	}
}

func TestAgentRenameIsDispatched(t *testing.T) {
	cwd := realPathOf(t.TempDir())
	dir := claudeHome(t, cwd)
	writeTranscript(t, dir, renameID, time.Hour, user("x"))
	var out, errb strings.Builder
	code, ok := agentInvocation([]string{"helper", "agent-rename", "claude", cwd, renameID, "t"}, strings.NewReader(""), &out, &errb)
	if !ok || code != 0 || !strings.Contains(out.String(), `"found":true`) {
		t.Fatalf("ok %v code %d out %q err %q", ok, code, out.String(), errb.String())
	}
}
