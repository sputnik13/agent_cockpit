package main

// One helper per host (docs/ARCHITECTURE.md 'Terminal Callback Socket'): every
// project of the host binds its own callback socket on the same helper with
// `callback.bind`, and `callback.unbind` retires only that project's. The socket
// path stays a function of the host and the project, so existing panes keep
// working. The handshake's project id (one project per helper, an older client)
// keeps its exact behaviour.

import (
	"os"
	"testing"
	"time"
)

// bindProject binds a project on p and returns its socket path.
func bindProject(t *testing.T, p *pipeServer, project string) string {
	t.Helper()
	sock, cli := handshakeResult(t, p.call("callback.bind", map[string]any{"projectId": project}))
	if sock == "" || cli == "" {
		t.Fatalf("callback.bind %s reported callbackSock=%q cliPath=%q, want both", project, sock, cli)
	}
	return sock
}

// probeServes reports whether a listener answers on sock (an edge refusal, so
// nothing is forwarded to main).
func probeServes(t *testing.T, sock string) bool {
	t.Helper()
	reply, _, err := exchangeOrErr(sock, mustFrame(t, callbackRequest{V: 1, ID: 1, Op: "bogus", Args: map[string]any{}}), 2*time.Second)
	return err == nil && errorCode(reply) == "unsupported-op"
}

func TestTwoBoundProjectsAnswerTheirOwnSocket(t *testing.T) {
	cfg := testCallbackConfig(t)
	p := newPipeServer(t, cfg, withCLI)
	// A host helper never names a project in its handshake.
	if sock, _ := handshakeResult(t, p.call("handshake", handshakeParams(""))); sock != "" {
		t.Fatalf("a handshake without a project bound %s", sock)
	}
	sockA := bindProject(t, p, "project-one")
	sockB := bindProject(t, p, "project-two")
	if sockA == sockB {
		t.Fatal("two projects must have two sockets")
	}
	wantB := callbackHostHash(cfg.hostname) + "-" + callbackProjectHash("project-two") + ".sock"
	if base := sockB[len(sockB)-len(wantB):]; base != wantB {
		t.Fatalf("socket %s: the path must stay a function of host and project (%s)", sockB, wantB)
	}

	// Each socket forwards under its own project id, and each reply reaches its own CLI.
	cliA := pendingCLI(t, sockA, rawFrame(t, `{"v":1,"id":1,"op":"open","args":{"path":"/a"}}`), 5*time.Second)
	eventA := eventData(t, p.nextEvent(3*time.Second))
	cliB := pendingCLI(t, sockB, rawFrame(t, `{"v":1,"id":2,"op":"open","args":{"path":"/b"}}`), 5*time.Second)
	eventB := eventData(t, p.nextEvent(3*time.Second))
	if eventA["projectId"] != "project-one" || eventB["projectId"] != "project-two" {
		t.Fatalf("events must name their project: %v / %v", eventA, eventB)
	}
	for _, reply := range []struct {
		event map[string]any
		id    int64
	}{{eventB, 2}, {eventA, 1}} {
		resp := p.call("callback.reply", map[string]any{"connId": reply.event["connId"], "reply": dispatchedFor(reply.id)})
		if resp["result"].(map[string]any)["delivered"] != true {
			t.Fatalf("reply %d not delivered: %v", reply.id, resp)
		}
	}
	if reply := <-cliA; reply["id"] != float64(1) || reply["ok"] != true {
		t.Fatalf("project-one's CLI received %v", reply)
	}
	if reply := <-cliB; reply["id"] != float64(2) || reply["ok"] != true {
		t.Fatalf("project-two's CLI received %v", reply)
	}
}

func TestUnbindRemovesOnlyItsOwnSocket(t *testing.T) {
	p := newPipeServer(t, testCallbackConfig(t), withCLI)
	sockA := bindProject(t, p, "project-one")
	sockB := bindProject(t, p, "project-two")

	// A request pending on project-one is answered not-connected by its unbind.
	pending := pendingCLI(t, sockA, rawFrame(t, `{"v":1,"id":1,"op":"open","args":{"path":"/a"}}`), 5*time.Second)
	eventData(t, p.nextEvent(3*time.Second))

	resp := p.call("callback.unbind", map[string]any{"projectId": "project-one"})
	if resp["error"] != nil || resp["result"].(map[string]any)["unbound"] != true {
		t.Fatalf("callback.unbind = %v", resp)
	}
	if errorCode(<-pending) != "not-connected" {
		t.Fatal("an unbound project's pending request must be answered not-connected")
	}
	waitFor(t, "project-one's socket to be unlinked", func() bool {
		_, err := os.Lstat(sockA)
		return os.IsNotExist(err)
	})
	if _, err := os.Lstat(sockB); err != nil {
		t.Fatalf("project-two's socket must stay: %v", err)
	}
	if !probeServes(t, sockB) {
		t.Fatal("project-two must still be served")
	}

	// Unbinding again (or a project never bound) is not an error.
	again := p.call("callback.unbind", map[string]any{"projectId": "project-one"})
	if again["error"] != nil || again["result"].(map[string]any)["unbound"] != false {
		t.Fatalf("a second unbind = %v, want unbound=false", again)
	}
}

