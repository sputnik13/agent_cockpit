package main

import (
	"bytes"
	"encoding/json"
	"strconv"
	"sync"
)

// codexProto is what a broker needs to know of Codex's JSON-RPC (newline-delimited, no
// "jsonrpc" field) so a SECOND client can attach to a running app-server. Everything else
// passes through unchanged (proposal H13):
//
//   - the server accepts one `initialize`: the first client's goes through, its result is
//     cached, and every later `initialize` is answered from the cache; `initialized` is
//     forwarded once;
//   - clients choose their own request ids, so two clients can both send id 1: the broker
//     rewrites a client request's id to its own and restores it on the response, which
//     goes only to the attach that asked (a response is never replayed to another client);
//   - a server request (an approval) waits for its answer, so it is kept until a client
//     answers it and replayed to a client that attaches after it was first delivered.
//
// Lock order: broker.mu, then codexProto.mu, then the frame ring's. Nothing here takes
// broker.mu.
type codexProto struct {
	mu     sync.Mutex
	nextID int64

	asked map[string]asker // broker request id -> who asked

	initResult   json.RawMessage // the cached result of the one initialize
	initInFlight bool
	initID       string // the broker id of the initialize in flight
	initWaiters  []asker

	initializedSent bool

	pending     map[string]pendingRequest // server request id -> the request, until answered
	pendingKeys []string                  // arrival order
}

type asker struct {
	attach uint64
	id     json.RawMessage // the client's own id, restored on the response
}

type pendingRequest struct {
	seq  uint64
	line []byte
}

// directMsg is a line for one attach that is not a replayable frame. after is the ring
// position it was produced at: it is written after frame `after` and before the next.
type directMsg struct {
	attach uint64
	after  uint64
	line   []byte
}

const (
	maxAsked   = 4096
	maxPending = 256
)

func newCodexProto() *codexProto {
	return &codexProto{asked: map[string]asker{}, pending: map[string]pendingRequest{}}
}

type rpcLine struct {
	ID     json.RawMessage `json:"id,omitempty"`
	Method string          `json:"method,omitempty"`
	Params json.RawMessage `json:"params,omitempty"`
	Result json.RawMessage `json:"result,omitempty"`
	Error  json.RawMessage `json:"error,omitempty"`
}

func (m rpcLine) hasID() bool { return len(m.ID) > 0 && string(m.ID) != "null" }

func idKey(raw json.RawMessage) string {
	var b bytes.Buffer
	if json.Compact(&b, raw) != nil {
		return string(raw)
	}
	return b.String()
}

func respond(id, result, errv json.RawMessage) []byte {
	out, _ := json.Marshal(rpcLine{ID: id, Result: result, Error: errv})
	return out
}

func rpcError(id json.RawMessage, msg string) []byte {
	e, _ := json.Marshal(map[string]any{"code": -32000, "message": msg})
	return respond(id, nil, e)
}

func (p *codexProto) allocID() (json.RawMessage, string) {
	p.nextID++
	raw := json.RawMessage(strconv.FormatInt(p.nextID, 10))
	return raw, string(raw)
}

