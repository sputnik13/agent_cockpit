package daemon

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestSocketPathMatchesSharedFixture replays testdata/socket_path.json, which
// electron/main/providers/local/muxSocketPath.test.ts replays against
// localMuxSocketPath. The app starts the daemon with --home only and dials the
// path it derives itself, so both sides must agree on every case, including a
// home that fits the limit in UTF-16 units but not in bytes.
func TestSocketPathMatchesSharedFixture(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "socket_path.json"))
	if err != nil {
		t.Fatalf("read fixture: %v", err)
	}
	var fixture struct {
		MaxSocketPathBytes int `json:"max_socket_path_bytes"`
		Cases              []struct {
			Name       string `json:"name"`
			Home       string `json:"home"`
			SocketPath string `json:"socket_path"`
			Relocated  bool   `json:"relocated"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("parse fixture: %v", err)
	}
	if len(fixture.Cases) == 0 {
		t.Fatal("no socket path fixtures loaded")
	}
	if fixture.MaxSocketPathBytes != maxHomeSocketPath {
		t.Fatalf("fixture limit = %d, daemon limit = %d", fixture.MaxSocketPathBytes, maxHomeSocketPath)
	}
	uid := fmt.Sprint(os.Getuid())
	wantRuntime := filepath.Join("/tmp", "acm-"+uid)
	for _, c := range fixture.Cases {
		t.Run(c.Name, func(t *testing.T) {
			path, runtime := SocketPath(c.Home)
			if want := strings.ReplaceAll(c.SocketPath, "{uid}", uid); path != want {
				t.Fatalf("SocketPath(%q) = %q, want %q", c.Home, path, want)
			}
			if c.Relocated {
				if runtime != wantRuntime {
					t.Fatalf("runtime dir = %q, want %q", runtime, wantRuntime)
				}
			} else if runtime != "" {
				t.Fatalf("runtime dir = %q, want none", runtime)
			}
		})
	}
}
