package main

import (
	"bytes"
	"encoding/json"
	"regexp"
	"sort"
)

// grok's row of the ACP proxy (docs/proposals/_active_grok-harness.md "The proxy for grok"). Every
// rule of the agy proxy holds (exact keys, the cached initialize, rebuilt params, the ring frames and
// the state line, the load guard, pending requests); what differs is here:
//
//   - `_meta` per method: only `cancelSubagents` (a boolean) on session/cancel, rebuilt, and `false`
//     when a view sent none; `_meta` on session/new and session/load is refused as for agy (Auto,
//     whose `autoMode` would go there, is not offered: OQ4);
//   - initialize offers grok no client capability at all;
//   - grok's own requests a view may send are its extensions, by exact wire name (`_x.ai/`, never
//     the bare `x.ai/`) with exact keys and the bound session rebuilt; a task or subagent id must
//     be one grok reported running; an interject only while a turn runs;
//   - grok's requests a view is shown are `session/request_permission` only; any other is answered
//     "method not found" at once (a blocking plan request must never hang the turn);
//   - the proxy keeps the background set from grok's own notifications (grokState), counted as
//     activity by the broker, trued up from grok's live lists after every load;
//   - a frame for a session id that is neither the bound one nor a child session a
//     `subagent_spawned` named is dropped and counted;
//   - a request naming a running subagent's child session is kept as that subagent's while it runs
//     (in the ring and the state line, as a prompt's request), and declined when it ends;
//   - a turn grok starts by itself (no client prompt open) is framed by `_cockpit/self_turn_started`
//     and `_cockpit/self_turn_ended`, counts as an open prompt for the load guard and for activity,
//     and is cancelled (cancelSubagents false) at its first frame when no view is attached;
//   - every stop the broker makes sends Stop all first: session/cancel with cancelSubagents true,
//     then `_x.ai/session/background_work/kill`.

// The frames the proxy writes for a turn grok started by itself. `stopped` is true when no view
// was attached and the proxy cancelled it.
const (
	acpSelfTurnStarted = "_cockpit/self_turn_started"
	acpSelfTurnEnded   = "_cockpit/self_turn_ended"
	// acpGrokBackground is the set after a live list of grok's replaced it (the proxy's own true-up
	// after a load, or a view's list): `sessionId`, `background` as the state line has it.
	acpGrokBackground = "_cockpit/background"
)

// acpGrokExtensions are grok's own requests a view may send, with their exact params keys (every
// one required, nothing else). Others grok has (`_x.ai/session/info`, `_x.ai/account/usage`, the
// fork, rewind and compact methods, `_x.ai/auth/*`, `_x.ai/fs/*`, `_x.ai/git/*`, `_x.ai/terminal/*`,
// `_x.ai/search/*`, `_x.ai/session/background_work/check` and `/wait`) join only once a control needs
// them, here and in the TypeScript table (GROK_TABLE in electron/main/agent/host/acp/protocol.ts).
var acpGrokExtensions = map[string][]string{
	"_x.ai/task/list":                    {"sessionId"},
	"_x.ai/subagent/list_running":        {"sessionId"},
	"_x.ai/task/kill":                    {"sessionId", "taskId"},
	"_x.ai/subagent/cancel":              {"sessionId", "subagentId"},
	"_x.ai/session/background_work/kill": {"sessionId"},
	"_x.ai/interject":                    {"sessionId", "interjectionId", "text"},
	"_x.ai/interject/withdraw":           {"sessionId", "interjectionId"},
}

// acpGrokTable is grok's row. Forwarded: the ACP methods the adapter sends and the extensions above.
// Never `authenticate`, `session/resume`, `session/fork`, `session/list` (a one-shot's, as for agy),
// `session/close`, `session/set_model`, `fs/*` or `terminal/*`. configIDs: the model only (2.0.31
// offers no effort option [P0]); never a mode id. modes: grok's conversation modes, `default`
// ("Agent"), `plan` and `ask` (Questions only) [P0]; they are never approval levels, which grok
// takes only from its environment at start.
var acpGrokTable = func() *acpTable {
	fwd := map[string]bool{
		"initialize":                true,
		"session/new":               true,
		"session/load":              true,
		"session/prompt":            true,
		"session/set_mode":          true,
		"session/set_config_option": true,
		"session/cancel":            true, // a notification
	}
	for m := range acpGrokExtensions {
		fwd[m] = true
	}
	return &acpTable{
		forwarded:     fwd,
		configIDs:     map[string]bool{"model": true},
		configIDList:  []string{"model"},
		modes:         map[string]bool{"default": true, "plan": true, "ask": true},
		name:          "grok",
		noForms:       true,
		cancelMeta:    true,
		extensions:    acpGrokExtensions,
		agentRequests: map[string]bool{"session/request_permission": true},
		background:    true,
	}
}()

