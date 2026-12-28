package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

func TestWritePrivateJSONReplacesOwnerOnlyAndLeavesNoTemporary(t *testing.T) {
	path := filepath.Join(t.TempDir(), "rec.json")
	if err := os.WriteFile(path, []byte(`{"old":true}`), 0o644); err != nil {
		t.Fatal(err)
	}
	// a stale temporary from a crashed write is replaced, not trusted
	if err := os.WriteFile(path+".tmp", []byte("junk"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := writePrivateJSON(path, map[string]int{"n": 2}); err != nil {
		t.Fatal(err)
	}
	raw, _ := os.ReadFile(path)
	var got map[string]int
	if json.Unmarshal(raw, &got) != nil || got["n"] != 2 {
		t.Fatalf("content %q", raw)
	}
	st, _ := os.Stat(path)
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", st.Mode().Perm())
	}
	if _, err := os.Stat(path + ".tmp"); !os.IsNotExist(err) {
		t.Fatalf("temporary left: %v", err)
	}
}

func TestWritePrivateJSONFailureKeepsTheOldFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "rec.json")
	if err := os.WriteFile(path, []byte(`{"old":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := writePrivateJSON(path, func() {}); err == nil { // not encodable
		t.Fatal("expected an error")
	}
	raw, _ := os.ReadFile(path)
	if string(raw) != `{"old":true}` {
		t.Fatalf("old file damaged: %q", raw)
	}
	if _, err := os.Stat(path + ".tmp"); !os.IsNotExist(err) {
		t.Fatalf("temporary left: %v", err)
	}
}

func TestReadBrokerMetaRefusesAnotherProfileOrId(t *testing.T) {
	base := t.TempDir()
	old := brokerBase
	brokerBase = func() (string, error) { return base, nil }
	defer func() { brokerBase = old }()
	root, err := brokerRoot(testProfile, true)
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "b1")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := writePrivateJSON(filepath.Join(dir, brokerMetaName), brokerMeta{ID: "b1", ProfileHash: testProfile}); err != nil {
		t.Fatal(err)
	}
	if _, m, err := readBrokerMeta(testProfile, "b1"); err != nil || m.ID != "b1" {
		t.Fatalf("own broker: %v %+v", err, m)
	}
	if _, _, err := readBrokerMeta(testProfile, "b2"); err == nil {
		t.Fatal("a missing broker must error")
	}
	if err := writePrivateJSON(filepath.Join(dir, brokerMetaName), brokerMeta{ID: "other", ProfileHash: testProfile}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := readBrokerMeta(testProfile, "b1"); err == nil {
		t.Fatal("a mismatched id must be refused")
	}
	if err := writePrivateJSON(filepath.Join(dir, brokerMetaName), brokerMeta{ID: "b1", ProfileHash: "another-profile"}); err != nil {
		t.Fatal(err)
	}
	if _, _, err := readBrokerMeta(testProfile, "b1"); err == nil {
		t.Fatal("a different profile hash must be refused")
	}
}
