// @vitest-environment node
/**
 * What the delete dialog says about terminal tabs main does not read: a session-per-tab tab (tmux keeps no spec main
 * reads) and the windows a stopped cockpit-mux daemon recorded. Each caveat is dropped only on a positive answer.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Done = (error: (Error & { code?: string }) | null, stdout: string, stderr: string) => void;
const h = vi.hoisted(() => ({
  backend: 'cockpit-mux' as string,
  tmux: null as null | ((done: Done) => void),
  tmuxArgs: [] as string[][],
  tmuxOpts: [] as unknown[],
  mux: null as null | (() => Promise<unknown>),
  home: '',
}));
vi.mock('node:child_process', () => ({
  execFile: (_bin: string, args: string[], opts: unknown, done: Done) => {
    h.tmuxArgs.push(args);
    h.tmuxOpts.push(opts);
    h.tmux!(done);
  },
}));
vi.mock('../config', () => ({ loadSettings: () => ({ terminalBackend: h.backend }) }));
vi.mock('../instanceConfig', () => ({ tmuxSocket: () => 'agent-cockpit-test' }));
vi.mock('../providers/local/mux', () => ({
  connectRunningLocalMux: () => h.mux!(),
  localMuxHome: () => h.home,
}));

import { TERMINAL_SESSION_PREFIX } from '../providers/sessionKey';
import { TMUX_LS_TIMEOUT_MS, terminalCaveats } from './terminalHolds';

const noServer: (done: Done) => void = (done) =>
  done(Object.assign(new Error('exit 1'), { code: '1' }), '', 'no server running on /tmp/tmux-501/agent-cockpit-test\n');
let lastChannel: { stdin: { on: ReturnType<typeof vi.fn>; destroy: ReturnType<typeof vi.fn> } } | null = null;
const running = async () => {
  lastChannel = { stdin: { on: vi.fn(), destroy: vi.fn() } };
  return lastChannel;
};

beforeEach(() => {
  h.home = mkdtempSync(join(tmpdir(), 'term-holds-'));
  h.backend = 'cockpit-mux';
  h.tmux = noServer;
  h.tmuxArgs = [];
  h.tmuxOpts = [];
  h.mux = running;
});
afterEach(() => rmSync(h.home, { recursive: true, force: true }));

describe('terminal caveats of the delete dialog', () => {
  it('none while every terminal tab is read: mux in force and running, no session-per-tab session', async () => {
    await expect(terminalCaveats()).resolves.toEqual({ sessionPerTab: false, muxStopped: false });
    expect(h.tmuxArgs[0]).toEqual(['-L', 'agent-cockpit-test', 'ls', '-F', '#{session_name}']);
    // A tmux that does not answer is bounded (and then unknown: the caveat shows).
    expect(h.tmuxOpts[0]).toEqual({ timeout: TMUX_LS_TIMEOUT_MS });
    expect(TMUX_LS_TIMEOUT_MS).toBe(3_000);
    // tmux not installed: no session-per-tab tab can exist.
    h.tmux = (done) => done(Object.assign(new Error('spawn tmux ENOENT'), { code: 'ENOENT' }), '', '');
    await expect(terminalCaveats()).resolves.toEqual({ sessionPerTab: false, muxStopped: false });
    // Only other sessions on the socket (control mode's): none of session-per-tab.
    h.tmux = (done) => done(null, 'agent-cockpit-p1\n', '');
    await expect(terminalCaveats()).resolves.toEqual({ sessionPerTab: false, muxStopped: false });
  });

  it('the session-per-tab caveat while that backend is in force, a session of it exists, or tmux cannot tell', async () => {
    h.backend = 'session-per-tab';
    await expect(terminalCaveats()).resolves.toMatchObject({ sessionPerTab: true });
    h.backend = 'control-mode';
    h.tmux = (done) => done(null, `agent-cockpit-p1\n${TERMINAL_SESSION_PREFIX}p2-t1\n`, '');
    // The prefix is the one the session-per-tab managers name their sessions with.
    expect(TERMINAL_SESSION_PREFIX).toBe('agent-cockpit-terminal-');
    await expect(terminalCaveats()).resolves.toMatchObject({ sessionPerTab: true });
    h.tmux = (done) => done(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' }), '', '');
    await expect(terminalCaveats()).resolves.toMatchObject({ sessionPerTab: true });
    // A socket this user cannot reach is not "no server".
    h.tmux = (done) =>
      done(Object.assign(new Error('exit 1'), { code: '1' }), '', 'error connecting to /tmp/tmux-501/agent-cockpit-test (Permission denied)\n');
    await expect(terminalCaveats()).resolves.toMatchObject({ sessionPerTab: true });
    // A socket file that is gone is.
    h.tmux = (done) =>
      done(Object.assign(new Error('exit 1'), { code: '1' }), '', 'error connecting to /tmp/tmux-501/agent-cockpit-test (No such file or directory)\n');
    await expect(terminalCaveats()).resolves.toMatchObject({ sessionPerTab: false });
  });

  it('the stopped-mux caveat only when no daemon runs and its home keeps a store', async () => {
    h.mux = async () => null;
    await expect(terminalCaveats()).resolves.toMatchObject({ muxStopped: false });
    writeFileSync(join(h.home, 'state.db'), '');
    await expect(terminalCaveats()).resolves.toMatchObject({ muxStopped: true });
    h.mux = running;
    await expect(terminalCaveats()).resolves.toMatchObject({ muxStopped: false });
    // The probe connection is closed, with a late error handled.
    expect(lastChannel!.stdin.on).toHaveBeenCalledWith('error', expect.any(Function));
    expect(lastChannel!.stdin.destroy).toHaveBeenCalled();
    // A daemon that cannot be reached is not "running": the caveat stays.
    h.mux = async () => {
      throw Object.assign(new Error('connect EACCES'), { code: 'EACCES' });
    };
    await expect(terminalCaveats()).resolves.toMatchObject({ muxStopped: true });
  });
});
