// @vitest-environment node
/**
 * Reading the local daemon's harness windows for the earlier-session gate, over real Unix sockets at a throwaway mux
 * home: positively not running (no socket, a socket nothing listens on) is "no window"; anything else that is not a
 * readable answer from a daemon proven to keep specs rejects. And the live upgrade from a daemon that cannot be proven
 * to keep specs: it leaves the marker that keeps the gate refusing while a window from before remains. Never starts a
 * daemon.
 */
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { Writable } from 'node:stream';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/nonexistent' } }));

import { connectRunningLocalMux, liveUpgradeLocalMux, LocalMuxLauncher, localMuxSocketPath } from './mux';
import { MuxPreSpecWindowsError, MuxSpecUnsupportedError, muxHarnessSessions, preSpecMarker } from './muxHarnessWindows';
import { fakeMuxSocketDaemon } from './fakeMuxSocketDaemon';

let home: string;
let daemon: ReturnType<typeof fakeMuxSocketDaemon>;
const spec = (sessionId: string) => new TextEncoder().encode(JSON.stringify({ v: 1, harness: 'claude', sessionId, cwd: '/w' }));
const read = () => muxHarnessSessions(() => connectRunningLocalMux(home), 200);
const readMarked = () => muxHarnessSessions(() => connectRunningLocalMux(home), 200, preSpecMarker(home));
const markerPath = () => join(home, 'spec-unproven-panes.json');

beforeEach(() => {
  // Short: the socket path must stay under the daemon's ordinary-path limit.
  home = mkdtempSync(join(tmpdir(), 'mxh-'));
  daemon = fakeMuxSocketDaemon();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await daemon.close();
  chmodSync(home, 0o700);
  rmSync(home, { recursive: true, force: true });
});