const (
	// maxGrokBackground bounds each of the background maps; past it the set reads as busy until a
	// live list replaces it (the safe direction: grok is not stopped as idle).
	maxGrokBackground = 1024
	maxGrokIDBytes    = 1024     // a task id (it holds a line break [P0]) or a subagent id
	maxInterjectBytes = 64 << 10 // the text of a Send now
)

var grokInterjectionIDRE = regexp.MustCompile(`^[A-Za-z0-9_-]{8,64}$`)

// grokTurnUpdates are the session/update kinds that are a turn's own output: one of them on the
// bound session while no client prompt is open is a turn grok started by itself. Not
// available_commands_update, session_info_update, current_mode_update, config_option_update or
// usage_update, which grok sends while idle.
//
// Not tool_call_update either: an update of a call that began earlier starts no turn. Right after
// the answer to a load of a session that had a background command, grok sends that command's
// tool_call_update (completed, not marked as a replay) with no turn and no turn_completed behind
// it [recorded: three of three such loads]; read as a start it left the pane busy for good. Every
// recorded turn of grok's own began with the queue frame naming its prompt, and a turn's first
// output is a chunk, a plan or a new tool_call.
var grokTurnUpdates = map[string]bool{
	"agent_message_chunk": true, "agent_thought_chunk": true, "user_message_chunk": true,
	"tool_call": true, "plan": true,
}

// grokState is the proxy's bookkeeping for grok. Holds acpProto.mu.
type grokState struct {
	tasks     map[string]bool   // background shell tasks grok reported running, by task_id
	subagents map[string]string // running subagents: subagent id -> child session id
	children  map[string]string // every child session id grok named (spawned, listed, replayed) -> subagent id
	overflow  bool              // a map was full: busy until a live list replaces the set

	selfTurn    bool   // a turn grok started by itself runs
	selfStopped int    // such turns the proxy cancelled with no view attached, not yet told to a view
	dropped     int    // frames for a session id that is neither the bound one nor a child
	killKey     string // Stop all's own kill, until grok answers it
	dead        bool
	// editsSession: a view answered allow-edits-session; grok then edits with no request for the
	// rest of this process [P1], so a view attaching later does not read such an edit as un-asked.
	editsSession bool
}

func newGrokState() *grokState {
	return &grokState{tasks: map[string]bool{}, subagents: map[string]string{}, children: map[string]string{}}
}

func (g *grokState) busy() bool {
	return g.selfTurn || g.overflow || len(g.tasks) > 0 || len(g.subagents) > 0
}

func (g *grokState) childRunning(child string) bool {
	for _, c := range g.subagents {
		if c == child {
			return true
		}
	}
	return false
}

// exited: grok's process is gone, and its background work with it [P0].
func (g *grokState) exited() {
	g.dead = true
	g.tasks, g.subagents = map[string]bool{}, map[string]string{}
	g.selfTurn, g.overflow, g.killKey = false, false, ""
}

func (g *grokState) addTask(id string) {
	if id == "" || len(id) > maxGrokIDBytes {
		return
	}
	if len(g.tasks) >= maxGrokBackground {
		g.overflow = true
		return
	}
	g.tasks[id] = true
}

func (g *grokState) addChild(subagent, child string, running bool) {
	if subagent == "" || child == "" || len(subagent) > maxGrokIDBytes || len(child) > maxGrokIDBytes {
		return
	}
	if len(g.children) < maxGrokBackground {
		g.children[child] = subagent
	}
	if running {
		if len(g.subagents) >= maxGrokBackground {
			g.overflow = true
			return
		}
		g.subagents[subagent] = child
	}
}

