package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
)

// acpProto is what a broker needs of the Agent Client Protocol (`agy acp`: JSON-RPC 2.0, one
// message per line) so views can attach to a running agy one after another, and so the session
// state agy never reports is kept where every request and answer passes
// (docs/design/agent-pane-controls.md "The broker's ACP proxy"). It is the Codex proxy's
// sibling, with these differences:
//
//   - every line, from agy and from a view, is read with its keys matched exactly (acpDecode): a
//     duplicate key, a key that differs from another only in letter case, or any top-level key but
//     the six JSON-RPC ones makes the line unreadable, so the proxy and a JavaScript view can never
//     read one line two ways and agy can never write a line that passes for a broker frame
//     (`{"type":…}`); what passes on as sent (prompt content, a view's answer to agy) must have
//     exact keys at every depth;
//   - there is no `initialized`: the first `initialize` is forwarded and its answer cached, later
//     ones are answered from the cache;
//   - a forwarded request's params are rebuilt from the fields the proxy checked, never passed on
//     as the view wrote them: the broker's resolved directory, the bound session, no MCP server,
//     no extra directory, no `_meta` among the params, only the client capabilities and modes the
//     cockpit offers (a prompt's content and a view's answer to agy are the two parts passed on as
//     sent);
//   - the answers that are session state also become ring frames under methods the cockpit owns
//     (acpPromptStarted, acpPromptEnded, acpLoadStarted, acpLoadFailed, acpSessionReady,
//     acpRequestAnswered), since agy sends no turn-end event and no echo of the prompt; a prompt's
//     "prompt started" frame records its text blocks as sent and every other block without its
//     data (acpRingPrompt), so an image never fills the ring every view replays;
//   - the open prompts, the waiting requests, the session-ready payload (kept current by agy's
//     mode and config-option updates) and the session request in flight are sent to a view as one
//     direct line (acpSessionState) on every attach and after every ring gap;
//   - `session/load` is refused while a prompt is open or a load is in flight (either cancels the
//     running turn), a second session is refused, and the session's directory must be the one the
//     broker was started in;
//   - only the methods the adapter may send are forwarded (the harness's acpTable); everything else from a
//     view is refused without reaching agy;
//   - agy's requests raised while a prompt is open are kept and replayed to a later view, and
//     dropped when answered or when the last open prompt ends; one raised while no prompt is open
//     goes to the attached view only, is answered by that view only, and is declined when no view
//     is attached, or when that view detaches with it unanswered; one the proxy cannot keep (too
//     many waiting, or too large) is declined at once;
//   - ids are matched by value (acpIDKey): `1.0` is the id 1;
//   - when agy exits, every request still waiting for agy's answer is ended by the proxy, and
//     nothing more is forwarded;
//   - every line written to agy and to a view carries `"jsonrpc":"2.0"`.
//
// Lock order: broker.mu, then acpProto.mu, then the frame ring's. Nothing here takes broker.mu.
type acpProto struct {
	mu     sync.Mutex
	nextID int64

	table   *acpTable // the harness's allowlists
	dir     string    // the broker's directory once symlinks are resolved: every session must be in it
	dataDir string    // agy's data directory on this host ("" when not known), reported to views

	asked map[string]acpAsk // broker request id -> who asked, and for what

	initResult   json.RawMessage
	initInFlight bool
	initID       string
	initWaiters  []asker

	session      string // the one session this broker holds: the spec's id, or agy's answer to session/new
	newInFlight  bool
	loadInFlight bool
	prompts      []acpPrompt                // the open session/prompt requests, in arrival order
	ready        map[string]json.RawMessage // the params of the last acpSessionReady frame, kept current

	pending     map[string]acpPending // agy request id -> the request, until answered or ended
	pendingKeys []string

	gone bool // agy has exited: nothing more is forwarded to it

	grok   *grokState // the table's background bookkeeping (grok's row only; nil for agy)
	outbox [][]byte   // lines the proxy itself sends the harness after an answer (grok's true-up lists)
}

type acpAsk struct {
	attach  uint64
	id      json.RawMessage
	method  string
	session string
	own     bool // the proxy's own request (grok: a true-up list, Stop all's kill): no view is answered
}

type acpPrompt struct {
	key     string // the broker id it was forwarded under
	attach  uint64
	id      json.RawMessage
	session string
	seq     uint64 // the acpPromptStarted frame
}

type acpPending struct {
	seq     uint64 // its ring frame; 0 for one raised outside a prompt, which is not in the ring
	line    []byte
	id      json.RawMessage
	method  string
	outside bool   // raised while no prompt was open
	shownTo uint64 // outside: the attach it was handed to
	child   string // grok: the running subagent's child session the request names, kept while it runs
	// options: grok, a permission request: the option ids the approval rule lets a view answer
	// with (grokAllowedOptions); nil for any other request.
	options map[string]bool
}

// The methods the cockpit owns. agy never sends them; a line from agy that uses one is not passed on.
const (
	acpCockpitPrefix   = "_cockpit/"
	acpPromptStarted   = "_cockpit/prompt_started"
	acpPromptEnded     = "_cockpit/prompt_ended"
	acpLoadStarted     = "_cockpit/load_started"
	acpLoadFailed      = "_cockpit/load_failed"
	acpSessionReady    = "_cockpit/session_ready"
	acpSessionState    = "_cockpit/session_state"
	acpRequestAnswered = "_cockpit/request_answered"
)

// Error codes the helper answers a view with. None is -32000 (agy's "Authentication required") or
// -32002 (agy's "conversation not found"), which the adapter reads as agy's own.
const (
	acpErrNotForwarded = -32601 // the helper never forwards this method
	acpErrBusy         = -32010 // refused while a prompt is open or a load is in flight
	acpErrSession      = -32011 // the broker holds one session, in its own directory
	acpErrCapability   = -32012 // initialize offered a client capability the cockpit never offers
	acpErrHelper       = -32013 // the helper could not carry it (too many waiting, too large, agy exited)
	acpErrParams       = -32014 // a message or params the cockpit never sends (a key, a type, a mode)
)

// acpBadLine replaces, in the ring, a line from agy the proxy cannot read with its keys matched
// exactly: never passed on raw, since a view would read it another way.
var acpBadLine = []byte(`{"type":"broker_error","error":"agy wrote a line that is not a JSON-RPC message"}`)