describe('connectRunningLocalMux', () => {
  it('answers null when no socket exists, and when nothing listens on it', async () => {
    await expect(connectRunningLocalMux(home)).resolves.toBeNull();
    // A daemon killed without its shutdown path: its socket file stays, nothing listens on it.
    const path = localMuxSocketPath(home);
    const child = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(path)}, () => console.log('up'))`], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    await new Promise<void>((r) => child.stdout!.once('data', () => r()));
    child.kill('SIGKILL');
    await new Promise((r) => child.once('exit', r));
    expect(statSync(path).isSocket()).toBe(true);
    await expect(connectRunningLocalMux(home)).resolves.toBeNull();
  });

  it('tries a refused connect again before it counts as "none runs" (a full listen backlog on macOS)', async () => {
    await daemon.listen(home);
    const real = Socket.prototype.connect;
    let refused = 0;
    vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket, ...args: unknown[]) {
      if (refused < 2) {
        refused += 1;
        process.nextTick(() => this.emit('error', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })));
        return this;
      }
      return (real as (...a: unknown[]) => Socket).apply(this, args);
    });
    const channel = await connectRunningLocalMux(home);
    expect(channel).not.toBeNull();
    channel!.stdin.destroy();
    expect(refused).toBe(2);
  });

  it('rejects when the socket cannot be reached for another reason (not an answer)', async () => {
    await daemon.listen(home);
    chmodSync(home, 0o000);
    await expect(connectRunningLocalMux(home)).rejects.toThrow();
  });

  it('rejects a connect that does not complete in time', async () => {
    await daemon.listen(home);
    // A connect that never completes (a daemon that stopped accepting).
    vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket) {
      return this;
    });
    await expect(connectRunningLocalMux(home, 50)).rejects.toThrow(/timed out/);
  });
});

describe('muxHarnessSessions over a running daemon', () => {
  it('reads every project, each in its own namespace, after the hello and proving the daemon keeps specs', async () => {
    await daemon.listen(home);
    daemon.put({ projectId: 'p1', key: 'a', spec: spec('sess-of-p1'), exited: false, kind: 'terminal' });
    daemon.put({ projectId: 'p2', key: 'b', spec: spec('sess-of-p2'), exited: true, kind: 'terminal' });
    daemon.put({ projectId: 'p2', key: 'c', exited: false, kind: 'terminal' });
    await expect(read()).resolves.toEqual([
      { harness: 'claude', sessionId: 'sess-of-p1' },
      { harness: 'claude', sessionId: 'sess-of-p2' },
    ]);
    expect(daemon.requests).toEqual([
      { method: 'pane.respawn', projectId: undefined },
      { method: 'session.list', projectId: undefined },
      { method: 'session.topology', projectId: 'p1' },
      { method: 'session.topology', projectId: 'p2' },
    ]);
  });

  it('holds nothing when no daemon runs, and never starts one', async () => {
    await expect(read()).resolves.toEqual([]);
    expect(daemon.requests).toEqual([]);
  });

  it('rejects a daemon older than the resume spec, and one that answers an empty respawn', async () => {
    await daemon.listen(home);
    daemon.respawn = 'old';
    await expect(read()).rejects.toBeInstanceOf(MuxSpecUnsupportedError);
    // The remedy names the build, says the tabs open at the update must be closed, and warns that a restart ends
    // every terminal.
    await expect(read()).rejects.toThrow(/npm run mux:build.*close them before you archive or delete.*ends every terminal tab/);
    daemon.respawn = 'accepts';
    await expect(read()).rejects.toThrow(/cannot be trusted/);
    daemon.respawn = 'current';
    daemon.fail = { method: 'pane.respawn', error: 'mux channel closed' };
    await expect(read()).rejects.toThrow(/mux channel closed/);
  });

  it('rejects when a request does not answer in time, at every step, and destroys its socket (not only ends it)', async () => {
    await daemon.listen(home);
    daemon.put({ projectId: 'p1', key: 'a', spec: spec('s1'), exited: false, kind: 'terminal' });
    for (const method of ['pane.respawn', 'session.list', 'session.topology']) {
      daemon.hang = method;
      let channel: Awaited<ReturnType<typeof connectRunningLocalMux>> = null;
      const reading = muxHarnessSessions(async () => (channel = await connectRunningLocalMux(home)), 200);
      await expect(reading).rejects.toThrow(new RegExp(`${method.replace('.', '\\.')}.*timed out`));
      // A daemon that stopped answering may never close its side: an ended socket would stay open.
      expect((channel!.stdin as Socket).destroyed).toBe(true);
    }
  });

  it('rejects a reply of another shape instead of reading it as empty, a nil list included', async () => {
    await daemon.listen(home);
    daemon.put({ projectId: 'p1', key: 'a', spec: spec('s1'), exited: false, kind: 'terminal' });
    for (const [method, value] of [
      ['session.list', {}],
      ['session.list', { sessions: null }],
      ['session.list', { sessions: 'x' }],
      ['session.list', { sessions: [{ project_id: 7 }] }],
      ['session.topology', { revision: 1 }],
      ['session.topology', { revision: 1, sessions: null }],
      ['session.topology', { sessions: [{ session_id: 's' }] }],
      ['session.topology', { sessions: [{ session_id: 's', windows: null }] }],
      ['session.topology', { sessions: [{ windows: [{ window_id: 'w' }] }] }],
      ['session.topology', { sessions: [{ windows: [{ window_id: 'w', panes: null }] }] }],
      ['session.topology', { sessions: [{ windows: [{ window_id: 'w', panes: [{ kind: 'terminal' }] }] }] }],
    ] as const) {
      daemon.reply = { method, value };
      await expect(read(), `${method} ${JSON.stringify(value)}`).rejects.toThrow(/mux daemon/);
    }
  });

  it('rejects a spec it cannot read: what it holds is not known', async () => {
    await daemon.listen(home);
    const enc = (v: unknown) => new TextEncoder().encode(typeof v === 'string' ? v : JSON.stringify(v));
    for (const bad of ['{ not json', { v: 1, harness: 'claude', cwd: '/x' }, { v: 1, sessionId: 'no-harness-0001' }, 'null', '"text"']) {
      daemon.panes.clear();
      daemon.put({ projectId: 'p1', key: 'a', spec: enc(bad), exited: false, kind: 'terminal' });
      await expect(read(), JSON.stringify(bad)).rejects.toThrow(/cannot read/);
    }
  });
});

describe('a live upgrade from a daemon that cannot be proven to keep specs', () => {
  const upgrade = () => liveUpgradeLocalMux(home, localMuxSocketPath(home), '/x/cockpit-mux', 'hash-new', { probeMs: 200, upgradeMs: 500 });

  it('hands a current daemon off as before and writes no marker', async () => {
    await daemon.listen(home);
    await expect(upgrade()).resolves.toBe('upgraded');
    expect(daemon.upgrades).toEqual([{ binary_path: '/x/cockpit-mux', source_hash: 'hash-new' }]);
    expect(existsSync(markerPath())).toBe(false);
  });

  it('writes the marker BEFORE the handoff; the gate then refuses while a window from before remains', async () => {
    await daemon.listen(home);
    daemon.respawn = 'old';
    // A harness window opened under the older daemon: its spec was dropped.
    daemon.put({ projectId: 'p2', key: 'h1', exited: false, kind: 'terminal' });
    let markedAtHandoff = false;
    daemon.onUpgrade = () => (markedAtHandoff = existsSync(markerPath()));
    await expect(upgrade()).resolves.toBe('upgraded');
    expect(markedAtHandoff).toBe(true);
    // The panes are recorded right after the handoff: a plain terminal opened after it does not keep it refusing.
    expect(JSON.parse(readFileSync(markerPath(), 'utf8'))).toEqual({ v: 1, panes: [['p2', 'pane-1']] });
    daemon.put({ projectId: 'p1', key: 'n', exited: false, kind: 'terminal' });
    // The new daemon proves itself, but the window keeps no spec.
    await expect(read()).resolves.toEqual([]);
    await expect(readMarked()).rejects.toBeInstanceOf(MuxPreSpecWindowsError);
    // A spec'd window counts as always.
    daemon.put({ projectId: 'p1', key: 'h', spec: spec('sess-new-0001'), exited: false, kind: 'terminal' });
    await expect(readMarked()).rejects.toThrow(/1 terminal tab was open/);
    // Once the window from before is closed, the marker goes.
    daemon.panes.delete('session-1');
    await expect(readMarked()).resolves.toEqual([{ harness: 'claude', sessionId: 'sess-new-0001' }]);
    expect(existsSync(markerPath())).toBe(false);
  });

  it('a pending marker counts every spec-less terminal pane, and records them', async () => {
    await daemon.listen(home);
    daemon.put({ projectId: 'p1', key: 'a', exited: false, kind: 'terminal' });
    daemon.put({ projectId: 'p1', key: 'b', exited: false, kind: 'agent' });
    await preSpecMarker(home).write(null);
    await expect(readMarked()).rejects.toBeInstanceOf(MuxPreSpecWindowsError);
    expect(JSON.parse(readFileSync(markerPath(), 'utf8'))).toEqual({ v: 1, panes: [['p1', 'pane-1']] });
  });

  it('a second unproven handoff counts the windows of both, and a marker it cannot read refuses', async () => {
    await daemon.listen(home);
    daemon.respawn = 'old';
    // A window from an earlier unproven handoff is still open; a later one opened under the old daemon too.
    daemon.put({ projectId: 'p9', key: 'old', exited: false, kind: 'terminal', paneId: 'pane-7' });
    daemon.put({ projectId: 'p9', key: 'later', exited: false, kind: 'terminal', paneId: 'pane-8' });
    await preSpecMarker(home).write([['p9', 'pane-7']]);
    await expect(upgrade()).resolves.toBe('upgraded');
    expect(JSON.parse(readFileSync(markerPath(), 'utf8')).panes).toEqual([
      ['p9', 'pane-7'],
      ['p9', 'pane-8'],
    ]);
    writeFileSync(markerPath(), '{ torn');
    await expect(readMarked()).rejects.toThrow(/cannot be read/);
  });

  it('does not hand off when the marker cannot be written: the old daemon keeps serving and the gate refusing', async () => {
    await daemon.listen(home);
    daemon.respawn = 'old';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    chmodSync(home, 0o500);
    await expect(upgrade()).resolves.toBe('skipped');
    expect(daemon.upgrades).toEqual([]);
    expect(warn.mock.calls[0]![0]).toMatch(/not updating the running cockpit-mux daemon/);
    chmodSync(home, 0o700);
    await expect(readMarked()).rejects.toBeInstanceOf(MuxSpecUnsupportedError);
  });

  it('a probe that does not answer is not proof: the marker is written before the handoff', async () => {
    await daemon.listen(home);
    daemon.put({ projectId: 'p2', key: 'h1', exited: false, kind: 'terminal' });
    daemon.hang = 'pane.respawn';
    let markedAtHandoff = false;
    daemon.onUpgrade = () => {
      markedAtHandoff = existsSync(markerPath());
      // The new daemon answers.
      daemon.hang = null;
    };
    await expect(upgrade()).resolves.toBe('upgraded');
    expect(markedAtHandoff).toBe(true);
    await expect(readMarked()).rejects.toBeInstanceOf(MuxPreSpecWindowsError);
  });

  it('prunes the record to the panes still there, so a reused pane id stops counting once its pane was seen gone', async () => {
    await daemon.listen(home);
    daemon.put({ projectId: 'p1', key: 'a', exited: false, kind: 'terminal', paneId: 'pane-1', sessionId: 'session-1' });
    daemon.put({ projectId: 'p1', key: 'b', exited: false, kind: 'terminal', paneId: 'pane-2', sessionId: 'session-2' });
    await preSpecMarker(home).write([
      ['p1', 'pane-1'],
      ['p1', 'pane-2'],
    ]);
    daemon.panes.delete('session-2');
    await expect(readMarked()).rejects.toThrow(/1 terminal tab was open/);
    expect(JSON.parse(readFileSync(markerPath(), 'utf8')).panes).toEqual([['p1', 'pane-1']]);
    // A new pane given the id pane-2 again (the daemon reseeds its counter): not a window from before.
    daemon.put({ projectId: 'p1', key: 'c', exited: false, kind: 'terminal', paneId: 'pane-2', sessionId: 'session-9' });
    await expect(readMarked()).rejects.toThrow(/1 terminal tab was open/);
  });

  it('refuses a marker of another version', async () => {
    await daemon.listen(home);
    for (const text of [JSON.stringify({ v: 2, panes: [] }), JSON.stringify({ panes: null }), JSON.stringify({ v: 1, panes: [['p1']] })]) {
      writeFileSync(markerPath(), text);
      await expect(readMarked(), text).rejects.toThrow(/cannot be read/);
    }
  });

  it('the real launcher writes the marker before it hands a daemon of another build off (the hash-mismatch path)', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'mxb-'));
    const saved = { home: process.env['COCKPIT_MUX_HOME'], bin: process.env['COCKPIT_MUX_BIN'], eph: process.env['COCKPIT_MUX_EPHEMERAL'] };
    try {
      // Stands in for the build's binary: the launcher only asks it for its source hash.
      const binary = join(bin, 'cockpit-mux');
      writeFileSync(binary, '#!/bin/sh\necho hash-new\n', { mode: 0o755 });
      process.env['COCKPIT_MUX_HOME'] = home;
      process.env['COCKPIT_MUX_BIN'] = binary;
      delete process.env['COCKPIT_MUX_EPHEMERAL'];
      writeFileSync(join(home, 'daemon-source-hash'), 'hash-old\n');
      await daemon.listen(home);
      daemon.respawn = 'old';
      daemon.put({ projectId: 'p2', key: 'h1', exited: false, kind: 'terminal' });
      let markedAtHandoff = false;
      daemon.onUpgrade = () => (markedAtHandoff = existsSync(markerPath()));
      const channel = await new LocalMuxLauncher().launch();
      (channel.stdin as Writable).destroy();
      expect(daemon.upgrades).toEqual([{ binary_path: binary, source_hash: 'hash-new' }]);
      expect(markedAtHandoff).toBe(true);
      await expect(readMarked()).rejects.toBeInstanceOf(MuxPreSpecWindowsError);
    } finally {
      for (const [key, value] of [['COCKPIT_MUX_HOME', saved.home], ['COCKPIT_MUX_BIN', saved.bin], ['COCKPIT_MUX_EPHEMERAL', saved.eph]] as const) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(bin, { recursive: true, force: true });
    }
  });
});