// grokTurnLocked: a turn grok started by itself runs (the load guard holds for it). Holds p.mu.
func (p *acpProto) grokTurnLocked() bool {
	return p.grok != nil && p.grok.selfTurn
}

// grokCancelLine is session/cancel for the bound session with `_meta.cancelSubagents` set: false is
// Interrupt (the turn only; background agents keep running [P0]), true is Stop all's first half.
func grokCancelLine(session string, subagents bool) []byte {
	return append(acpNotification("session/cancel", map[string]any{"sessionId": session, "_meta": map[string]bool{"cancelSubagents": subagents}}), '\n')
}

// grokCancelLocked rebuilds a view's session/cancel: the bound session, and `_meta` with
// `cancelSubagents` only, a boolean, `false` when the view sent no `_meta`. Anything else drops the
// cancel. Holds p.mu.
func (p *acpProto) grokCancelLocked(params json.RawMessage) []byte {
	obj, ok := acpObjectOf(params, "sessionId", "_meta")
	if !ok || p.boundSessionLocked(obj) != nil {
		return nil
	}
	subagents := false
	if raw, present := obj["_meta"]; present {
		meta, err := acpObject(raw)
		if err != nil || len(meta) != 1 {
			return nil
		}
		v, present := meta["cancelSubagents"]
		if !present {
			return nil
		}
		switch string(bytes.TrimSpace(v)) {
		case "true":
			subagents = true
		case "false":
		default:
			return nil
		}
	}
	return grokCancelLine(p.session, subagents)
}

// grokCancelSentLocked runs after a view's cancel was accepted for forwarding. A turn grok started
// itself stops being counted at once, and the proxy says so, instead of waiting for a
// turn_completed that a turn it misread never sends (the pane would stay busy with no way out). A
// turn that really goes on is counted again by its next output frame; grok's own turn_completed
// then ends it as before. A client prompt is not this state's: its answer ends it. Holds p.mu.
func (p *acpProto) grokCancelSentLocked(ring *frameRing) {
	g := p.grok
	if g == nil || !g.selfTurn {
		return
	}
	g.selfTurn = false
	_, _ = ring.append(acpNotification(acpSelfTurnEnded, map[string]any{"sessionId": p.session}))
}

// extensionParamsLocked checks a view's grok extension request against its exact keys and rebuilds
// its params. Holds p.mu.
func (p *acpProto) extensionParamsLocked(method string, keys []string, raw json.RawMessage) ([]byte, *acpRefusal) {
	obj, ok := acpObjectOf(raw, keys...)
	if !ok || len(obj) != len(keys) {
		return nil, errParams
	}
	if r := p.boundSessionLocked(obj); r != nil {
		return nil, r
	}
	out := map[string]string{"sessionId": p.session}
	for _, k := range keys {
		if k == "sessionId" {
			continue
		}
		v, ok := jsonString(obj[k])
		if !ok || v == "" {
			return nil, errParams
		}
		switch k {
		case "taskId":
			if p.grok == nil || !p.grok.tasks[v] {
				return nil, refusal(acpErrParams, "grok reported no running task with this id")
			}
		case "subagentId":
			if p.grok == nil || p.grok.subagents[v] == "" {
				return nil, refusal(acpErrParams, "grok reported no running subagent with this id")
			}
		case "interjectionId":
			if !grokInterjectionIDRE.MatchString(v) {
				return nil, errParams
			}
		case "text":
			if len(v) > maxInterjectBytes {
				return nil, errParams
			}
		}
		out[k] = v
	}
	// Send now only while a turn runs: grok starts a turn by itself for an interject sent while idle [P0].
	if method == "_x.ai/interject" && len(p.prompts) == 0 && !p.grokTurnLocked() {
		// (checked last: a malformed one is refused for its params first)
		return nil, refusal(acpErrBusy, "no turn is running: send it as a message")
	}
	b, _ := json.Marshal(out)
	return b, nil
}