// acpTable is what one harness's proxy lets through: the methods a view may send, the config ids
// it may set, the modes it may set. One table per harness id (acpTables); a harness with no row
// gets acpNoTable, which refuses everything (the proxy fails closed). A table holds values only:
// the rules (key matching, bound session, value checks) live in requestLocked for every harness.
type acpTable struct {
	forwarded    map[string]bool // every method a view may send (a notification included)
	configIDs    map[string]bool // config options session/set_config_option may name
	configIDList []string        // configIDs in a stable order, for the state line
	modes        map[string]bool // modes session/set_mode may name

	// The fields below were added with grok's row (P3). Their zero values are agy's behaviour as it
	// was before the tables, so agy's row does not name them.

	// name is the harness in the proxy's own texts ("<name> exited", a line it cannot read); ""
	// reads as "agy".
	name string
	// noForms: initialize may offer no client capability at all, form questions included.
	noForms bool
	// cancelMeta: session/cancel carries `_meta.cancelSubagents`, a boolean, rebuilt; a cancel with
	// no `_meta` is sent with `false`, so a configured grok default never decides. Any other key, or
	// a value that is not a boolean, drops the cancel (a notification: nothing is answered).
	cancelMeta bool
	// extensions are the harness's own requests a view may send: exact wire name -> its exact
	// params keys (every one required, nothing else; `_meta` never). Each name must be in forwarded.
	extensions map[string][]string
	// agentRequests, when set, are the only requests of the harness's a view is shown; any other is
	// answered "method not found" by the proxy at once (nil: every request is shown, as for agy).
	agentRequests map[string]bool
	// background turns on grok's bookkeeping (grokState): the background set, child sessions, the
	// turns grok starts by itself, Stop all before every stop.
	background bool
}

// label is the harness's name in the proxy's own texts.
func (t *acpTable) label() string {
	if t.name == "" {
		return "agy"
	}
	return t.name
}

// acpNoTable is the table of a harness with no row: nothing is forwarded.
var acpNoTable = &acpTable{forwarded: map[string]bool{}, configIDs: map[string]bool{}, configIDList: []string{}, modes: map[string]bool{}}

// acpTables is keyed by harness id (agentSpec.Harness).
var acpTables = map[string]*acpTable{"agy": acpAgyTable, "grok": acpGrokTable}

// acpTableFor is the table of a harness id, or acpNoTable.
func acpTableFor(harness string) *acpTable {
	if t, ok := acpTables[harness]; ok && t != nil {
		return t
	}
	return acpNoTable
}

// acpAgyTable is agy's row. Its forwarded set is every method a view may send: what the adapter
// sends, nothing else (proposal "Adapter: methods and events"). authenticate, session/resume,
// session/fork, session/close, session/list, session/set_model, fs/* and terminal/* are refused,
// and session/set_config_option is forwarded only for a config id of configIDs. session/list and
// session/fork (wave A3) are sent only by the helper's own short `agy acp` (acpOneShotMethods,
// agent_agy_oneshot.go), never through a broker: a broker binds one session, and a view that could
// fork or list through it could make its agy answer for a session the proxy does not hold.
//
// configIDs are the config options a view may set (wave A1, rank 29): the model and the thinking
// level. Never `mode`: agy changes its permission mode through it with no current_mode_update (P,
// fake), so the cockpit's mode rule would not see the change; the level goes only through
// session/set_mode. The state line lists them (`configIds`), so an adapter offers a picker only on
// a helper that forwards it.
//
// modes are the modes a view may set with session/set_mode (docs/design/agent-pane-controls.md
// "Antigravity (agy) levels"): agy's four own modes. `auto` is agy's classifier mode, the level a
// new session starts at by default; the adapter offers it only when the session lists it. Any
// other id is refused, and the mode is never set through session/set_config_option.
var acpAgyTable = &acpTable{
	forwarded: map[string]bool{
		"initialize":                true,
		"session/new":               true,
		"session/load":              true,
		"session/prompt":            true,
		"session/set_mode":          true,
		"session/set_config_option": true,
		"session/cancel":            true, // a notification
	},
	configIDs:    map[string]bool{"model": true, "thought_level": true},
	configIDList: []string{"model", "thought_level"},
	modes:        map[string]bool{"plan": true, "default": true, "accept-edits": true, "auto": true},
}

// maxConfigValueBytes bounds a config option value a view may send (agy's ids are short).
const maxConfigValueBytes = 256

// acpLine is a JSON-RPC 2.0 message as the proxy writes it.
type acpLine struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   json.RawMessage `json:"error,omitempty"`
}

func acpMarshal(l acpLine) []byte {
	l.JSONRPC = "2.0"
	out, _ := json.Marshal(l)
	return out
}

func acpRespond(id, result, errv json.RawMessage) []byte {
	return acpMarshal(acpLine{ID: id, Result: result, Error: errv})
}

func acpError(id json.RawMessage, code int, msg string) []byte {
	return acpRespond(id, nil, acpErrorObject(code, msg))
}

func acpErrorObject(code int, msg string) json.RawMessage {
	e, _ := json.Marshal(map[string]any{"code": code, "message": msg})
	return e
}

func acpNotification(method string, params any) []byte {
	raw, _ := json.Marshal(params)
	return acpMarshal(acpLine{Method: method, Params: raw})
}

// maxExactKeys bounds an object acpObject reads (its keys are compared pairwise).
const maxExactKeys = 64

var errNotExact = errors.New("not an object with exact, distinct keys")

// acpObject reads raw as one JSON object with its keys matched exactly. Two keys equal except in
// letter case (a duplicate among them), more than maxExactKeys keys, anything that is not an object
// and anything after it are refused: Go's decoder matches keys case-insensitively and JSON.parse
// keeps the last duplicate, so either would let one line say two things (as parseAgentSpec
// refuses a spec key it does not know exactly).
func acpObject(raw []byte) (map[string]json.RawMessage, error) {
	dec := json.NewDecoder(bytes.NewReader(raw))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil, errNotExact
	}
	out := map[string]json.RawMessage{}
	var keys []string
	for dec.More() {
		kt, err := dec.Token()
		k, ok := kt.(string)
		if err != nil || !ok || len(keys) >= maxExactKeys {
			return nil, errNotExact
		}
		for _, o := range keys {
			if strings.EqualFold(o, k) {
				return nil, errNotExact
			}
		}
		keys = append(keys, k)
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			return nil, errNotExact
		}
		out[k] = v
	}
	if t, err := dec.Token(); err != nil || t != json.Delim('}') {
		return nil, errNotExact
	}
	if _, err := dec.Token(); err != io.EOF {
		return nil, errNotExact
	}
	return out, nil
}

// acpObjectOf is acpObject for params: absent or null is an empty object, and a key outside
// allowed is refused.
func acpObjectOf(raw json.RawMessage, allowed ...string) (map[string]json.RawMessage, bool) {
	if len(raw) == 0 || string(raw) == "null" {
		return map[string]json.RawMessage{}, true
	}
	obj, err := acpObject(raw)
	if err != nil {
		return nil, false
	}
	for k := range obj {
		if !slicesContains(allowed, k) {
			return nil, false
		}
	}
	return obj, true
}