// fromClient decides what a whole line from a client becomes: forward is the line for the
// binary's stdin (nil: none), replies are direct lines for this client. A line that is
// not a JSON-RPC object never reaches the binary. The caller guarantees room for the
// forward line, so no state change here can be left unmatched by a line that was dropped.
func (p *codexProto) fromClient(attach uint64, line []byte, ring *frameRing) (forward []byte, replies []directMsg) {
	var m rpcLine
	if json.Unmarshal(line, &m) != nil {
		return nil, nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	after := ring.nextSeq() - 1
	reply := func(l []byte) { replies = append(replies, directMsg{attach: attach, after: after, line: l}) }
	switch {
	case m.Method != "" && m.hasID():
		if m.Method == "initialize" {
			switch {
			case p.initResult != nil:
				reply(respond(m.ID, p.initResult, nil))
				return nil, replies
			case p.initInFlight:
				p.initWaiters = append(p.initWaiters, asker{attach, m.ID})
				return nil, nil
			}
		}
		if len(p.asked) >= maxAsked {
			reply(rpcError(m.ID, "too many requests are waiting for an answer"))
			return nil, replies
		}
		bid, key := p.allocID()
		p.asked[key] = asker{attach, m.ID}
		if m.Method == "initialize" {
			p.initInFlight, p.initID = true, key
			p.initWaiters = []asker{{attach, m.ID}}
		}
		out, _ := json.Marshal(rpcLine{ID: bid, Method: m.Method, Params: m.Params})
		return append(out, '\n'), nil
	case m.Method == "initialized" && !m.hasID():
		if p.initializedSent {
			return nil, nil
		}
		p.initializedSent = true
		return line, nil
	case m.Method != "":
		return line, nil // another notification
	case m.hasID():
		// An answer to a server request. Anything else (a stale or invented id) is dropped.
		key := idKey(m.ID)
		if _, ok := p.pending[key]; !ok {
			return nil, nil
		}
		p.dropPending(key)
		return line, nil
	}
	return nil, nil
}

// fromServer handles one line the binary wrote: it appends to the ring whatever every
// client may replay (notifications and server requests) and returns the direct lines for
// the clients that asked (responses). The append and the bookkeeping are one step with
// respect to an attach reading the pending list.
func (p *codexProto) fromServer(line []byte, ring *frameRing) []directMsg {
	var m rpcLine
	if json.Unmarshal(line, &m) != nil {
		_, _ = ring.append(line) // not ours to judge: the client reports it
		return nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	switch {
	case m.Method != "" && m.hasID():
		seq, _ := ring.append(line)
		if seq != 0 { // a compaction error still stored the frame; a failed write did not
			key := idKey(m.ID)
			if _, dup := p.pending[key]; !dup && len(p.pending) < maxPending {
				p.pending[key] = pendingRequest{seq: seq, line: append([]byte(nil), line...)}
				p.pendingKeys = append(p.pendingKeys, key)
			}
		}
		return nil
	case m.Method != "":
		_, _ = ring.append(line)
		if m.Method == "serverRequest/resolved" { // the server settled it itself (an interrupt)
			var params struct {
				RequestID json.RawMessage `json:"requestId"`
			}
			if json.Unmarshal(m.Params, &params) == nil && len(params.RequestID) > 0 {
				p.dropPending(idKey(params.RequestID))
			}
		}
		return nil
	case m.hasID():
		key := idKey(m.ID)
		who, ok := p.asked[key]
		if !ok {
			return nil
		}
		delete(p.asked, key)
		after := ring.nextSeq() - 1
		if key == p.initID && p.initInFlight {
			p.initInFlight, p.initID = false, ""
			waiters := p.initWaiters
			p.initWaiters = nil
			if m.Error == nil && m.Result != nil {
				p.initResult = append(json.RawMessage(nil), m.Result...)
			}
			out := make([]directMsg, 0, len(waiters))
			for _, w := range waiters {
				out = append(out, directMsg{attach: w.attach, after: after, line: respond(w.id, m.Result, m.Error)})
			}
			return out
		}
		return []directMsg{{attach: who.attach, after: after, line: respond(who.id, m.Result, m.Error)}}
	}
	_, _ = ring.append(line)
	return nil
}

// dropPending forgets a server request that was answered or resolved. Holds p.mu.
func (p *codexProto) dropPending(key string) {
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

// replay returns the server requests that are still unanswered, were appended after
// seq lo up to and including hi, and that a client reading on from hi+1 will not receive
// from the ring. An attach asks (0, cursor); a client that falls behind eviction asks
// for the frames it lost.
func (p *codexProto) replay(attach, lo, hi uint64) []directMsg {
	p.mu.Lock()
	defer p.mu.Unlock()
	var out []directMsg
	for _, k := range p.pendingKeys {
		if r := p.pending[k]; r.seq > lo && r.seq <= hi {
			out = append(out, directMsg{attach: attach, after: hi, line: r.line})
		}
	}
	return out
}

// failOversize answers the request whose response was too large to keep: prefix is the
// start of the dropped line. It reports false when the line is not a response of a
// request this broker is waiting on.
func (p *codexProto) failOversize(prefix []byte, ring *frameRing) []directMsg {
	dec := json.NewDecoder(bytes.NewReader(prefix))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil
	}
	var id json.RawMessage
	for dec.More() {
		kt, err := dec.Token()
		key, _ := kt.(string)
		if err != nil || key == "" {
			return nil
		}
		var v json.RawMessage
		if dec.Decode(&v) != nil {
			break // the rest was cut off
		}
		switch key {
		case "method":
			return nil // a server request, not a response
		case "id":
			id = v
		}
	}
	if len(id) == 0 {
		return nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	key := idKey(id)
	who, ok := p.asked[key]
	if !ok {
		return nil
	}
	delete(p.asked, key)
	after := ring.nextSeq() - 1
	if key == p.initID && p.initInFlight {
		p.initInFlight, p.initID = false, ""
		waiters := p.initWaiters
		p.initWaiters = nil
		out := make([]directMsg, 0, len(waiters))
		for _, w := range waiters {
			out = append(out, directMsg{attach: w.attach, after: after, line: rpcError(w.id, "the response was too large")})
		}
		return out
	}
	return []directMsg{{attach: who.attach, after: after, line: rpcError(who.id, "the response was too large")}}
}