// grokRequestSessionLocked reads which session a request of grok's names: the running subagent's
// child session it belongs to (its tool call's `x.ai/requestingSessionId` [P1], or its own
// sessionId), or decline for a session id that is neither the bound one nor a child grok named.
// Holds p.mu.
func (p *acpProto) grokRequestSessionLocked(params json.RawMessage) (child string, decline bool) {
	obj, err := acpObject(params)
	if err != nil {
		return "", false
	}
	sid, _ := jsonString(obj["sessionId"])
	requesting := ""
	if tc, err := acpObject(obj["toolCall"]); err == nil {
		if meta, err := acpObject(tc["_meta"]); err == nil {
			requesting, _ = jsonString(meta["x.ai/requestingSessionId"])
		}
	}
	for _, s := range []string{requesting, sid} {
		if s != "" && s != p.session && p.grok.childRunning(s) {
			return s, false
		}
	}
	if sid != "" && p.session != "" && sid != p.session {
		if _, known := p.grok.children[sid]; !known {
			return "", true
		}
	}
	return "", false
}

// grokNotificationLocked handles a notification grok wrote: it drops a frame for an unknown session
// id, keeps the background set and the self-started turn, and appends the line to the ring. Holds p.mu.
func (p *acpProto) grokNotificationLocked(method string, params json.RawMessage, line []byte, ring *frameRing, current uint64) ([]directMsg, [][]byte) {
	g := p.grok
	obj, err := acpObject(params)
	if err != nil {
		obj = map[string]json.RawMessage{}
	}
	sid, hasSid := jsonString(obj["sessionId"])
	if hasSid && p.session != "" && sid != p.session {
		if _, known := g.children[sid]; !known {
			g.dropped++ // never shown: a frame for a session this broker does not hold
			return nil, nil
		}
		_, _ = ring.append(line) // a subagent's own frame: its row reads it
		return nil, nil
	}
	bound := hasSid && p.session != "" && sid == p.session
	var u map[string]json.RawMessage
	kind := ""
	if raw, ok := obj["update"]; ok {
		if u, err = acpObject(raw); err == nil {
			kind, _ = jsonString(u["sessionUpdate"])
		}
	}
	str := func(m map[string]json.RawMessage, k string) string {
		s, _ := jsonString(m[k])
		return s
	}
	var toServer [][]byte
	starts, ends := false, false
	if bound {
		switch method {
		case "session/update":
			p.trackUpdateLocked(params)
			starts = grokTurnUpdates[kind]
		case "_x.ai/queue/changed":
			if run, ok := jsonString(obj["runningPromptId"]); ok && run != "" {
				starts = true
			} else {
				ends = true
			}
		case "_x.ai/task_backgrounded":
			g.addTask(str(u, "task_id"))
		case "_x.ai/task_completed":
			if snap, err := acpObject(u["task_snapshot"]); err == nil {
				delete(g.tasks, str(snap, "task_id"))
			}
		case "_x.ai/session_notification":
			switch kind {
			case "subagent_spawned":
				g.addChild(str(u, "subagent_id"), str(u, "child_session_id"), true)
			case "subagent_finished":
				sub := str(u, "subagent_id")
				child := g.subagents[sub]
				if child == "" {
					child = str(u, "child_session_id")
				}
				delete(g.subagents, sub)
				toServer = append(toServer, p.declineChildLocked(child, ring)...)
			case "task_backgrounded": // the name a load's replay uses
				g.addTask(str(u, "task_id"))
			case "turn_completed":
				ends = true
			}
		case "_x.ai/session/update": // a load's replay of a spawn: the child's frames are routed, nothing runs
			if kind == "subagent_spawned" {
				g.addChild(str(u, "subagent_id"), str(u, "child_session_id"), false)
			}
		}
	}
	if starts && !g.selfTurn && len(p.prompts) == 0 && !p.loadInFlight && !p.newInFlight && !p.gone {
		g.selfTurn = true
		frame := map[string]any{"sessionId": p.session, "stopped": current == 0}
		if current == 0 {
			// Nobody watches: it would spend quota and run commands unseen (OQ15). The turn only;
			// background agents keep running.
			g.selfStopped++
			toServer = append(toServer, grokCancelLine(p.session, false))
		}
		_, _ = ring.append(acpNotification(acpSelfTurnStarted, frame))
	}
	_, _ = ring.append(line)
	if ends && g.selfTurn {
		g.selfTurn = false
		_, _ = ring.append(acpNotification(acpSelfTurnEnded, map[string]any{"sessionId": p.session}))
	}
	return nil, toServer
}