// configValueOK: a config value is a non-empty, bounded string with no control character.
func configValueOK(v string) bool {
	if v == "" || len(v) > maxConfigValueBytes {
		return false
	}
	for _, r := range v {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func slicesContains(s []string, v string) bool {
	for _, x := range s {
		if x == v {
			return true
		}
	}
	return false
}

// jsonString reads a JSON string value (not null, not a number).
func jsonString(raw json.RawMessage) (string, bool) {
	var s string
	if len(raw) == 0 || raw[0] != '"' || json.Unmarshal(raw, &s) != nil {
		return "", false
	}
	return s, true
}

// acpExactValue reports whether raw is one JSON value in which every object, at any depth, has
// exact, distinct keys (none equal to another except in letter case) and at most maxExactKeys of
// them. What the proxy passes on as sent (a prompt's content, a view's answer to agy) must read the
// same in agy as in every view.
func acpExactValue(raw []byte) bool {
	type level struct {
		object, wantKey bool
		keys            []string
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var stack []*level
	valueDone := func() {
		if n := len(stack); n > 0 && stack[n-1].object {
			stack[n-1].wantKey = true
		}
	}
	started := false
	for {
		t, err := dec.Token()
		if err == io.EOF {
			return started && len(stack) == 0
		}
		if err != nil || (started && len(stack) == 0) {
			return false // not JSON, or a second value
		}
		started = true
		if n := len(stack); n > 0 && stack[n-1].object && stack[n-1].wantKey {
			l := stack[n-1]
			if t == json.Delim('}') {
				stack = stack[:n-1]
				valueDone()
				continue
			}
			k, ok := t.(string)
			if !ok || len(l.keys) >= maxExactKeys {
				return false
			}
			for _, o := range l.keys {
				if strings.EqualFold(o, k) {
					return false
				}
			}
			l.keys, l.wantKey = append(l.keys, k), false
			continue
		}
		switch t {
		case json.Delim('{'):
			stack = append(stack, &level{object: true, wantKey: true})
		case json.Delim('['):
			stack = append(stack, &level{})
		case json.Delim(']'):
			stack = stack[:len(stack)-1]
			valueDone()
		case json.Delim('}'):
			return false
		default:
			valueDone()
		}
	}
}

// acpIDKey is the key a JSON-RPC id is matched by: a string by its value, a number by its value (so
// `1`, `1.0` and `1e0` are one id, and never the string "1"). A number that is not an integer of at
// most 256 bits keeps its own spelling.
func acpIDKey(raw json.RawMessage) string {
	raw = bytes.TrimSpace(raw)
	if len(raw) > 0 && raw[0] == '"' {
		var s string
		if json.Unmarshal(raw, &s) != nil {
			return string(raw)
		}
		out, _ := json.Marshal(s)
		return string(out)
	}
	if f, _, err := big.ParseFloat(string(raw), 10, 256, big.ToNearestEven); err == nil && f.IsInt() && f.MantExp(nil) <= 256 {
		i, _ := f.Int(nil)
		return i.String()
	}
	return "n:" + idKey(raw)
}

// acpIn is one decoded JSON-RPC line.
type acpIn struct {
	ID        json.RawMessage // a string or a number; nil when absent or null
	HasID     bool            // the line has an id key (null included)
	Method    string
	HasMethod bool
	Params    json.RawMessage
	Result    json.RawMessage // nil when absent; `null` when present as null
	Error     json.RawMessage
}

var acpKeys = []string{"jsonrpc", "id", "method", "params", "result", "error"}

// acpDecode reads a JSON-RPC line with its keys matched exactly. It refuses a line acpObject
// refuses, any key but the six JSON-RPC keys (a `type` above all: the broker's own frames are told
// apart by it, so a line from agy carrying one could pass for one), a method that is not a non-empty
// string and an id that is neither a string, a number nor null.
func acpDecode(line []byte) (acpIn, bool) {
	obj, err := acpObject(line)
	if err != nil {
		return acpIn{}, false
	}
	for k := range obj {
		if !slicesContains(acpKeys, k) {
			return acpIn{}, false
		}
	}
	var m acpIn
	_, m.HasID = obj["id"]
	if raw, ok := obj["method"]; ok {
		s, ok := jsonString(raw)
		if !ok || s == "" {
			return acpIn{}, false
		}
		m.Method, m.HasMethod = s, true
	}
	if raw, ok := obj["id"]; ok && string(raw) != "null" {
		if c := raw[0]; c != '"' && c != '-' && (c < '0' || c > '9') {
			return acpIn{}, false
		}
		m.ID = raw
	}
	m.Params, m.Result, m.Error = obj["params"], obj["result"], obj["error"]
	return m, true
}

// lenientID is the id of a line acpDecode refused, read the way JSON.parse would (exact key, the
// last duplicate), so the view that sent it gets an answer instead of waiting for one.
func lenientID(line []byte) json.RawMessage {
	var obj map[string]json.RawMessage
	if json.Unmarshal(line, &obj) != nil {
		return nil
	}
	raw := obj["id"]
	if len(raw) == 0 || (raw[0] != '"' && raw[0] != '-' && (raw[0] < '0' || raw[0] > '9')) {
		return nil
	}
	return raw
}

func newAcpProto(spec agentSpec, dataDir string) *acpProto {
	dir := spec.Dir
	if r, err := filepath.EvalSymlinks(dir); err == nil {
		dir = r
	}
	p := &acpProto{table: acpTableFor(spec.Harness), dir: dir, dataDir: dataDir, asked: map[string]acpAsk{}, pending: map[string]acpPending{}}
	if agySessionIDRE.MatchString(spec.SessionID) { // a restore or resume: the session is known at launch
		p.session = spec.SessionID
	}
	if p.table.background {
		p.grok = newGrokState()
	}
	return p
}

func (p *acpProto) allocID() (json.RawMessage, string) {
	p.nextID++
	raw := json.RawMessage(strconv.FormatInt(p.nextID, 10))
	return raw, string(raw)
}

func emptyList(raw json.RawMessage) bool {
	s := string(bytes.TrimSpace(raw))
	return s == "" || s == "null" || s == "[]"
}

// acpRefusal is why a request is refused: the code and the message for the view.
type acpRefusal struct {
	code int
	why  string
}

func refusal(code int, why string) *acpRefusal { return &acpRefusal{code, why} }

var errParams = refusal(acpErrParams, "the params hold a key, a duplicate key or a value the cockpit never sends")

// acpSessionParams is what session/new and session/load forward: the broker's own directory and no
// MCP server, whatever the view wrote.
type acpSessionParams struct {
	SessionID  string `json:"sessionId,omitempty"`
	Cwd        string `json:"cwd"`
	McpServers []any  `json:"mcpServers"`
}

// checkSessionParams reads a session/new or session/load. It refuses MCP servers or extra
// directories (each a program agy would start, or a place it would work in) and a directory other
// than the one the broker was started in, and returns the session id a load names.
func (p *acpProto) checkSessionParams(method string, raw json.RawMessage) (string, *acpRefusal) {
	allowed := []string{"cwd", "mcpServers", "additionalDirectories"}
	if method == "session/load" {
		allowed = append(allowed, "sessionId")
	}
	obj, ok := acpObjectOf(raw, allowed...)
	if !ok {
		return "", errParams
	}
	cwd, ok := jsonString(obj["cwd"])
	if !ok {
		return "", refusal(acpErrSession, "the session request names no directory")
	}
	session := ""
	if method == "session/load" {
		if session, ok = jsonString(obj["sessionId"]); !ok {
			return "", refusal(acpErrSession, "the load names no session")
		}
	}
	if !emptyList(obj["mcpServers"]) || !emptyList(obj["additionalDirectories"]) {
		return "", refusal(acpErrSession, "the cockpit passes no MCP servers and no extra directories")
	}
	if !filepath.IsAbs(cwd) || filepath.Clean(cwd) != cwd {
		return "", refusal(acpErrSession, "the session directory is not a clean absolute path")
	}
	if r, err := filepath.EvalSymlinks(cwd); err == nil {
		cwd = r
	}
	if cwd != p.dir {
		return "", refusal(acpErrSession, "the session directory is not the directory this broker was started in")
	}
	return session, nil
}

// truthy is a capability value that turns the capability on.
func truthy(raw json.RawMessage) bool {
	s := string(bytes.TrimSpace(raw))
	return s != "" && s != "null" && s != "false"
}

// acpInitParams is what initialize forwards.
type acpInitParams struct {
	ProtocolVersion    int64         `json:"protocolVersion"`
	ClientCapabilities acpClientCaps `json:"clientCapabilities"`
	ClientInfo         *acpImpl      `json:"clientInfo,omitempty"`
}

type acpClientCaps struct {
	Elicitation *acpElicitation `json:"elicitation,omitempty"`
}

type acpElicitation struct {
	Form struct{} `json:"form"`
}

type acpImpl struct {
	Name    string `json:"name"`
	Title   string `json:"title,omitempty"`
	Version string `json:"version"`
}

var errCapability = refusal(acpErrCapability, "the cockpit offers agy no file system, terminal or terminal sign-in, and only form questions")

// capabilityRefusal is errCapability in the harness's own words: grok is offered no capability at all.
func (t *acpTable) capabilityRefusal() *acpRefusal {
	if !t.noForms {
		return errCapability
	}
	return refusal(acpErrCapability, "the cockpit offers "+t.label()+" no file system, terminal, terminal sign-in or questions")
}

// checkInitialize is checkInitializeFor agy's row (agy's own checks, as before the tables).
func checkInitialize(raw json.RawMessage) ([]byte, *acpRefusal) {
	return checkInitializeFor(acpAgyTable, raw)
}

// checkInitializeFor reads an initialize and builds what is forwarded. It refuses one that offers
// the harness the client's file system, a terminal, a sign-in in a terminal, or any capability but
// form questions (none at all for a noForms row): the cockpit offers none of them, so the harness
// keeps file and command work to itself and never asks a view (which may be on another machine) to
// read or run anything.
func checkInitializeFor(t *acpTable, raw json.RawMessage) ([]byte, *acpRefusal) {
	errCapability := t.capabilityRefusal()
	obj, ok := acpObjectOf(raw, "protocolVersion", "clientCapabilities", "clientInfo")
	if !ok {
		return nil, errParams
	}
	var out acpInitParams
	if pv, ok := obj["protocolVersion"]; !ok || json.Unmarshal(pv, &out.ProtocolVersion) != nil {
		return nil, errParams
	}
	caps, ok := acpObjectOf(obj["clientCapabilities"], "fs", "terminal", "elicitation", "_meta")
	if !ok {
		return nil, errCapability
	}
	if fs := caps["fs"]; truthy(fs) {
		f, ok := acpObjectOf(fs, "readTextFile", "writeTextFile")
		if !ok || truthy(f["readTextFile"]) || truthy(f["writeTextFile"]) {
			return nil, errCapability
		}
	}
	if truthy(caps["terminal"]) {
		return nil, errCapability
	}
	if meta := caps["_meta"]; truthy(meta) {
		if m, ok := acpObjectOf(meta); !ok || len(m) > 0 {
			return nil, errCapability
		}
	}
	if el := caps["elicitation"]; truthy(el) {
		if t.noForms {
			return nil, errCapability
		}
		e, ok := acpObjectOf(el, "form")
		if !ok {
			return nil, errCapability
		}
		if form, ok := e["form"]; ok && truthy(form) {
			if _, ok := acpObjectOf(form); !ok || form[0] != '{' { // an empty object: no key is allowed
				return nil, errCapability
			}
			out.ClientCapabilities.Elicitation = &acpElicitation{}
		}
	}
	if ci := obj["clientInfo"]; truthy(ci) {
		info, ok := acpObjectOf(ci, "name", "title", "version")
		if !ok {
			return nil, errParams
		}
		out.ClientInfo = &acpImpl{}
		for k, dst := range map[string]*string{"name": &out.ClientInfo.Name, "title": &out.ClientInfo.Title, "version": &out.ClientInfo.Version} {
			if v, present := info[k]; present {
				s, ok := jsonString(v)
				if !ok || len(s) > 256 {
					return nil, errParams
				}
				*dst = s
			}
		}
	}
	fwd, _ := json.Marshal(out)
	return fwd, nil
}

// maxRingPromptField bounds a naming field (mimeType, uri, name) a non-text block keeps in the ring.
const maxRingPromptField = 1024

// acpRingPrompt is a prompt's content as its "prompt started" frame records it: a text block as
// sent, any other block reduced to its type and its short naming fields (an image's mimeType, a
// resource link's uri and name), never its data, and anything that is not an object as {}. agy
// still gets the content as sent; the frame is what every view replays from the ring, and a
// message's images (up to 5 MiB, nearly 7 MiB of base64) would push the conversation out of it.
// The content was checked by acpExactValue already.
func acpRingPrompt(content json.RawMessage) json.RawMessage {
	var blocks []json.RawMessage
	if json.Unmarshal(content, &blocks) != nil {
		return content
	}
	out := make([]json.RawMessage, 0, len(blocks))
	for _, raw := range blocks {
		obj, err := acpObject(raw)
		if err != nil {
			out = append(out, json.RawMessage(`{}`))
			continue
		}
		if t, _ := jsonString(obj["type"]); t == "text" {
			out = append(out, raw)
			continue
		}
		kept := map[string]json.RawMessage{}
		for _, k := range []string{"type", "mimeType", "uri", "name"} {
			if s, ok := jsonString(obj[k]); ok && len(s) <= maxRingPromptField {
				kept[k] = obj[k]
			}
		}
		b, _ := json.Marshal(kept)
		out = append(out, b)
	}
	b, _ := json.Marshal(out)
	return b
}

// boundSessionLocked reads the sessionId of a request that acts on the session: it must name the
// session this broker holds, and one must be bound. Holds p.mu.
func (p *acpProto) boundSessionLocked(obj map[string]json.RawMessage) *acpRefusal {
	s, ok := jsonString(obj["sessionId"])
	switch {
	case p.session == "":
		return refusal(acpErrSession, "this broker holds no session yet")
	case !ok || s != p.session:
		return refusal(acpErrSession, "this broker holds another session")
	}
	return nil
}

// fromClient decides what a whole line from a view becomes: forward is the line for agy's stdin
// (nil: none), replies are direct lines for this view. The caller guarantees room for the forward
// line, so a frame appended here is never left without the request it records.
func (p *acpProto) fromClient(attach uint64, line []byte, ring *frameRing) (forward []byte, replies []directMsg) {
	m, ok := acpDecode(bytes.TrimRight(line, "\r\n"))
	p.mu.Lock()
	defer p.mu.Unlock()
	reply := func(l []byte) {
		replies = append(replies, directMsg{attach: attach, after: ring.nextSeq() - 1, line: l})
	}
	if !ok {
		if id := lenientID(line); id != nil {
			reply(acpError(id, acpErrParams, "the message is not JSON-RPC with exact, distinct keys"))
		}
		return nil, replies
	}
	if p.gone {
		if m.HasMethod && m.ID != nil {
			reply(acpError(m.ID, acpErrHelper, p.table.label()+" exited"))
		}
		return nil, replies // a notification or an answer: there is no agy to take it
	}
	switch {
	case m.HasMethod && m.ID != nil:
		fwd, answer, r := p.requestLocked(attach, m, ring)
		switch {
		case r != nil:
			reply(acpError(m.ID, r.code, r.why))
		case answer != nil:
			reply(answer)
		}
		return fwd, replies
	case m.Method == "session/cancel" && p.table.forwarded[m.Method]:
		if p.table.cancelMeta {
			cancel := p.grokCancelLocked(m.Params)
			if cancel != nil {
				p.grokCancelSentLocked(ring)
			}
			return cancel, nil
		}
		obj, ok := acpObjectOf(m.Params, "sessionId")
		if !ok || p.boundSessionLocked(obj) != nil {
			return nil, nil // a notification: nothing to answer
		}
		params, _ := json.Marshal(map[string]string{"sessionId": p.session})
		return append(acpMarshal(acpLine{Method: m.Method, Params: params}), '\n'), nil
	case m.HasMethod:
		return nil, nil // a notification the adapter never sends
	case m.ID != nil:
		// An answer to one of agy's requests, by the view it was shown to when raised outside a
		// prompt, with exactly one of result and error and exact keys throughout. Anything else (a
		// stale or invented id, another view) is dropped and the request still waits.
		key := acpIDKey(m.ID)
		pr, ok := p.pending[key]
		outcome := m.Result
		if outcome == nil {
			outcome = m.Error
		}
		if !ok || (m.Result == nil) == (m.Error == nil) || (pr.outside && pr.shownTo != attach) || !acpExactValue(outcome) {
			return nil, nil
		}
		if p.grok != nil && !p.grokAnswerAllowedLocked(pr, m.Result) {
			return nil, nil // an option outside the approval rule: never sent, the request still waits
		}
		p.dropPending(key)
		if !pr.outside { // every view that saw it in the ring learns it is settled
			_, _ = ring.append(acpNotification(acpRequestAnswered, map[string]any{"id": pr.id, "attach": attach}))
		}
		return append(acpMarshal(acpLine{ID: pr.id, Result: m.Result, Error: m.Error}), '\n'), nil
	}
	return nil, nil
}

// requestLocked checks a request from a view and returns the line for agy, the proxy's own answer
// (a cached initialize), why it is refused, or none of them (an initialize that waits for the one
// in flight). Holds p.mu.
func (p *acpProto) requestLocked(attach uint64, m acpIn, ring *frameRing) (fwd, answer []byte, refused *acpRefusal) {
	if !p.table.forwarded[m.Method] || m.Method == "session/cancel" {
		return nil, nil, refusal(acpErrNotForwarded, "the helper does not forward this method")
	}
	var params []byte
	var loadSession string
	var promptContent json.RawMessage
	switch m.Method {
	case "initialize":
		fwd, r := checkInitializeFor(p.table, m.Params)
		if r != nil {
			return nil, nil, r
		}
		switch {
		case p.initResult != nil:
			return nil, acpRespond(m.ID, p.initResult, nil), nil
		case p.initInFlight && len(p.initWaiters) >= maxPending:
			return nil, nil, refusal(acpErrHelper, "too many views are waiting for initialize")
		case p.initInFlight:
			p.initWaiters = append(p.initWaiters, asker{attach, m.ID})
			return nil, nil, nil
		}
		params = fwd
	case "session/new", "session/load":
		s, r := p.checkSessionParams(m.Method, m.Params)
		if r != nil {
			return nil, nil, r
		}
		if m.Method == "session/new" {
			if p.session != "" || p.newInFlight || p.loadInFlight {
				return nil, nil, refusal(acpErrSession, "this broker already holds a session")
			}
			params, _ = json.Marshal(acpSessionParams{Cwd: p.dir, McpServers: []any{}})
			break
		}
		switch {
		case len(p.prompts) > 0 || p.grokTurnLocked():
			return nil, nil, refusal(acpErrBusy, "a prompt is running: session/load would cancel it")
		case p.loadInFlight || p.newInFlight:
			return nil, nil, refusal(acpErrBusy, "a session request is already in flight")
		case p.session == "" || s != p.session:
			return nil, nil, refusal(acpErrSession, "this broker holds another session")
		}
		loadSession = p.session
		params, _ = json.Marshal(acpSessionParams{SessionID: p.session, Cwd: p.dir, McpServers: []any{}})
	case "session/prompt":
		obj, ok := acpObjectOf(m.Params, "sessionId", "prompt")
		if !ok {
			return nil, nil, errParams
		}
		if r := p.boundSessionLocked(obj); r != nil {
			return nil, nil, r
		}
		promptContent = obj["prompt"]
		if len(promptContent) == 0 || promptContent[0] != '[' || !acpExactValue(promptContent) {
			return nil, nil, errParams
		}
		params, _ = json.Marshal(struct {
			SessionID string          `json:"sessionId"`
			Prompt    json.RawMessage `json:"prompt"`
		}{p.session, promptContent})
	case "session/set_mode":
		obj, ok := acpObjectOf(m.Params, "sessionId", "modeId")
		if !ok {
			return nil, nil, errParams
		}
		if r := p.boundSessionLocked(obj); r != nil {
			return nil, nil, r
		}
		mode, ok := jsonString(obj["modeId"])
		if !ok || !p.table.modes[mode] {
			return nil, nil, refusal(acpErrParams, "the cockpit does not offer this mode")
		}
		params, _ = json.Marshal(map[string]string{"sessionId": p.session, "modeId": mode})
	case "session/set_config_option":
		obj, ok := acpObjectOf(m.Params, "sessionId", "configId", "value")
		if !ok {
			return nil, nil, errParams
		}
		if r := p.boundSessionLocked(obj); r != nil {
			return nil, nil, r
		}
		id, ok := jsonString(obj["configId"])
		if !ok || !p.table.configIDs[id] {
			return nil, nil, refusal(acpErrParams, "the cockpit does not set this option")
		}
		value, ok := jsonString(obj["value"])
		if !ok || !configValueOK(value) {
			return nil, nil, errParams
		}
		params, _ = json.Marshal(map[string]string{"sessionId": p.session, "configId": id, "value": value})
	default:
		// A harness's own request (grok's `_x.ai/` extensions): only a name of the row's
		// extensions, with exactly its keys, the bound session rebuilt.
		keys, ok := p.table.extensions[m.Method]
		if !ok {
			return nil, nil, refusal(acpErrNotForwarded, "the helper does not forward this method")
		}
		built, r := p.extensionParamsLocked(m.Method, keys, m.Params)
		if r != nil {
			return nil, nil, r
		}
		params = built
	}
	if len(p.asked) >= maxAsked {
		return nil, nil, refusal(acpErrHelper, "too many requests are waiting for an answer")
	}
	bid, key := p.allocID()
	ask := acpAsk{attach: attach, id: append(json.RawMessage(nil), m.ID...), method: m.Method}
	switch m.Method {
	case "initialize":
		p.initInFlight, p.initID = true, key
		p.initWaiters = []asker{{attach, ask.id}}
	case "session/new":
		p.newInFlight = true
	case "session/load":
		p.loadInFlight = true
		ask.session = loadSession
		_, _ = ring.append(acpNotification(acpLoadStarted, map[string]any{"sessionId": loadSession, "attach": attach, "id": ask.id}))
	case "session/prompt":
		ask.session = p.session
		frame := map[string]any{"sessionId": p.session, "attach": attach, "id": ask.id}
		if rec := acpRingPrompt(promptContent); len(rec) <= maxFrameBytes {
			frame["prompt"] = rec
		} else {
			frame["truncated"] = true
		}
		seq, _ := ring.append(acpNotification(acpPromptStarted, frame))
		p.prompts = append(p.prompts, acpPrompt{key: key, attach: attach, id: ask.id, session: p.session, seq: seq})
	}
	p.asked[key] = ask
	return append(acpMarshal(acpLine{ID: bid, Method: m.Method, Params: params}), '\n'), nil, nil
}

// fromServer handles one line agy wrote: it appends to the ring whatever every view may replay,
// and returns the direct lines for views (answers, a request raised outside a prompt) and the lines
// the proxy itself writes back to agy (a declined request). current is the attached view, 0 if none.
func (p *acpProto) fromServer(line []byte, ring *frameRing, current uint64) (directs []directMsg, toServer [][]byte) {
	m, ok := acpDecode(line)
	if !ok {
		_, _ = ring.append(p.badLine()) // never the line itself: a view would read it another way
		return nil, nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	switch {
	case m.HasMethod && m.ID != nil:
		key := acpIDKey(m.ID)
		if strings.HasPrefix(m.Method, acpCockpitPrefix) {
			return nil, [][]byte{append(acpError(m.ID, acpErrNotForwarded, "method not found"), '\n')}
		}
		if p.table.agentRequests != nil && !p.table.agentRequests[m.Method] {
			// A request no view answers (an unknown `_x.ai/` request, a plan request): answered at
			// once, so a turn never hangs on it.
			return nil, [][]byte{acpDecline(m.Method, m.ID)}
		}
		_, dup := p.pending[key]
		child := ""
		if p.grok != nil {
			var decline bool
			if child, decline = p.grokRequestSessionLocked(m.Params); decline {
				return nil, [][]byte{acpDecline(m.Method, m.ID)}
			}
		}
		if len(p.prompts) > 0 || child != "" {
			if !dup && len(p.pending) >= maxPending { // it could never be replayed: declined, not left waiting
				return nil, [][]byte{acpDecline(m.Method, m.ID)}
			}
			seq, _ := ring.append(line)
			if seq != 0 && !dup {
				p.addPending(key, acpPending{seq: seq, line: append([]byte(nil), line...), id: m.ID, method: m.Method, child: child, options: p.grokOptionsLocked(m.Method, m.Params)})
			}
			return nil, nil
		}
		// Raised while no prompt is open: only the view attached now is shown it.
		if current == 0 || dup || len(p.pending) >= maxPending {
			return nil, [][]byte{acpDecline(m.Method, m.ID)}
		}
		p.addPending(key, acpPending{line: append([]byte(nil), line...), id: m.ID, method: m.Method, outside: true, shownTo: current, options: p.grokOptionsLocked(m.Method, m.Params)})
		return []directMsg{{attach: current, after: ring.nextSeq() - 1, line: append([]byte(nil), line...)}}, nil
	case m.HasMethod:
		if strings.HasPrefix(m.Method, acpCockpitPrefix) {
			return nil, nil // a frame only the proxy may write
		}
		if p.grok != nil {
			return p.grokNotificationLocked(m.Method, m.Params, line, ring, current)
		}
		if m.Method == "session/update" {
			p.trackUpdateLocked(m.Params)
		}
		_, _ = ring.append(line)
		return nil, nil
	case m.ID != nil:
		directs := p.answerLocked(acpIDKey(m.ID), m.Result, m.Error, ring)
		out := p.outbox
		p.outbox = nil
		return directs, out
	case m.HasID && (m.Result == nil) != (m.Error == nil):
		// An answer with a null id (agy could not read a line), rebuilt: only its outcome is kept.
		_, _ = ring.append(acpRespond(json.RawMessage("null"), m.Result, m.Error))
		return nil, nil
	}
	_, _ = ring.append(p.badLine()) // neither a message nor an answer: nothing a view may read
	return nil, nil
}

// badLine is acpBadLine in the harness's own name.
func (p *acpProto) badLine() []byte {
	if p.table.label() == "agy" {
		return acpBadLine
	}
	b, _ := json.Marshal(map[string]string{"type": "broker_error", "error": p.table.label() + " wrote a line that is not a JSON-RPC message"})
	return b
}

// trackUpdateLocked keeps the session-ready payload current with agy's mode and config-option
// updates for the bound session, so the state line never reports a mode agy has left. Holds p.mu.
func (p *acpProto) trackUpdateLocked(params json.RawMessage) {
	// A fast skip for the many updates that are neither; one with a JSON escape is read in full,
	// since agy may spell the names with escapes.
	if p.ready == nil || (!bytes.Contains(params, []byte("current_mode_update")) && !bytes.Contains(params, []byte("config_option_update")) && !bytes.Contains(params, []byte(`\u`))) {
		return
	}
	obj, err := acpObject(params)
	if err != nil {
		return
	}
	if s, ok := jsonString(obj["sessionId"]); !ok || s != p.session {
		return
	}
	u, err := acpObject(obj["update"])
	if err != nil {
		return
	}
	kind, _ := jsonString(u["sessionUpdate"])
	switch kind {
	case "current_mode_update":
		mode, ok := jsonString(u["currentModeId"])
		if !ok {
			return
		}
		modes := map[string]json.RawMessage{}
		if raw, ok := p.ready["modes"]; ok {
			if m, err := acpObject(raw); err == nil {
				modes = m
			}
		}
		modes["currentModeId"], _ = json.Marshal(mode)
		p.ready["modes"], _ = json.Marshal(modes)
		p.setConfigModeLocked(mode)
	case "config_option_update":
		p.takeConfigLocked(u["configOptions"])
	}
}

// takeConfigLocked records agy's whole configOptions list (an update or a config answer) as the
// state's, and the mode it holds as the state's current mode: agy changes its mode through the
// config option without a current_mode_update (P, fake), and the two must never disagree in the
// state, or a view would read the older one as a mode agy switched to. Holds p.mu.
func (p *acpProto) takeConfigLocked(raw json.RawMessage) {
	if len(raw) == 0 || raw[0] != '[' {
		return
	}
	p.ready["configOptions"] = append(json.RawMessage(nil), raw...)
	var opts []map[string]json.RawMessage
	if json.Unmarshal(raw, &opts) != nil {
		return
	}
	for _, o := range opts {
		if id, _ := jsonString(o["id"]); id != "mode" {
			continue
		}
		mode, ok := jsonString(o["currentValue"])
		if !ok {
			return
		}
		modes := map[string]json.RawMessage{}
		if r, ok := p.ready["modes"]; ok {
			if m, err := acpObject(r); err == nil {
				modes = m
			}
		}
		modes["currentModeId"], _ = json.Marshal(mode)
		p.ready["modes"], _ = json.Marshal(modes)
		return
	}
}

// setConfigModeLocked sets the mode option's currentValue in the state's configOptions to the mode
// a current_mode_update reported (the other half of takeConfigLocked). A list it cannot read is
// left as it is. Holds p.mu.
func (p *acpProto) setConfigModeLocked(mode string) {
	raw, ok := p.ready["configOptions"]
	if !ok || len(raw) == 0 || raw[0] != '[' {
		return
	}
	var opts []map[string]json.RawMessage
	if json.Unmarshal(raw, &opts) != nil {
		return
	}
	for _, o := range opts {
		if id, _ := jsonString(o["id"]); id == "mode" {
			o["currentValue"], _ = json.Marshal(mode)
			if out, err := json.Marshal(opts); err == nil {
				p.ready["configOptions"] = out
			}
			return
		}
	}
}

// answerLocked takes agy's answer to request key: the bookkeeping and ring frames of the session
// state, then the answer for the view that asked. Holds p.mu.
func (p *acpProto) answerLocked(key string, result, errv json.RawMessage, ring *frameRing) []directMsg {
	who, ok := p.asked[key]
	if !ok {
		return nil
	}
	delete(p.asked, key)
	failed := errv != nil || result == nil
	if p.grok != nil {
		p.grokAnswerLocked(key, who, result, failed, ring)
		if who.own {
			return nil
		}
	}
	switch who.method {
	case "initialize":
		if key == p.initID && p.initInFlight {
			p.initInFlight, p.initID = false, ""
			waiters := p.initWaiters
			p.initWaiters = nil
			if !failed {
				p.initResult = append(json.RawMessage(nil), result...)
			}
			after := ring.nextSeq() - 1
			out := make([]directMsg, 0, len(waiters))
			for _, w := range waiters {
				out = append(out, directMsg{attach: w.attach, after: after, line: acpRespond(w.id, result, errv)})
			}
			return out
		}
	case "session/new":
		p.newInFlight = false
		if !failed {
			sid := ""
			if r, err := acpObject(result); err == nil {
				sid, _ = jsonString(r["sessionId"])
			}
			if !agySessionIDRE.MatchString(sid) {
				// The cockpit accepts only the UUID form (agy's, grok's); the view is told, and nothing is bound.
				return []directMsg{{attach: who.attach, after: ring.nextSeq() - 1, line: acpError(who.id, acpErrSession, p.table.label()+" answered with a session id the cockpit does not accept")}}
			}
			p.session = sid
			p.readyLocked(sid, who, result, ring)
		}
	case "session/load":
		p.loadInFlight = false
		if failed {
			frame := map[string]any{"sessionId": who.session, "attach": who.attach, "id": who.id, "error": errv}
			if errv == nil {
				frame["error"] = acpErrorObject(-32603, "the load ended with no result")
			}
			_, _ = ring.append(acpNotification(acpLoadFailed, frame))
		} else {
			p.readyLocked(who.session, who, result, ring)
			if p.grok != nil {
				p.grokTrueUpLocked() // what the load replayed is not what runs: grok's own lists say
			}
		}
	case "session/set_config_option":
		// agy answers the whole config (P): the state line reports it, as a config_option_update does.
		if !failed && p.ready != nil {
			if r, err := acpObject(result); err == nil {
				p.takeConfigLocked(r["configOptions"])
			}
		}
	case "session/prompt":
		for i, pr := range p.prompts {
			if pr.key == key {
				p.prompts = append(p.prompts[:i], p.prompts[i+1:]...)
				break
			}
		}
		frame := map[string]any{"sessionId": who.session, "attach": who.attach, "id": who.id}
		reason := ""
		if r, err := acpObject(result); err == nil {
			reason, _ = jsonString(r["stopReason"])
		}
		switch {
		case errv != nil:
			frame["error"] = errv
		case reason != "":
			frame["stopReason"] = reason
		default:
			frame["error"] = acpErrorObject(-32603, "the prompt ended with no stop reason")
		}
		_, _ = ring.append(acpNotification(acpPromptEnded, frame))
		if len(p.prompts) == 0 { // the turn is over: what agy asked during it is settled with it
			for _, k := range append([]string(nil), p.pendingKeys...) {
				// grok: a request of a subagent still running belongs to that subagent's run, not to
				// the turn that ended; it waits until the subagent ends.
				if r := p.pending[k]; !r.outside && !(r.child != "" && p.grok.childRunning(r.child)) {
					p.dropPending(k)
				}
			}
		}
	}
	return []directMsg{{attach: who.attach, after: ring.nextSeq() - 1, line: acpRespond(who.id, result, errv)}}
}

// readyLocked records and appends the session-ready frame. Holds p.mu.
func (p *acpProto) readyLocked(session string, who acpAsk, result json.RawMessage, ring *frameRing) {
	p.ready = map[string]json.RawMessage{}
	for k, v := range map[string]any{"sessionId": session, "method": who.method, "attach": who.attach, "id": who.id} {
		p.ready[k], _ = json.Marshal(v)
	}
	if r, err := acpObject(result); err == nil {
		for _, k := range []string{"models", "modes", "configOptions"} {
			if v := r[k]; len(v) > 0 {
				p.ready[k] = v
			}
		}
	}
	_, _ = ring.append(acpNotification(acpSessionReady, p.ready))
}

// agyExited ends, as the proxy, every request still waiting for agy's answer once agy has exited
// (its output read): each open prompt gets its "prompt ended" frame and a load its "load failed"
// frame with error -32013, the askers attached now get that error, and agy's own requests are
// forgotten. Nothing is open afterwards, so the open-prompt bound no longer holds the broker.
func (p *acpProto) agyExited(ring *frameRing) []directMsg {
	p.mu.Lock()
	defer p.mu.Unlock()
	keys := make([]string, 0, len(p.asked))
	for k := range p.asked {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		if len(keys[i]) != len(keys[j]) {
			return len(keys[i]) < len(keys[j])
		}
		return keys[i] < keys[j]
	})
	p.gone = true
	if p.grok != nil {
		p.grok.exited()
	}
	e := acpErrorObject(acpErrHelper, p.table.label()+" exited")
	var out []directMsg
	for _, k := range keys {
		out = append(out, p.answerLocked(k, nil, e, ring)...)
	}
	p.pending, p.pendingKeys = map[string]acpPending{}, nil
	return out
}

// acpDecline is the proxy's own answer to a request of agy's that no view will answer: cancelled,
// the safe direction.
func acpDecline(method string, id json.RawMessage) []byte {
	switch method {
	case "session/request_permission":
		return append(acpRespond(id, json.RawMessage(`{"outcome":{"outcome":"cancelled"}}`), nil), '\n')
	case "elicitation/create":
		return append(acpRespond(id, json.RawMessage(`{"action":"cancel"}`), nil), '\n')
	}
	return append(acpError(id, acpErrNotForwarded, "method not found"), '\n')
}

func (p *acpProto) addPending(key string, r acpPending) {
	p.pending[key] = r
	p.pendingKeys = append(p.pendingKeys, key)
}

// dropPending forgets a request that was answered or settled. Holds p.mu.
func (p *acpProto) dropPending(key string) {
	if _, ok := p.pending[key]; !ok {
		return
	}
	delete(p.pending, key)
	for i, k := range p.pendingKeys {
		if k == key {
			p.pendingKeys = append(p.pendingKeys[:i], p.pendingKeys[i+1:]...)
			break
		}
	}
}

// replay returns agy's requests raised during a prompt that are still unanswered, were appended
// after seq lo up to and including hi, and that a view reading on from hi+1 will not receive from
// the ring. A request raised outside a prompt is never replayed.
func (p *acpProto) replay(attach, lo, hi uint64) []directMsg {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []directMsg
	for _, k := range p.pendingKeys {
		if r := p.pending[k]; !r.outside && r.seq > lo && r.seq <= hi {
			out = append(out, directMsg{attach: attach, after: hi, line: r.line})
		}
	}
	return out
}

// stateLine is the acpSessionState line for one view: the open prompts, agy's requests raised
// during them and still waiting (`pending`), the session-ready payload as agy's updates have kept
// it, whether a session request is in flight, and the ring position all of it is current at
// (asOf). It holds only that state: a `_cockpit/*` frame up to asOf is reflected in it, but agy's own
// frames (its updates, its requests) are not, so a view still applies those, and shows a request up
// to asOf only while `pending` lists its id.
func (p *acpProto) stateLine(attach uint64, ring *frameRing) []byte {
	p.mu.Lock()
	defer p.mu.Unlock()
	prompts := make([]map[string]any, 0, len(p.prompts))
	for _, pr := range p.prompts {
		prompts = append(prompts, map[string]any{"attach": pr.attach, "id": pr.id, "sessionId": pr.session, "seq": pr.seq})
	}
	pending := make([]map[string]any, 0, len(p.pendingKeys))
	for _, k := range p.pendingKeys {
		if r := p.pending[k]; !r.outside {
			e := map[string]any{"id": r.id, "method": r.method, "seq": r.seq}
			if r.child != "" { // grok: a running subagent's request says whose it is
				e["child"] = r.child
			}
			pending = append(pending, e)
		}
	}
	params := map[string]any{
		"attach":       attach,
		"asOf":         ring.nextSeq() - 1,
		"sessionId":    p.session,
		"prompts":      prompts,
		"pending":      pending,
		"loadInFlight": p.loadInFlight,
		"newInFlight":  p.newInFlight,
		"ready":        json.RawMessage("null"),
		"configIds":    p.table.configIDList,
	}
	if p.ready != nil {
		params["ready"] = p.ready
	}
	if p.dataDir != "" {
		params["dataDir"] = p.dataDir
	}
	if p.grok != nil {
		p.grokStateLocked(params)
	}
	return acpNotification(acpSessionState, params)
}

// detached declines every request raised outside a prompt that was handed to this view and is still
// unanswered: nobody else was shown it.
func (p *acpProto) detached(attach uint64) [][]byte {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out [][]byte
	for _, k := range append([]string(nil), p.pendingKeys...) {
		if r := p.pending[k]; r.outside && r.shownTo == attach {
			out = append(out, acpDecline(r.method, r.id))
			p.dropPending(k)
		}
	}
	return out
}

// promptOpen reports whether a session/prompt is waiting for agy's answer.
func (p *acpProto) promptOpen() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.prompts) > 0
}

// stopPending reports whether a stop still waits for the proxy's cancel: an open prompt, and for
// grok Stop all's kill not yet answered.
func (p *acpProto) stopPending() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.prompts) > 0 || (p.grok != nil && p.grok.killKey != "" && !p.gone)
}

