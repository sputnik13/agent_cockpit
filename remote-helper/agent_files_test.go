package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type filesAnswer struct {
	OK        bool      `json:"ok"`
	Files     []fileHit `json:"files"`
	Truncated bool      `json:"truncated"`
}

func runFiles(t *testing.T, dir, query string) (filesAnswer, int, string) {
	t.Helper()
	var out, errb bytes.Buffer
	code := runAgentFiles([]string{dir, query}, &out, &errb)
	var a filesAnswer
	if code == 0 {
		if err := json.Unmarshal(out.Bytes(), &a); err != nil {
			t.Fatalf("answer %q: %v", out.String(), err)
		}
	}
	return a, code, errb.String()
}

func paths(a filesAnswer) []string {
	out := []string{}
	for _, f := range a.Files {
		p := f.Path
		if f.Dir {
			p += "/"
		}
		out = append(out, p)
	}
	return out
}

func write(t *testing.T, path string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
}

// A project with a link to a file and a link to a directory, both outside it.
func filesFixture(t *testing.T) (root, outside string) {
	base := t.TempDir()
	root = filepath.Join(base, "proj")
	outside = filepath.Join(base, "outside")
	write(t, filepath.Join(root, "src", "app.ts"))
	write(t, filepath.Join(root, "src", "deep", "apple.md"))
	write(t, filepath.Join(root, "README.md"))
	write(t, filepath.Join(root, ".git", "hooks", "applypatch-msg.sample"))
	write(t, filepath.Join(root, "node_modules", "app-lib", "index.js"))
	write(t, filepath.Join(outside, "secret.txt"))
	write(t, filepath.Join(outside, "secretdir", "inner-app.txt"))
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(root, "applink")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "secretdir"), filepath.Join(root, "appdir")); err != nil {
		t.Fatal(err)
	}
	return root, outside
}

func TestAgentFilesMatchesInsideTheDirectoryOnly(t *testing.T) {
	root, _ := filesFixture(t)
	a, code, stderr := runFiles(t, root, "app")
	if code != 0 || !a.OK {
		t.Fatalf("code %d: %s", code, stderr)
	}
	got := strings.Join(paths(a), " ")
	// The name starting with the query first, then the name holding it.
	if got != "src/app.ts src/deep/apple.md" {
		t.Fatalf("files %q", got)
	}
}

func TestAgentFilesNeverListsOrFollowsALink(t *testing.T) {
	root, _ := filesFixture(t)
	for _, q := range []string{"applink", "appdir", "inner", "secret", ""} {
		a, code, _ := runFiles(t, root, q)
		if code != 0 {
			t.Fatalf("%q: code %d", q, code)
		}
		for _, p := range paths(a) {
			if strings.HasPrefix(p, "applink") || strings.HasPrefix(p, "appdir") || strings.Contains(p, "secret") || strings.Contains(p, "inner") {
				t.Fatalf("%q listed %q, which leads out of the directory", q, p)
			}
		}
	}
}

func TestAgentFilesSkipsVersionControlAndNodeModules(t *testing.T) {
	root, _ := filesFixture(t)
	a, _, _ := runFiles(t, root, "")
	for _, p := range paths(a) {
		if strings.HasPrefix(p, ".git") || strings.HasPrefix(p, "node_modules") {
			t.Fatalf("listed %q", p)
		}
	}
	// An empty search lists the shallowest entries first.
	if len(a.Files) == 0 || strings.Contains(a.Files[0].Path, "/") {
		t.Fatalf("files %v", paths(a))
	}
}

func TestAgentFilesResolvesALinkedDirectory(t *testing.T) {
	root, _ := filesFixture(t)
	link := filepath.Join(t.TempDir(), "via-link")
	if err := os.Symlink(root, link); err != nil {
		t.Fatal(err)
	}
	a, code, _ := runFiles(t, link, "readme")
	if code != 0 || strings.Join(paths(a), " ") != "README.md" {
		t.Fatalf("code %d files %v", code, paths(a))
	}
}

func TestAgentFilesSkipsNamesThatCouldReadAsAnother(t *testing.T) {
	root := t.TempDir()
	write(t, filepath.Join(root, "ok-file.txt"))
	write(t, filepath.Join(root, "evil‮txt.exe"))
	write(t, filepath.Join(root, "new\nline.txt"))
	write(t, filepath.Join(root, `quo"te.txt`))
	a, _, _ := runFiles(t, root, "")
	if got := strings.Join(paths(a), " "); got != "ok-file.txt" {
		t.Fatalf("files %q", got)
	}
}