// declineChildLocked declines every request of a subagent's child session still waiting: its run
// ended, and nobody will answer for it. Holds p.mu.
func (p *acpProto) declineChildLocked(child string, ring *frameRing) [][]byte {
	if child == "" {
		return nil
	}
	var out [][]byte
	for _, k := range append([]string(nil), p.pendingKeys...) {
		if r := p.pending[k]; r.child == child {
			out = append(out, acpDecline(r.method, r.id))
			_, _ = ring.append(acpNotification(acpRequestAnswered, map[string]any{"id": r.id, "attach": 0}))
			p.dropPending(k)
		}
	}
	return out
}

// ownRequestLocked is a request the proxy itself sends grok; its answer reaches no view. Holds p.mu.
func (p *acpProto) ownRequestLocked(method string) ([]byte, string) {
	if p.session == "" || p.gone || len(p.asked) >= maxAsked {
		return nil, ""
	}
	id, key := p.allocID()
	p.asked[key] = acpAsk{method: method, session: p.session, own: true}
	params, _ := json.Marshal(map[string]string{"sessionId": p.session})
	return append(acpMarshal(acpLine{ID: id, Method: method, Params: params}), '\n'), key
}

// grokTrueUpLocked asks grok's own live lists, whose answers replace the background set: a load's
// replay reports work of an earlier process, which no longer runs. Holds p.mu.
func (p *acpProto) grokTrueUpLocked() {
	for _, m := range []string{"_x.ai/task/list", "_x.ai/subagent/list_running"} {
		if l, _ := p.ownRequestLocked(m); l != nil {
			p.outbox = append(p.outbox, l)
		}
	}
}

// grokStopAllLocked is Stop all, the first step of every stop: session/cancel with cancelSubagents
// true (the turn and every subagent of the session [P0]), then the kill of every shell task, whose
// answer the stop waits for. Holds p.mu.
func (p *acpProto) grokStopAllLocked() [][]byte {
	if p.session == "" || p.gone {
		return nil
	}
	out := [][]byte{grokCancelLine(p.session, true)}
	if l, key := p.ownRequestLocked("_x.ai/session/background_work/kill"); l != nil {
		p.grok.killKey = key
		out = append(out, l)
	}
	return out
}

// grokAnswerLocked takes grok's answer to a list or a kill, a view's or the proxy's own. Holds p.mu.
func (p *acpProto) grokAnswerLocked(key string, who acpAsk, result json.RawMessage, failed bool, ring *frameRing) {
	g := p.grok
	if key == g.killKey {
		g.killKey = ""
	}
	if failed {
		return
	}
	// grok wraps some answers once more ({"result": {...}}) [P0].
	body, err := acpObject(result)
	if err != nil {
		return
	}
	if inner, ok := body["result"]; ok {
		if b, err := acpObject(inner); err == nil {
			body = b
		}
	}
	switch who.method {
	case "_x.ai/task/list":
		var list []map[string]json.RawMessage
		if json.Unmarshal(body["tasks"], &list) != nil {
			return
		}
		g.tasks, g.overflow = map[string]bool{}, false
		for _, t := range list {
			if done := string(bytes.TrimSpace(t["completed"])); done != "true" {
				id, _ := jsonString(t["task_id"])
				g.addTask(id)
			}
		}
	case "_x.ai/subagent/list_running":
		var list []map[string]json.RawMessage
		if json.Unmarshal(body["subagents"], &list) != nil {
			return
		}
		g.subagents, g.overflow = map[string]string{}, false
		for _, s := range list {
			sub, _ := jsonString(s["subagentId"])
			child, _ := jsonString(s["childSessionId"])
			g.addChild(sub, child, true)
		}
	default:
		return
	}
	// The set a live list replaced reaches the attached view (and any later one, from the ring): a
	// load's replay showed work of an earlier process, and a view that reset its rows trues them up.
	_, _ = ring.append(acpNotification(acpGrokBackground, map[string]any{"sessionId": p.session, "background": g.backgroundLocked()}))
}

// backgroundLocked is the set as the state line and the background frame report it, sorted.
func (g *grokState) backgroundLocked() map[string]any {
	tasks := make([]string, 0, len(g.tasks))
	for t := range g.tasks {
		tasks = append(tasks, t)
	}
	sort.Strings(tasks)
	subs := make([]map[string]string, 0, len(g.subagents))
	for s, c := range g.subagents {
		subs = append(subs, map[string]string{"subagentId": s, "childSessionId": c})
	}
	sort.Slice(subs, func(i, j int) bool { return subs[i]["subagentId"] < subs[j]["subagentId"] })
	return map[string]any{"tasks": tasks, "subagents": subs, "overflow": g.overflow}
}

