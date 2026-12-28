package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"syscall"
	"testing"
	"time"
)

// folderTree builds a folder holding sub-folders, files, dot names and links.
func folderTree(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	for _, name := range []string{"api", "Apps", "web", ".config", ".git"} {
		if err := os.Mkdir(filepath.Join(dir, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.Mkdir(filepath.Join(dir, "api", "inner"), 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"notes.md", ".env", "api.txt"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("secret"), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	links := map[string]string{
		"api-link":  filepath.Join(dir, "api"),      // a link to a folder
		"file-link": filepath.Join(dir, "notes.md"), // a link to a file
		"dangling":  filepath.Join(dir, "nowhere"),  // a link to nothing
	}
	for name, target := range links {
		if err := os.Symlink(target, filepath.Join(dir, name)); err != nil {
			t.Fatal(err)
		}
	}
	return dir
}

func folderList(t *testing.T, path, prefix string) folderListResult {
	t.Helper()
	res, err := handleFolderList(json.RawMessage(`{"path":` + jstr(path) + `,"prefix":` + jstr(prefix) + `}`))
	if err != nil {
		t.Fatalf("folderList(%q, %q): %v", path, prefix, err)
	}
	return res.(folderListResult)
}

func folderNames(r folderListResult) []string {
	names := []string{}
	for _, f := range r.Folders {
		name := f.Name
		if f.Link {
			name += "@"
		}
		names = append(names, name)
	}
	return names
}

func TestFolderListHoldsFolderNamesOnly(t *testing.T) {
	dir := folderTree(t)
	r := folderList(t, dir, "")
	if r.Status != "ok" || r.Truncated != "" {
		t.Fatalf("status=%q truncated=%q", r.Status, r.Truncated)
	}
	// Folders and the link to a folder (marked); no file, no link to a file, no dangling
	// link, no dot name. Sorted with case ignored.
	want := []string{"api", "api-link@", "Apps", "web"}
	if got := folderNames(r); !reflect.DeepEqual(got, want) {
		t.Fatalf("folders = %v, want %v", got, want)
	}
	// The answer carries a name and a link mark per folder and nothing else: no size, no
	// date, no path, no file content.
	raw, err := json.Marshal(r)
	if err != nil {
		t.Fatal(err)
	}
	var wire struct {
		Folders []map[string]interface{} `json:"folders"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	for _, f := range wire.Folders {
		for key := range f {
			if key != "name" && key != "link" {
				t.Fatalf("a folder entry carries %q: %s", key, raw)
			}
		}
	}
	if strings.Contains(string(raw), "secret") || strings.Contains(string(raw), "notes.md") {
		t.Fatalf("a file reached the answer: %s", raw)
	}
}

func TestFolderListShowsDotFoldersOnlyOnceADotIsTyped(t *testing.T) {
	dir := folderTree(t)
	if got := folderNames(folderList(t, dir, "")); strings.Contains(strings.Join(got, " "), ".") {
		t.Fatalf("a dot name was listed with nothing typed: %v", got)
	}
	// `a` matches `.config`'s neighbours only: a dot name needs a typed dot.
	if got, want := folderNames(folderList(t, dir, "g")), []string{}; !reflect.DeepEqual(got, want) {
		t.Fatalf("prefix g: %v, want %v", got, want)
	}
	if got, want := folderNames(folderList(t, dir, ".")), []string{".config", ".git"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("prefix .: %v, want %v", got, want)
	}
	if got, want := folderNames(folderList(t, dir, ".g")), []string{".git"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("prefix .g: %v, want %v", got, want)
	}
}

func TestFolderListNarrowsByTheTypedNameIgnoringCase(t *testing.T) {
	dir := folderTree(t)
	if got, want := folderNames(folderList(t, dir, "AP")), []string{"api", "api-link@", "Apps"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("prefix AP: %v, want %v", got, want)
	}
	if got, want := folderNames(folderList(t, dir, "link")), []string{"api-link@"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("prefix link: %v, want %v", got, want)
	}
}

func TestFolderListNeverEntersALinkButListsOneThatIsNamed(t *testing.T) {
	dir := folderTree(t)
	// Listing the parent reports the link and nothing from inside it.
	if got := folderNames(folderList(t, dir, "")); strings.Contains(strings.Join(got, " "), "inner") {
		t.Fatalf("the link's target was entered: %v", got)
	}
	// Naming the link lists what is inside its target (the typed path is resolved as typed).
	if got, want := folderNames(folderList(t, filepath.Join(dir, "api-link"), "")), []string{"inner"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("through the link: %v, want %v", got, want)
	}
}

func TestFolderListIsCappedAndSaysSo(t *testing.T) {
	dir := t.TempDir()
	for i := 0; i < folderListMaxNames+1; i++ {
		if err := os.Mkdir(filepath.Join(dir, fmt.Sprintf("d%04d", i)), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	r := folderList(t, dir, "")
	if len(r.Folders) != 500 || r.Truncated != "entries" {
		t.Fatalf("over the cap: %d folders, truncated=%q", len(r.Folders), r.Truncated)
	}
	// Typing narrows a listing that was cut short to one that is whole.
	r = folderList(t, dir, "d04")
	if len(r.Folders) != 100 || r.Truncated != "" {
		t.Fatalf("narrowed: %d folders, truncated=%q", len(r.Folders), r.Truncated)
	}
	// Exactly the cap is a whole listing.
	if err := os.Remove(filepath.Join(dir, "d0000")); err != nil {
		t.Fatal(err)
	}
	r = folderList(t, dir, "")
	if len(r.Folders) != 500 || r.Truncated != "" {
		t.Fatalf("at the cap: %d folders, truncated=%q", len(r.Folders), r.Truncated)
	}
}

func TestFolderListStopsAtItsTimeLimitAndSaysSo(t *testing.T) {
	dir := folderTree(t)
	// A deadline that has passed: the folder was opened, and nothing more is read.
	walk := &folderWalk{status: "ok", folders: []folderEntry{}}
	if err := walk.run(dir, "", folderListMaxNames, time.Now().Add(-time.Second)); err != nil {
		t.Fatal(err)
	}
	if r := walk.snapshot(); r.Status != "ok" || r.Truncated != "time" || len(r.Folders) != 0 {
		t.Fatalf("status=%q truncated=%q folders=%v", r.Status, r.Truncated, folderNames(r))
	}
	// A walk told to stop (its answer already went out) adds nothing more.
	walk = &folderWalk{status: "ok", folders: []folderEntry{}, stop: true}
	if err := walk.run(dir, "", folderListMaxNames, time.Now().Add(time.Minute)); err != nil || len(walk.snapshot().Folders) != 0 {
		t.Fatalf("a stopped walk went on: %v, %v", err, folderNames(walk.snapshot()))
	}
	// Within its budget a listing is whole.
	if r, err := listFolders(dir, "", folderListMaxNames, time.Minute); err != nil || r.Truncated != "" || len(r.Folders) != 4 {
		t.Fatalf("within the budget: %v, %+v", err, r)
	}
	// The limits the app documents (docs/ARCHITECTURE.md "Choosing a folder").
	if folderListMaxNames != 500 || folderListBudget+folderStuckGrace >= 5*time.Second {
		t.Fatalf("bounds changed: %d names, %v + %v", folderListMaxNames, folderListBudget, folderStuckGrace)
	}
}

func TestFolderListSaysWhyAFolderCannotBeListed(t *testing.T) {
	dir := folderTree(t)
	for name, path := range map[string]string{
		"no such folder":  filepath.Join(dir, "nope"),
		"a file":          filepath.Join(dir, "notes.md"),
		"below a file":    filepath.Join(dir, "notes.md", "x"),
		"a dangling link": filepath.Join(dir, "dangling"),
	} {
		if r := folderList(t, path, ""); r.Status != "missing" || len(r.Folders) != 0 {
			t.Fatalf("%s: status=%q folders=%v", name, r.Status, folderNames(r))
		}
	}
	if os.Geteuid() == 0 {
		t.Skip("root reads every folder")
	}
	locked := filepath.Join(dir, "web")
	if err := os.Chmod(locked, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o755) })
	if r := folderList(t, locked, ""); r.Status != "unreadable" || len(r.Folders) != 0 {
		t.Fatalf("no permission: status=%q folders=%v", r.Status, folderNames(r))
	}
}

func TestFolderListDoesNotWaitOnANamedPipe(t *testing.T) {
	dir := t.TempDir()
	pipe := filepath.Join(dir, "pipe")
	if err := syscall.Mkfifo(pipe, 0o644); err != nil {
		t.Skipf("mkfifo: %v", err)
	}
	done := make(chan folderListResult, 1)
	go func() { done <- folderList(t, pipe, "") }()
	select {
	case r := <-done:
		if r.Status != "missing" {
			t.Fatalf("status=%q", r.Status)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("listing a named pipe waited for its other end")
	}
	if status, err := folderStatusWithin(pipe, time.Second); err != nil || status != "missing" {
		t.Fatalf("check of a named pipe: %q, %v", status, err)
	}
}

func TestFolderMethodsRefuseAPathThatIsNotAnAbsoluteFolderPath(t *testing.T) {
	bad := map[string]string{
		"empty":              "",
		"relative":           "work/api",
		"home shorthand":     "~/work",
		"a line break":       "/work/a\nb",
		"a NUL":              "/work/a\x00b",
		"an escape":          "/work/\x1b[2J",
		"a delete char":      "/work/a\x7f",
		"longer than a path": "/" + strings.Repeat("a", folderPathMaxBytes),
	}
	for name, path := range bad {
		params := json.RawMessage(`{"path":` + jstr(path) + `}`)
		if _, err := handleFolderList(params); err == nil {
			t.Fatalf("folderList accepted %s", name)
		}
		if _, err := handleFolderCheck(params); err == nil {
			t.Fatalf("folderCheck accepted %s", name)
		}
	}
	dir := folderTree(t)
	for name, prefix := range map[string]string{"a path": "api/inner", "a control character": "a\tb", "too long": strings.Repeat("a", folderNameMaxBytes+1)} {
		if _, err := handleFolderList(json.RawMessage(`{"path":` + jstr(dir) + `,"prefix":` + jstr(prefix) + `}`)); err == nil {
			t.Fatalf("folderList accepted a prefix that is %s", name)
		}
	}
	if _, err := handleFolderList(json.RawMessage(`{"path":7}`)); err == nil {
		t.Fatal("folderList accepted a path that is not text")
	}
}

// folderCheck is one check whose git read had time to answer: a git read past its limit
// answers "unknown" (a loaded machine reaches it), and the tests are about what git says.
func folderCheck(t *testing.T, path string) folderCheckResult {
	t.Helper()
	var result folderCheckResult
	for try := 0; try < 5; try++ {
		res, err := handleFolderCheck(json.RawMessage(`{"path":` + jstr(path) + `}`))
		if err != nil {
			t.Fatalf("folderCheck(%q): %v", path, err)
		}
		result = res.(folderCheckResult)
		if result.Git != "unknown" {
			break
		}
	}
	return result
}

func TestFolderCheckSaysWhetherAFolderCanBeUsedAndItsBranch(t *testing.T) {
	plain := folderTree(t)
	if r := folderCheck(t, plain); r.Status != "ok" || r.Git != "none" || r.Branch != "" {
		t.Fatalf("a folder in no repository: %+v", r)
	}
	if r := folderCheck(t, filepath.Join(plain, "nope")); r.Status != "missing" || r.Git != "none" {
		t.Fatalf("no such folder: %+v", r)
	}
	if r := folderCheck(t, filepath.Join(plain, "notes.md")); r.Status != "missing" {
		t.Fatalf("a file: %+v", r)
	}
	// A link to a folder is a folder (the path is resolved as typed).
	if r := folderCheck(t, filepath.Join(plain, "api-link")); r.Status != "ok" {
		t.Fatalf("a link to a folder: %+v", r)
	}
	// The answer is a status, a git state and a branch: nothing of what the folder holds.
	raw, _ := json.Marshal(folderCheck(t, plain))
	var wire map[string]interface{}
	if err := json.Unmarshal(raw, &wire); err != nil {
		t.Fatal(err)
	}
	for key := range wire {
		if key != "status" && key != "git" && key != "branch" {
			t.Fatalf("the check carries %q: %s", key, raw)
		}
	}

	repo := initRepo(t)
	sub := filepath.Join(repo, "src")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	if r := folderCheck(t, sub); r.Status != "ok" || r.Git != "repo" || r.Branch != "main" {
		t.Fatalf("a folder in a repository: %+v", r)
	}
	// A detached head is a repository with no branch.
	cmd := exec.Command("git", "checkout", "--detach")
	cmd.Dir = repo
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git checkout --detach: %v\n%s", err, out)
	}
	if r := folderCheck(t, repo); r.Git != "repo" || r.Branch != "" {
		t.Fatalf("a detached head: %+v", r)
	}

	if os.Geteuid() == 0 {
		return
	}
	locked := filepath.Join(plain, "web")
	if err := os.Chmod(locked, 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(locked, 0o755) })
	if r := folderCheck(t, locked); r.Status != "unreadable" || r.Git != "none" {
		t.Fatalf("no permission: %+v", r)
	}
}

// The two methods are served by name, and a name this helper does not know is still
// answered the way the app recognizes an older helper by.
func TestFolderMethodsAreDispatchedAndAnUnknownMethodKeepsItsAnswer(t *testing.T) {
	dir := folderTree(t)
	s := &server{}
	res, err := s.handle(Request{ID: 1, Method: "folderList", Params: json.RawMessage(`{"path":` + jstr(dir) + `}`)})
	if err != nil || len(res.(folderListResult).Folders) != 4 {
		t.Fatalf("folderList through the server: %v, %v", res, err)
	}
	res, err = s.handle(Request{ID: 2, Method: "folderCheck", Params: json.RawMessage(`{"path":` + jstr(dir) + `}`)})
	if err != nil || res.(folderCheckResult).Status != "ok" {
		t.Fatalf("folderCheck through the server: %v, %v", res, err)
	}
	if _, err := s.handle(Request{ID: 3, Method: "folderTree"}); err == nil || err.Error() != `unknown method "folderTree"` {
		t.Fatalf("an unknown method answered %v", err)
	}
}
