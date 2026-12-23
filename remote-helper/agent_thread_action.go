package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

// `agent-thread-action codex <cwd> <id> <archive|unarchive|delete> <archived|listed>` archives,
// unarchives or deletes an earlier Codex thread of a directory on THIS host, on a throwaway
// `codex app-server` (no thread is started or resumed, no trust override passed). Codex addresses
// a thread by id alone, so the thread is first looked up among the directory's own threads in the
// state the app's list showed (`thread/list` with `cwd`, `includedThreadIds` and `archived`;
// archive looks among the listed, unarchive among the archived, delete in the state given): a
// thread of another directory, or one whose state changed meanwhile, is refused before anything is
// changed. The app has already refused a thread a tab holds and a delete without its confirm.
// Delete is irreversible: codex removes the thread's rollout.

// runAgentThreadAction is the command above; it prints {"ok":true} or says on stderr why not.
func runAgentThreadAction(args []string, out, stderr io.Writer) int {
	if len(args) != 5 || args[0] != "codex" || !sessionIDRE.MatchString(args[2]) ||
		(args[3] != "archive" && args[3] != "unarchive" && args[3] != "delete") ||
		(args[4] != "archived" && args[4] != "listed") {
		fmt.Fprintln(stderr, "usage: agent-thread-action codex <absolute directory> <thread id> <archive|unarchive|delete> <archived|listed>")
		return 2
	}
	root, ok := threadsRoot("agent-thread-action", args[1], stderr)
	if !ok {
		return 2
	}
	id, action := args[2], args[3]
	archived := args[4] == "archived"
	switch action {
	case "archive":
		archived = false
	case "unarchive":
		archived = true
	}
	err := codexSession(root, func(call codexCaller) error {
		raw, err := call("thread/list", map[string]any{
			"cwd": root, "limit": 1, "includedThreadIds": []string{id}, "archived": archived,
		})
		if err != nil {
			return err
		}
		var res struct {
			Data []struct {
				ID string `json:"id"`
			} `json:"data"`
		}
		if err := json.Unmarshal(raw, &res); err != nil {
			return err
		}
		found := false
		for _, t := range res.Data {
			found = found || t.ID == id
		}
		if !found {
			if archived {
				return errors.New("no archived Codex session " + id + " in this directory")
			}
			return errors.New("no Codex session " + id + " in this directory")
		}
		_, err = call("thread/"+action, map[string]any{"threadId": id})
		return err
	})
	if err != nil {
		fmt.Fprintln(stderr, "agent-thread-action:", err)
		return 1
	}
	printJSON(out, map[string]any{"ok": true})
	return 0
}