// grokStateLocked adds grok's bookkeeping to the state line: the background set, whether a turn grok
// started runs, how many such turns were stopped with no view attached since a view was last told
// (then reset: this view is told), the frames dropped for an unknown session, and the approval level
// the process was started at (every start is Ask: GROK_AUTO_PERMISSION_MODE=false). Holds p.mu.
func (p *acpProto) grokStateLocked(params map[string]any) {
	g := p.grok
	params["background"] = g.backgroundLocked()
	params["selfTurn"] = g.selfTurn
	params["selfTurnsStopped"] = g.selfStopped
	g.selfStopped = 0
	params["dropped"] = g.dropped
	params["editsSession"] = g.editsSession
	params["level"] = "ask"
}

// grokEditsSessionOption is the one allow_always option a view may answer with: grok keeps it for
// the session only [P1]. The adapter's rule is grokOptionScope in src/shared/agent/grok.ts.
const grokEditsSessionOption = "allow-edits-session"

// grokOptionsLocked is, for a grok permission request, the option ids the approval rule lets a view
// answer with: a kind of allow_once or reject_once, or allow-edits-session by its exact id with kind
// allow_always. Never always-allow, reject-always, allow-always, any other allow_always or
// reject_always option, or one that cannot be read. Nil for any other request. Holds p.mu.
func (p *acpProto) grokOptionsLocked(method string, params json.RawMessage) map[string]bool {
	if p.grok == nil || method != "session/request_permission" {
		return nil
	}
	allowed := map[string]bool{}
	obj, err := acpObject(params)
	if err != nil {
		return allowed
	}
	var options []json.RawMessage
	if json.Unmarshal(obj["options"], &options) != nil {
		return allowed
	}
	seen := map[string]bool{}
	for _, raw := range options {
		o, err := acpObject(raw)
		if err != nil {
			continue
		}
		id, okID := jsonString(o["optionId"])
		kind, okKind := jsonString(o["kind"])
		if !okID || !okKind {
			continue
		}
		if seen[id] {
			// Two options with one id: which one an answer means is not known. Only a cancel goes.
			return map[string]bool{}
		}
		seen[id] = true
		if grokPersistingOptions[id] {
			continue // grok's persisting answers, refused by id whatever kind they claim
		}
		if kind == "allow_once" || kind == "reject_once" || (id == grokEditsSessionOption && kind == "allow_always") {
			allowed[id] = true
		}
	}
	return allowed
}

// grokPersistingOptions are the option ids grok keeps beyond the request [P1] (a folder rule, or the
// rest of the session for commands): refused by id beside the kind rule, so a kind grok mislabels
// cannot let one through. GROK_PERSISTING_OPTIONS in src/shared/agent/grok.ts is the same list.
var grokPersistingOptions = map[string]bool{"always-allow": true, "allow-always": true, "reject-always": true}

// grokAnswerAllowedLocked is whether a view's answer to grok's request may go to grok: an error,
// a cancelled outcome, or a selected option the approval rule allows, with exact keys. A selected
// allow-edits-session is remembered for the state line (grok then edits with no request for the
// rest of this process). Holds p.mu.
func (p *acpProto) grokAnswerAllowedLocked(pr acpPending, result json.RawMessage) bool {
	if pr.options == nil || result == nil {
		return true // not a permission request, or an error answer (a decline)
	}
	obj, err := acpObject(result)
	if err != nil || len(obj) != 1 {
		return false
	}
	outcome, err := acpObject(obj["outcome"])
	if err != nil {
		return false
	}
	kind, _ := jsonString(outcome["outcome"])
	switch {
	case kind == "cancelled" && len(outcome) == 1:
		return true
	case kind == "selected" && len(outcome) == 2:
		id, ok := jsonString(outcome["optionId"])
		if !ok || !pr.options[id] {
			return false
		}
		if id == grokEditsSessionOption {
			p.grok.editsSession = true
		}
		return true
	}
	return false
}
