package main

import (
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
)

// `agent-which <claude|codex|pi|grok>`: the absolute path of a harness's executable on THIS host, for a terminal
// window that runs it (docs/design/unified-tabs.md "A harness terminal on a remote host"). The window's pane starts
// with the mux daemon's environment, whose PATH may not hold the harness, so the app launches the path found here. It
// runs under the login shell, as a broker's start does, and finds a binary by the same rule (harnessBinary): PATH,
// and for grok its two install directories. Nothing is run. agy is absent: it has no terminal view.
//
// The answer is {"path": "...", "envPath": "..."}: the executable, empty when there is none, and the PATH it was looked
// for with. The app gives the pane that PATH too, since a script harness (`#!/usr/bin/env node`) needs its interpreter.
//
// grok is looked for by findGrokInstall (`grok`, then a classified `agent`). When the host's only grok is the older
// Cursor agent, `path` stays empty and the agent's path is in `legacyCursorAgent` instead: an app that knows only
// `path` reads "not found" and never runs grok's argv against it; this build's app opens it as a terminal tab only.
func runAgentWhich(args []string, out, stderr io.Writer) int {
	if len(args) != 1 || (args[0] != "claude" && args[0] != "codex" && args[0] != "pi" && args[0] != "grok") {
		fmt.Fprintln(stderr, "usage: agent-which <claude|codex|pi|grok>")
		return 2
	}
	var bin string
	var legacy bool
	var err error
	if args[0] == "grok" {
		bin, _, legacy, err = findGrokInstall(os.Getenv("HOME"))
	} else {
		bin, _, err = harnessBinary(args[0])
	}
	if errors.Is(err, errNoGrok) || errors.Is(err, exec.ErrNotFound) {
		printJSON(out, map[string]any{"path": "", "envPath": os.Getenv("PATH")})
		return 0
	}
	// A match on a relative PATH entry (exec.ErrDot) and every other failure: not resolved, never guessed.
	if err != nil {
		fmt.Fprintln(stderr, "agent-which:", err)
		return 1
	}
	if !filepath.IsAbs(bin) {
		fmt.Fprintln(stderr, "agent-which: the path found is not absolute")
		return 1
	}
	if legacy {
		printJSON(out, map[string]any{"path": "", "legacyCursorAgent": bin, "envPath": os.Getenv("PATH")})
		return 0
	}
	printJSON(out, map[string]any{"path": bin, "envPath": os.Getenv("PATH")})
	return 0
}