// busy reports whether the harness is working although it may write nothing: an open prompt, and for
// grok a turn it started by itself or background work it reported running. The broker's idle rule
// counts it as activity, up to its own bound.
func (p *acpProto) busy() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.prompts) > 0 || (p.grok != nil && !p.gone && p.grok.busy())
}

// cancelLines are the session/cancel notifications for every session with an open prompt (agy); for
// grok, Stop all whatever is open (grokStopAllLocked).
func (p *acpProto) cancelLines() [][]byte {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.grok != nil {
		return p.grokStopAllLocked()
	}
	seen := map[string]bool{}
	var out [][]byte
	for _, pr := range p.prompts {
		if pr.session == "" || seen[pr.session] {
			continue
		}
		seen[pr.session] = true
		out = append(out, append(acpNotification("session/cancel", map[string]any{"sessionId": pr.session}), '\n'))
	}
	return out
}

// boundSession is the session this broker holds ("" until it is known).
func (p *acpProto) boundSession() string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.session
}

// acpTailIDRE finds the id of a line whose `"id"` is its last member, as agy writes every line:
// the value right before the object's closing brace. Inside a string a quote is escaped, so the
// pattern cannot match a member of a string, and a nested object ends with a second brace.
var acpTailIDRE = regexp.MustCompile(`,\s*"id"\s*:\s*(-?[0-9]+|"(?:[^"\\]|\\.)*")\s*\}\s*$`)

