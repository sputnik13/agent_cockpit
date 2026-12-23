package main

import (
	"fmt"
	"io"
	"os"
	"path/filepath"
)

// The structured status-row config for the native agent panes: `agent-harness-config` prints
// {"found":bool,"text":string} for ~/.config/agent-cockpit/harness.yaml ($XDG_CONFIG_HOME honoured) ON THIS
// HOST. It only reads, one regular file at one fixed path, bounded in size; the app parses and validates the
// text. The app asks the helper because the file belongs to the host the session runs on.

const maxHarnessConfigBytes = 64 << 10

func harnessConfigPath() string {
	if d := os.Getenv("XDG_CONFIG_HOME"); d != "" && filepath.IsAbs(d) {
		return filepath.Join(d, "agent-cockpit", "harness.yaml")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".config", "agent-cockpit", "harness.yaml")
}

func runAgentHarnessConfig(args []string, out, stderr io.Writer) int {
	if len(args) != 0 {
		fmt.Fprintln(stderr, "usage: agent-harness-config")
		return 2
	}
	path := harnessConfigPath()
	if path == "" {
		printJSON(out, map[string]any{"found": false, "text": ""})
		return 0
	}
	f, err := os.Open(path)
	if err != nil {
		printJSON(out, map[string]any{"found": false, "text": ""})
		return 0
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > maxHarnessConfigBytes {
		fmt.Fprintln(stderr, "agent-harness-config: the file is not a regular file under 64 KiB")
		return 1
	}
	raw, err := io.ReadAll(io.LimitReader(f, maxHarnessConfigBytes+1))
	if err != nil || len(raw) > maxHarnessConfigBytes {
		fmt.Fprintln(stderr, "agent-harness-config: the file could not be read")
		return 1
	}
	printJSON(out, map[string]any{"found": true, "text": string(raw)})
	return 0
}
