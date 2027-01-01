package main

import (
	"encoding/json"
	"errors"
	"fmt"
)

// grok's earlier sessions (`agent-threads grok <dir>`): a short `grok agent stdio`,
// started at Ask like every grok start (grokEnv), that sends `initialize` and `session/list` with the
// directory, never through a broker. `session/list` runs no turn, honours `cwd`, lists sessions other
// grok processes hold and never returns a child (subagent) session id [P1]. No session is created,
// loaded or prompted. `agent-fork grok` and `agent-usage grok` wait for GP8 and GP9.

// grokMinVersion is GROK_MIN_VERSION (src/shared/agent/grok.ts): the version P0 and P1 measured.
var grokMinVersion = [3]int{2, 0, 31}

// grokRefusal is grok's error answer, kept by its code only (its message may name the account).
type grokRefusal struct{ code int }

func (e grokRefusal) Error() string {
	switch e.code {
	case -32000:
		return "grok is not signed in on this host"
	case -32601:
		return "this grok does not know the request"
	}
	return fmt.Sprintf("grok refused the request (code %d)", e.code)
}

var grokOneShotHarness = acpOneShotHarness{
	name: "grok",
	find: func() (string, error) {
		bin, _, err := harnessBinary("grok")
		return bin, err
	},
	argv:      grokArgvTable,
	env:       grokEnv,
	refusal:   func(code int) error { return grokRefusal{code} },
	checkInit: checkGrokInit,
}

// checkGrokInit refuses a grok that speaks another protocol, is older than GROK_MIN_VERSION, or does
// not announce the session capability the command needs. grok's initialize answer has no
// agentInfo: its version is the top-level `_meta.agentVersion` [P0].
func checkGrokInit(raw json.RawMessage, need string) error {
	var init struct {
		ProtocolVersion json.RawMessage `json:"protocolVersion"`
		Meta            struct {
			AgentVersion string `json:"agentVersion"`
		} `json:"_meta"`
		AgentCapabilities struct {
			SessionCapabilities map[string]json.RawMessage `json:"sessionCapabilities"`
		} `json:"agentCapabilities"`
	}
	if json.Unmarshal(raw, &init) != nil || string(init.ProtocolVersion) != "1" {
		return errors.New("this grok speaks another protocol version")
	}
	v, ok := parsePiVersion(init.Meta.AgentVersion)
	if len(init.Meta.AgentVersion) > 64 || !ok || !piVersionAtLeast(v, grokMinVersion) {
		return errors.New("this grok is older than 2.0.31, or names no version")
	}
	c, ok := init.AgentCapabilities.SessionCapabilities[need]
	if !ok || string(c) == "null" || string(c) == "false" {
		return fmt.Errorf("this grok cannot %s sessions", need)
	}
	return nil
}

// grokThreads is the directory's grok sessions through session/list: only those whose own `cwd`
// is the directory (as given, or resolved), with an id grok makes (a lowercase UUID).
func grokThreads(root string, dirs []string) ([]threadInfo, error) {
	return grokThreadsWithHarness(grokOneShotHarness, root, dirs)
}

func grokThreadsWithHarness(h acpOneShotHarness, root string, dirs []string) ([]threadInfo, error) {
	var list []threadInfo
	err := acpOneShot(h, root, "list", func(call agyCaller) error {
		cursor := ""
		for page := 0; page < agyListPages && len(list) < maxThreads; page++ {
			params := map[string]any{"cwd": root}
			if cursor != "" {
				params["cursor"] = cursor
			}
			raw, err := call("session/list", params)
			if err != nil {
				return err
			}
			var res struct {
				Sessions []struct {
					SessionID string          `json:"sessionId"`
					Cwd       string          `json:"cwd"`
					Title     *string         `json:"title"`
					UpdatedAt json.RawMessage `json:"updatedAt"`
				} `json:"sessions"`
				NextCursor *string `json:"nextCursor"`
			}
			if err := json.Unmarshal(raw, &res); err != nil {
				return errors.New("grok answered session/list with something else")
			}
			for _, s := range res.Sessions {
				if !grokSessionIDRE.MatchString(s.SessionID) || !slicesContains(dirs, s.Cwd) {
					continue
				}
				title := ""
				if s.Title != nil {
					title = plainText(*s.Title, maxTitleRunes)
				}
				list = append(list, threadInfo{ID: s.SessionID, Title: title, UpdatedAt: agyTimeMs(s.UpdatedAt)})
			}
			if res.NextCursor == nil || *res.NextCursor == "" || *res.NextCursor == cursor {
				break
			}
			cursor = *res.NextCursor
		}
		return nil
	})
	return list, err
}