func TestAgentFilesSkipsDotNamesExceptTheAllowedOnes(t *testing.T) {
	root := t.TempDir()
	write(t, filepath.Join(root, ".env"))
	write(t, filepath.Join(root, ".aws", "credentials"))
	write(t, filepath.Join(root, ".ssh", "id_rsa"))
	write(t, filepath.Join(root, "src", ".npmrc"))
	write(t, filepath.Join(root, ".github", "workflows", "ci.yml"))
	write(t, filepath.Join(root, ".gitignore"))
	write(t, filepath.Join(root, "src", "main.go"))
	for _, q := range []string{"", "env", "cred", "id_rsa", "npmrc", "aws", "ssh"} {
		a, _, _ := runFiles(t, root, q)
		for _, p := range paths(a) {
			if strings.Contains(p, ".env") || strings.Contains(p, ".aws") || strings.Contains(p, ".ssh") || strings.Contains(p, ".npmrc") {
				t.Fatalf("%q listed %q", q, p)
			}
		}
	}
	a, _, _ := runFiles(t, root, "ci.yml")
	if got := strings.Join(paths(a), " "); got != ".github/workflows/ci.yml" {
		t.Fatalf("files %q", got)
	}
	if a, _, _ := runFiles(t, root, "gitignore"); strings.Join(paths(a), " ") != ".gitignore" {
		t.Fatalf("files %v", paths(a))
	}
}

func TestAgentFilesSkipsColonsAndBlankLetters(t *testing.T) {
	root := t.TempDir()
	write(t, filepath.Join(root, "ok-name.txt"))
	write(t, filepath.Join(root, "server:resource"))
	write(t, filepath.Join(root, "a\u2800b.txt"))
	write(t, filepath.Join(root, "a\u3164b.txt"))
	write(t, filepath.Join(root, "a\u180eb.txt"))
	a, _, _ := runFiles(t, root, "")
	if got := strings.Join(paths(a), " "); got != "ok-name.txt" {
		t.Fatalf("files %q", got)
	}
	// A query may hold a colon (it is only a name that may not).
	if _, code, _ := runFiles(t, root, "a:b"); code != 0 {
		t.Fatalf("code %d", code)
	}
}

func TestAgentFilesStopsAtTheTimeBudget(t *testing.T) {
	root := t.TempDir()
	for i := 0; i < 600; i++ {
		write(t, filepath.Join(root, "d", "f"+strings.Repeat("x", i%40)+string(rune('a'+i%26))+"-"+string(rune('a'+i/26))))
	}
	hits, truncated := searchFiles(root, "", time.Now().Add(-time.Second))
	if !truncated {
		t.Fatal("a walk past its deadline is not reported cut short")
	}
	if len(hits) > 256 {
		t.Fatalf("%d hits after the deadline", len(hits))
	}
	if _, truncated := searchFiles(root, "", time.Now().Add(time.Minute)); truncated {
		t.Fatal("a walk within its budget is reported cut short")
	}
}

func TestAgentFilesIsBounded(t *testing.T) {
	root := t.TempDir()
	for i := 0; i < 80; i++ {
		write(t, filepath.Join(root, "d", "file-"+string(rune('a'+i%26))+strings.Repeat("x", i)+".txt"))
	}
	a, _, _ := runFiles(t, root, "file")
	if len(a.Files) != filesMaxResults {
		t.Fatalf("%d files, want %d", len(a.Files), filesMaxResults)
	}
	saved := filesMaxVisited
	filesMaxVisited = 10
	t.Cleanup(func() { filesMaxVisited = saved })
	a, _, _ = runFiles(t, root, "file")
	if !a.Truncated || len(a.Files) > 10 {
		t.Fatalf("truncated %v, %d files", a.Truncated, len(a.Files))
	}
}

func TestAgentFilesRefusesWhatIsNotASearch(t *testing.T) {
	root := t.TempDir()
	for _, c := range []struct{ dir, query string }{
		{"relative/dir", "x"},
		{root, "two words"},
		{root, "bad\x00"},
		{root, strings.Repeat("a", filesMaxQuery+1)},
	} {
		if _, code, _ := runFiles(t, c.dir, c.query); code != 2 {
			t.Fatalf("%q %q: code %d, want 2", c.dir, c.query, code)
		}
	}
	if _, code, _ := runFiles(t, filepath.Join(root, "missing"), "x"); code != 1 {
		t.Fatalf("missing directory: code %d", code)
	}
	var out, errb bytes.Buffer
	if code := runAgentFiles([]string{root}, &out, &errb); code != 2 || !strings.Contains(errb.String(), "usage: agent-files") {
		t.Fatalf("code %d %q", code, errb.String())
	}
}

func TestAgentFilesIsDispatched(t *testing.T) {
	root := t.TempDir()
	write(t, filepath.Join(root, "a.txt"))
	var out, errb bytes.Buffer
	code, ok := agentInvocation([]string{"helper", "agent-files", root, "a"}, strings.NewReader(""), &out, &errb)
	if !ok || code != 0 || !strings.Contains(out.String(), `"path":"a.txt"`) {
		t.Fatalf("ok %v code %d out %q err %q", ok, code, out.String(), errb.String())
	}
}
