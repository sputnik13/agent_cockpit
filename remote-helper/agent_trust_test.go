package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"testing"
)

func cfgWith(projects map[string]string, layers ...string) codexConfig {
	var c codexConfig
	c.Config = &struct {
		Projects map[string]codexProject `json:"projects"`
	}{Projects: map[string]codexProject{}}
	for k, v := range projects {
		c.Config.Projects[k] = codexProject{TrustLevel: v}
	}
	for _, l := range layers {
		c.Layers = append(c.Layers, struct {
			Name struct {
				Type string `json:"type"`
			} `json:"name"`
		}{Name: struct {
			Type string `json:"type"`
		}{Type: l}})
	}
	return c
}

func repoDir(t *testing.T) (top, sub string) {
	t.Helper()
	top = realPathOf(t.TempDir())
	if err := os.Mkdir(filepath.Join(top, ".git"), 0o755); err != nil {
		t.Fatal(err)
	}
	sub = filepath.Join(top, "pkg")
	if err := os.Mkdir(sub, 0o755); err != nil {
		t.Fatal(err)
	}
	return top, sub
}

func TestPlanTrustIgnoresOversizedOrNonRegularGitPointers(t *testing.T) {
	top := realPathOf(t.TempDir())
	gitDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(top, ".git"), []byte("gitdir: "+gitDir+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	pointer := filepath.Join(gitDir, "commondir")
	if err := syscall.Mkfifo(pointer, 0o600); err != nil {
		t.Fatal(err)
	}
	if layout := repoLayoutOf(top); layout.common != gitDir || layout.main != "" {
		t.Fatalf("unexpected layout for non-regular pointer: %+v", layout)
	}
	if err := os.Remove(pointer); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(pointer, []byte(strings.Repeat("a", 32*1024)), 0o600); err != nil {
		t.Fatal(err)
	}
	if layout := repoLayoutOf(top); layout.common != gitDir || layout.main != "" {
		t.Fatalf("unexpected layout for oversized pointer: %+v", layout)
	}
}

func TestPlanTrustTrustsTheProjectWhenNothingRejectsIt(t *testing.T) {
	top, sub := repoDir(t)
	p := planTrust(sub, cfgWith(nil))
	if p.Override == nil || p.Override.Key != sub || p.Override.Level != "trusted" || p.Level != "trusted" {
		t.Fatalf("plan %+v", p)
	}
	if !strings.Contains(strings.Join(p.Keys, "|"), top) || p.Keys[0] != sub {
		t.Fatalf("keys %v", p.Keys)
	}
}

func TestPlanTrustKeepsARejectionAndSaysWhichKey(t *testing.T) {
	top, sub := repoDir(t)
	// The rejection covers the repository (an ancestor of the cwd): the project layer would
	// otherwise be trusted by codex itself, so the override pins it untrusted for this process.
	p := planTrust(sub, cfgWith(map[string]string{filepath.Dir(top): "untrusted"}, "project"))
	if p.Rejection == "" || p.Level != "untrusted" || p.Override == nil || p.Override.Key != top || len(p.Keys) != 1 || p.Keys[0] != top {
		t.Fatalf("plan %+v", p)
	}
	// Codex itself recognises a decision for this project: no override, nothing recorded.
	p = planTrust(sub, cfgWith(map[string]string{top: "untrusted"}, "project"))
	if p.Rejection == "" || p.Override != nil || len(p.Keys) != 0 {
		t.Fatalf("recognised plan %+v", p)
	}
	// Another project's rejection does not touch this one.
	other := realPathOf(t.TempDir())
	if p := planTrust(sub, cfgWith(map[string]string{other: "untrusted"})); p.Rejection != "" || p.Level != "trusted" {
		t.Fatalf("unrelated plan %+v", p)
	}
}

func TestFindRejectionNeverMissesAnotherSpellingOfANonASCIIName(t *testing.T) {
	base := realPathOf(t.TempDir())
	for _, pair := range [][2]string{
		{"caf\u00e9", "cafe\u0301"},
		{"x-\u03ac", "x-\u03b1\u0301"},
		{"Vi\u1ec7t", "Vie\u0323\u0302t"},
		{"proj-\u0439", "proj-\u0438\u0306"},
	} {
		for _, dirName := range [][2]string{pair, {pair[1], pair[0]}} {
			dir := filepath.Join(base, dirName[0])
			_ = os.Mkdir(dir, 0o755)
			key := filepath.Join(base, dirName[1])
			if got := findRejection(dir, repoLayoutOf(dir), map[string]codexProject{key: {TrustLevel: "untrusted"}}); got == "" {
				t.Fatalf("rejection of %q missed for %q", dirName[1], dirName[0])
			}
		}
	}
}

// Only darwin folds case (its default file systems do); elsewhere a key spelled with other case is another path.
func TestFindRejectionFoldsCaseOnlyOnDarwin(t *testing.T) {
	base := realPathOf(t.TempDir())
	// Neither path exists, so the on-disk spelling cannot settle the case: only the fold can.
	dir := filepath.Join(base, "MyProject")
	key := filepath.Join(base, "myproject")
	got := findRejection(dir, repoLayoutOf(dir), map[string]codexProject{key: {TrustLevel: "untrusted"}})
	if folds := runtime.GOOS == "darwin"; folds && got == "" {
		t.Fatalf("a rejection spelled in other case was missed on darwin")
	} else if !folds && got != "" {
		t.Fatalf("a different-case key rejected on %s: %q", runtime.GOOS, got)
	}
}

func TestNonASCIIComponentDoesNotRejectAnASCIISibling(t *testing.T) {
	base := realPathOf(t.TempDir())
	app := filepath.Join(base, "app")
	_ = os.Mkdir(app, 0o755)
	if got := findRejection(app, repoLayoutOf(app), map[string]codexProject{filepath.Join(base, "\u65e5\u672c"): {TrustLevel: "untrusted"}}); got != "" {
		t.Fatalf("an ASCII sibling was rejected by %q", got)
	}
}

func TestPlanJSONNeverHasNullKeys(t *testing.T) {
	top, sub := repoDir(t)
	raw, _ := json.Marshal(planTrust(sub, cfgWith(map[string]string{top: "untrusted"}, "project")))
	if !strings.Contains(string(raw), `"keys":[]`) || strings.Contains(string(raw), "null,") && strings.Contains(string(raw), `"keys":null`) {
		t.Fatalf("plan JSON %s", raw)
	}
}

func TestRepoLayoutOfALinkedWorktree(t *testing.T) {
	main := realPathOf(t.TempDir())
	common := filepath.Join(main, ".git")
	wtGit := filepath.Join(common, "worktrees", "w1")
	if err := os.MkdirAll(wtGit, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(wtGit, "commondir"), []byte("../..\n"), 0o644)
	wt := realPathOf(t.TempDir())
	_ = os.WriteFile(filepath.Join(wt, ".git"), []byte("gitdir: "+wtGit+"\n"), 0o644)
	r := repoLayoutOf(wt)
	if r.top != wt || r.main != main || r.common != common {
		t.Fatalf("layout %+v (want top %s main %s common %s)", r, wt, main, common)
	}
}

const fakeCodexSh = `#!/bin/sh
read l; echo '{"id":1,"result":{"userAgent":"fake"}}'
read l
read l; echo '{"id":2,"result":{"config":{"projects":{"PROJ":{"trust_level":"untrusted"}}},"layers":[{"name":{"type":"project"}}]}}'
sleep 5
`

func TestAgentTrustCommandReadsCodexConfigAndPrintsThePlan(t *testing.T) {
	top, sub := repoDir(t)
	bin := t.TempDir()
	_ = os.WriteFile(filepath.Join(bin, "codex"), []byte(strings.ReplaceAll(fakeCodexSh, "PROJ", top)), 0o755)
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	var out, errb strings.Builder
	if code := runAgentTrust([]string{"--root", sub}, &out, &errb); code != 0 {
		t.Fatalf("code %d err %q", code, errb.String())
	}
	if strings.Contains(out.String(), `"keys":null`) {
		t.Fatalf("keys must be an array: %s", out.String())
	}
	var p trustPlanReply
	if err := json.Unmarshal([]byte(out.String()), &p); err != nil {
		t.Fatal(err)
	}
	if p.Rejection != top || p.Level != "untrusted" {
		t.Fatalf("plan %+v", p)
	}
	// Refuses a relative path, a missing directory and extra arguments.
	for _, a := range [][]string{{"--root", "rel"}, {"--root", filepath.Join(top, "nope")}, {"--root", sub, "x"}, {}} {
		if code := runAgentTrust(a, &out, &errb); code == 0 {
			t.Fatalf("%v accepted", a)
		}
	}
}

func TestPathCoversTreatsTwoSpellingsOfANonASCIINameAsOne(t *testing.T) {
	for _, c := range []struct {
		key, target string
		want        bool
	}{
		{"/b/café", "/b/café/sub", true},
		{"/b/café", "/b/café", true},
		{"/b/Việt", "/b/Việt", true},
		{"/b/日本", "/b/app", false},
		{"/b/app", "/b/apx", false},
		{"/b/app", "/b/app/x", true},
		{"/b/app/x", "/b/app", false},
		{"/", "/anything", true},
	} {
		if got := pathCovers(c.key, c.target); got != c.want {
			t.Errorf("pathCovers(%q, %q) = %v, want %v", c.key, c.target, got, c.want)
		}
	}
}

func TestAgentTrustRefusesAConfigAnswerWithoutAConfig(t *testing.T) {
	_, sub := repoDir(t)
	bin := t.TempDir()
	script := "#!/bin/sh\nread l; echo '{\"id\":1,\"result\":{}}'\nread l\nread l; echo '{\"id\":2,\"result\":null}'\nsleep 5\n"
	_ = os.WriteFile(filepath.Join(bin, "codex"), []byte(script), 0o755)
	t.Setenv("PATH", bin+":"+os.Getenv("PATH"))
	var out, errb strings.Builder
	if code := runAgentTrust([]string{"--root", sub}, &out, &errb); code == 0 || out.Len() != 0 {
		t.Fatalf("a missing configuration read as a plan: code %d out %q", code, out.String())
	}
}