func TestRebindingAProjectKeepsItsPathAndTheOthers(t *testing.T) {
	p := newPipeServer(t, testCallbackConfig(t), withCLI)
	sockA := bindProject(t, p, "project-one")
	sockB := bindProject(t, p, "project-two")
	if again := bindProject(t, p, "project-one"); again != sockA {
		t.Fatalf("a re-bind must keep the path: %s vs %s", again, sockA)
	}
	// The retired listener of the same project must not unlink the new socket.
	time.Sleep(50 * time.Millisecond)
	if !probeServes(t, sockA) || !probeServes(t, sockB) {
		t.Fatal("after a re-bind both projects must still be served")
	}
}

func TestBindAndUnbindRequireAProject(t *testing.T) {
	p := newPipeServer(t, testCallbackConfig(t), withCLI)
	for _, method := range []string{"callback.bind", "callback.unbind"} {
		for _, params := range []any{map[string]any{}, map[string]any{"projectId": ""}, map[string]any{"projectId": 3}} {
			if resp := p.call(method, params); resp["error"] == nil {
				t.Fatalf("%s %v = %v, want an error", method, params, resp)
			}
		}
	}
}

func TestBindWithoutACLILinkReportsNothingAndDoesNotFail(t *testing.T) {
	p := newPipeServer(t, testCallbackConfig(t)) // no CLI link
	resp := p.call("callback.bind", map[string]any{"projectId": "project-one"})
	sock, cli := handshakeResult(t, resp)
	if sock != "" || cli != "" {
		t.Fatalf("callbackSock=%q cliPath=%q, want neither without a CLI link", sock, cli)
	}
}

func TestAnOlderClientsHandshakeStillServesExactlyItsProject(t *testing.T) {
	p := newPipeServer(t, testCallbackConfig(t), withCLI)
	bound := bindProject(t, p, "project-one")
	// The handshake that names a project replaces every listener, as it always did.
	sock, _ := handshakeResult(t, p.call("handshake", handshakeParams("project-two")))
	waitFor(t, "the bound project's socket to be replaced", func() bool {
		_, err := os.Lstat(bound)
		return os.IsNotExist(err)
	})
	cli := pendingCLI(t, sock, rawFrame(t, `{"v":1,"id":4,"op":"open","args":{"path":"/b"}}`), 5*time.Second)
	event := eventData(t, p.nextEvent(3*time.Second))
	if event["projectId"] != "project-two" {
		t.Fatalf("event = %v", event)
	}
	p.call("callback.reply", map[string]any{"connId": event["connId"], "reply": dispatchedFor(4)})
	if reply := <-cli; reply["ok"] != true {
		t.Fatalf("the CLI received %v", reply)
	}
}

func TestASlowMethodDoesNotDelayACallbackReplyOfAnyBoundProject(t *testing.T) {
	gate := newGatedHandler()
	p := newPipeServer(t, testCallbackConfig(t), withCLI, gate.install)
	t.Cleanup(func() {
		select {
		case <-gate.release:
		default:
			close(gate.release)
		}
	})
	bindProject(t, p, "project-one")
	sockB := bindProject(t, p, "project-two")

	cli := pendingCLI(t, sockB, validOpenFrame(t), 5*time.Second)
	data := eventData(t, p.nextEvent(3*time.Second))
	slow := p.start("slow", map[string]any{})
	<-gate.started

	start := time.Now()
	resp := p.call("callback.reply", map[string]any{"connId": data["connId"], "reply": dispatchedFor(1)})
	if resp["result"].(map[string]any)["delivered"] != true {
		t.Fatalf("callback.reply = %v", resp)
	}
	select {
	case reply := <-cli:
		if reply["ok"] != true {
			t.Fatalf("the CLI received %v", reply)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("the second project's CLI waited behind a slow method")
	}
	if elapsed := time.Since(start); elapsed > time.Second {
		t.Fatalf("callback.reply took %s behind a blocked worker", elapsed)
	}
	close(gate.release)
	p.await(slow, 3*time.Second)
}

func TestEOFReleasesEveryBoundProjectsSocket(t *testing.T) {
	p := newPipeServer(t, testCallbackConfig(t), withCLI)
	socks := []string{bindProject(t, p, "project-one"), bindProject(t, p, "project-two")}
	if err := p.stop(); err != nil {
		t.Fatalf("stop: %v", err)
	}
	for _, sock := range socks {
		if _, err := os.Lstat(sock); !os.IsNotExist(err) {
			t.Fatalf("socket %s must be released when the stream ends: %v", sock, err)
		}
	}
}