// failOversize settles a line agy wrote that was too large to keep, from its start (prefix) and its
// end (tail): an answer this broker waits on ends with error -32013 for the view that asked; a
// request of agy's is declined back to agy (toServer), so neither side waits for a line that never
// arrives. A line with no readable id reports nothing (the caller appends a "frame too large" frame).
func (p *acpProto) failOversize(prefix, tail []byte, ring *frameRing) (directs []directMsg, toServer [][]byte) {
	var id json.RawMessage
	method, isRequest, isAnswer := "", false, false
	dec := json.NewDecoder(bytes.NewReader(prefix))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil, nil
	}
	for dec.More() {
		kt, err := dec.Token()
		key, _ := kt.(string)
		if err != nil || key == "" {
			break
		}
		switch key { // what the line is, known from its key even when the value was cut off
		case "method", "params":
			isRequest = true
		case "result", "error":
			isAnswer = true
		}
		var v json.RawMessage
		if dec.Decode(&v) != nil {
			break // the rest was cut off
		}
		switch key {
		case "method":
			method, _ = jsonString(v)
		case "id":
			id = v
		}
	}
	if len(id) == 0 {
		if sub := acpTailIDRE.FindSubmatch(tail); sub != nil {
			id = append(json.RawMessage(nil), sub[1]...)
		}
	}
	if len(id) == 0 || string(id) == "null" {
		return nil, nil
	}
	switch {
	case isRequest:
		return nil, [][]byte{acpDecline(method, id)}
	case !isAnswer: // its start shows neither: it is not taken for the answer to a request of ours
		return nil, nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.answerLocked(acpIDKey(id), nil, acpErrorObject(acpErrHelper, "the response was too large"), ring), nil
}
