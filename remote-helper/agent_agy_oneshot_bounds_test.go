package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

// The bounds of the helper's own short agy runs (wave A3 review): a stuck or flooding `agy acp`
// and an `agy usage` whose child holds its output cannot hold the helper past the time limit, and
// what was started is gone after. The stand-ins are shell scripts named `agy` on PATH; they write
// the pids they leave behind into AC_PIDS. No test runs agy.

const agyStubInit = `{"jsonrpc":"2.0","id":"cockpit-1","result":{"protocolVersion":1,"agentInfo":{"name":"agy","version":"1.6.1"},"agentCapabilities":{"sessionCapabilities":{"list":{},"fork":{}}}}}`

// agyScript puts a shell script `agy` with body on PATH and returns the directory its pids go to.
func agyScript(t *testing.T, body string) string {
	bin := shortDir(t)
	if err := os.WriteFile(filepath.Join(bin, "agy"), []byte("#!/bin/sh\n"+body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+":/usr/bin:/bin")
	pids := shortDir(t)
	t.Setenv("AC_PIDS", pids)
	return pids
}

func shortBounds(t *testing.T, timeout, endWait, termWait, waitDelay time.Duration) {
	o1, o2, o3, o4 := agyOneShotTimeout, agyOneShotEndWait, agyOneShotTermWait, agyUsageWaitDelay
	agyOneShotTimeout, agyOneShotEndWait, agyOneShotTermWait, agyUsageWaitDelay = timeout, endWait, termWait, waitDelay
	t.Cleanup(func() { agyOneShotTimeout, agyOneShotEndWait, agyOneShotTermWait, agyUsageWaitDelay = o1, o2, o3, o4 })
}

// within runs f, failing the test (never hanging it) when f does not return within limit.
func within(t *testing.T, limit time.Duration, f func()) time.Duration {
	t.Helper()
	done := make(chan struct{})
	start := time.Now()
	go func() {
		f()
		close(done)
	}()
	select {
	case <-done:
		return time.Since(start)
	case <-time.After(limit):
		t.Fatalf("still running after %v", limit)
		return 0
	}
}

// pidOf reads a pid the stand-in wrote, waiting a little for it.
func pidOf(t *testing.T, dir, name string) int {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if n, perr := strconv.Atoi(strings.TrimSpace(string(raw))); err == nil && perr == nil && n > 0 {
			t.Cleanup(func() { _ = syscall.Kill(n, syscall.SIGKILL) })
			return n
		}
		if time.Now().After(deadline) {
			t.Fatalf("the stand-in wrote no %s pid", name)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// gone reports whether pid has ended (it may take a moment to be reaped by init).
func gone(pid int) bool {
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if syscall.Kill(pid, 0) == syscall.ESRCH {
			return true
		}
		time.Sleep(20 * time.Millisecond)
	}
	return false
}

// An `agy acp` that answered, then ignores its closed input (and SIGTERM), with a child: both are
// killed once the end wait and the SIGTERM wait passed.
func TestAgyOneShotKillsAStuckAgyAndItsChild(t *testing.T) {
	shortBounds(t, 10*time.Second, 100*time.Millisecond, 100*time.Millisecond, time.Second)
	pids := agyScript(t, "trap '' TERM\nread line\nprintf '%s\\n' '"+agyStubInit+"'\n"+
		"sleep 600 >/dev/null 2>&1 </dev/null &\necho $! > \"$AC_PIDS/child\"\necho $$ > \"$AC_PIDS/self\"\nexec sleep 600 >/dev/null </dev/null\n")
	var err error
	within(t, 8*time.Second, func() {
		err = agyOneShot(shortDir(t), "list", func(agyCaller) error {
			time.Sleep(200 * time.Millisecond) // the stand-in has written its pids
			return nil
		})
	})
	if err != nil {
		t.Fatalf("agyOneShot: %v", err)
	}
	if self, child := pidOf(t, pids, "self"), pidOf(t, pids, "child"); !gone(self) || !gone(child) {
		t.Fatalf("left running: agy %v, its child %v", !gone(self), !gone(child))
	}
}

// One that never answers is killed with its child at once at the time limit, not after the waits.
func TestAgyOneShotKillsAnAgyThatDidNotAnswerAtOnce(t *testing.T) {
	shortBounds(t, 300*time.Millisecond, 5*time.Second, 5*time.Second, time.Second)
	// Its output stays open (it is agy that does not answer, not one that ended).
	pids := agyScript(t, "trap '' TERM\nsleep 600 >/dev/null 2>&1 </dev/null &\necho $! > \"$AC_PIDS/child\"\necho $$ > \"$AC_PIDS/self\"\nexec sleep 600 </dev/null\n")
	var err error
	took := within(t, 8*time.Second, func() { err = agyOneShot(shortDir(t), "list", func(agyCaller) error { return nil }) })
	if err == nil || !strings.Contains(err.Error(), "did not answer in time") || took > 3*time.Second {
		t.Fatalf("agyOneShot = %v after %v", err, took)
	}
	if self, child := pidOf(t, pids, "self"), pidOf(t, pids, "child"); !gone(self) || !gone(child) {
		t.Fatal("left running after the time limit")
	}
}

// An agy that floods requests and never reads its input fills the pipe: a call still ends at the
// time limit (no write holds it), and agy is killed.
func TestAgyOneShotAFloodingAgyThatNeverReadsCannotHoldACall(t *testing.T) {
	shortBounds(t, time.Second, 5*time.Second, 5*time.Second, time.Second)
	pids := agyScript(t, "read line\nprintf '%s\\n' '"+agyStubInit+"'\necho $$ > \"$AC_PIDS/self\"\n"+
		`exec yes '{"jsonrpc":"2.0","id":"x","method":"m"}'`+"\n")
	var err error
	took := within(t, 8*time.Second, func() {
		err = agyOneShot(shortDir(t), "list", func(call agyCaller) error {
			time.Sleep(200 * time.Millisecond) // the pipe agy never reads is full by now
			_, err := call("session/list", map[string]any{"cwd": "/x"})
			return err
		})
	})
	if err == nil || !strings.Contains(err.Error(), "did not answer in time") || took > 4*time.Second {
		t.Fatalf("agyOneShot = %v after %v", err, took)
	}
	if !gone(pidOf(t, pids, "self")) {
		t.Fatal("the flooding agy was left running")
	}
}

// agy answers and ends at once: the answer it gave wins over its end, every time.
func TestAgyOneShotAnAnswerGivenRightBeforeTheEndIsKept(t *testing.T) {
	shortBounds(t, 5*time.Second, time.Second, time.Second, time.Second)
	agyScript(t, "read line\nprintf '%s\\n' '"+agyStubInit+`' '{"jsonrpc":"2.0","id":"cockpit-2","result":{"sessions":[]}}'`+"\nexit 0\n")
	for i := 0; i < 30; i++ {
		var raw json.RawMessage
		err := agyOneShot(shortDir(t), "list", func(call agyCaller) error {
			time.Sleep(30 * time.Millisecond) // agy has answered and ended: both are ready
			var err error
			raw, err = call("session/list", map[string]any{"cwd": "/x"})
			return err
		})
		if err != nil || string(raw) != `{"sessions":[]}` {
			t.Fatalf("run %d: %v %s", i, err, raw)
		}
	}
}

// `agy usage` that hangs with a child in its process group: both are killed at the time limit.
func TestAgyUsageKillsItsProcessGroupAtTheTimeLimit(t *testing.T) {
	shortBounds(t, 300*time.Millisecond, time.Second, time.Second, time.Second)
	pids := agyScript(t, "sleep 600 >/dev/null 2>&1 </dev/null &\necho $! > \"$AC_PIDS/child\"\necho $$ > \"$AC_PIDS/self\"\nexec sleep 600 >/dev/null </dev/null\n")
	var code int
	var errs string
	within(t, 8*time.Second, func() { code, _, errs = runCmd(usageCmd, "agy") })
	if code != 1 || !strings.Contains(errs, "did not finish in time") {
		t.Fatalf("agent-usage = %d %q", code, errs)
	}
	if self, child := pidOf(t, pids, "self"), pidOf(t, pids, "child"); !gone(self) || !gone(child) {
		t.Fatalf("left running: agy %v, its child %v", !gone(self), !gone(child))
	}
}

// `agy usage` that printed its figures and ended, leaving a child in ANOTHER process group holding
// its output: the run ends soon after, with the figures, never waiting for the child.
func TestAgyUsageIsNotHeldByAChildHoldingItsOutput(t *testing.T) {
	shortBounds(t, 10*time.Second, time.Second, time.Second, 300*time.Millisecond)
	pids := agyScript(t, `printf '%s' '{"groups":[{"name":"Gemini","weekly":{"remaining_fraction":0.5}}]}'`+
		"\nset -m\nsleep 600 &\necho $! > \"$AC_PIDS/child\"\nexit 0\n")
	var code int
	var out, errs string
	took := within(t, 6*time.Second, func() { code, out, errs = runCmd(usageCmd, "agy") })
	child := pidOf(t, pids, "child")
	if pg, _ := syscall.Getpgid(child); pg != child {
		t.Skipf("the shell did not put the child in a process group of its own (pgid %d)", pg)
	}
	if code != 0 || !strings.Contains(out, `"name":"Gemini"`) || took > 4*time.Second {
		t.Fatalf("agent-usage = %d %q %q after %v", code, out, errs, took)
	}
}
