// @vitest-environment node
/**
 * A local daemon of another build that holds NO pane cannot be handed off live: it has nothing to hand over and
 * answers `mux.upgrade` with "mux handoff requires at least one live pane". The launcher then stops it through its own
 * `mux.shutdown` (whose guard proves it holds no live pane) and starts the new build's daemon through the ordinary
 * start, inside the same launch, so the terminal create that asked for the channel succeeds. Every other handoff
 * rejection stays an error and leaves the old daemon serving, with no shutdown sent.
 *
 * Both daemons are `fakeMuxSocketDaemon`s on real Unix sockets at a throwaway mux home. `spawn` is replaced: the
 * "new build's daemon" it starts is a second fake that records its source hash and listens on the home's socket, as
 * the real one does. No real daemon or binary runs and nothing is signalled.
 */
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  /** What `<binary> version` prints: the app build's mux source hash. */
  hash: 'hash-new',
  spawn: null as null | ((file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv; stdio?: unknown[] }) => unknown),
}));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/nonexistent-profile' } }));
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (_file: string, _args: readonly string[], _opts: unknown, cb: (err: null, out: { stdout: string; stderr: string }) => void) =>
      cb(null, { stdout: `${h.hash}\n`, stderr: '' }),
    spawn: (file: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => h.spawn!(file, args, options),
  };
});

import { connectRunningLocalMux, liveUpgradeLocalMux, LocalMuxLauncher, localMuxSocketPath, stopLocalMuxOwners } from './mux';
import { muxHarnessSessions, preSpecMarker } from './muxHarnessWindows';
import { fakeMuxSocketDaemon } from './fakeMuxSocketDaemon';
import { MUX_IDLE_HANDOFF_REFUSAL, MuxClient } from '../remote/muxClient';
import type { DuplexChannel } from '../remote/transportTypes';

/** The real daemon's text, written out here on purpose (the app's constant is pinned against the Go source below). */
const IDLE = 'mux handoff requires at least one live pane';
const LIVE_SESSIONS = 'mux shutdown refused while live sessions exist';
const ENV_NAMES = ['COCKPIT_MUX_HOME', 'COCKPIT_MUX_BIN', 'COCKPIT_MUX_EPHEMERAL', 'COCKPIT_CALLBACK_SOCK', 'COCKPIT_CLI', 'AC_MUX_ENV_PROBE'];

type Fake = ReturnType<typeof fakeMuxSocketDaemon>;
interface Started {
  file: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv | undefined;
  daemon: Fake;
  /** The owner pipe of an ephemeral start was closed. */
  ownerEnded: boolean;
}

let home: string;
let binary: string;
let old: Fake;
let started: Started[];
let saved: Record<string, string | undefined>;
const channels: DuplexChannel[] = [];

const methods = (daemon: Fake) => daemon.requests.map((r) => r.method);
const markerPath = () => join(home, 'spec-unproven-panes.json');
const recordedHash = () => readFileSync(join(home, 'daemon-source-hash'), 'utf8').trim();
const readMarked = () => muxHarnessSessions(() => connectRunningLocalMux(home), 500, preSpecMarker(home));

async function launch(): Promise<DuplexChannel> {
  const channel = await new LocalMuxLauncher().launch();
  channels.push(channel);
  return channel;
}

/** A create over the channel the launch returned, as the terminal manager sends it. */
async function createOver(channel: DuplexChannel, key: string): Promise<void> {
  const client = new MuxClient(channel, 'p1');
  client.open();
  await client.request('session.create', { key });
}

/** The old daemon: of another build (its recorded hash differs) and, unless a pane is put, idle. */
async function oldDaemon(): Promise<void> {
  writeFileSync(join(home, 'daemon-source-hash'), 'hash-old\n');
  await old.listen(home);
  old.fail = { method: 'mux.upgrade', error: IDLE };
}

beforeEach(() => {
  saved = Object.fromEntries(ENV_NAMES.map((n) => [n, process.env[n]]));
  // Short: the socket path must stay under the daemon's ordinary-path limit.
  home = mkdtempSync(join(tmpdir(), 'mxi-'));
  binary = join(home, 'cockpit-mux-bin');
  writeFileSync(binary, '');
  process.env['COCKPIT_MUX_HOME'] = home;
  process.env['COCKPIT_MUX_BIN'] = binary;
  delete process.env['COCKPIT_MUX_EPHEMERAL'];
  h.hash = 'hash-new';
  old = fakeMuxSocketDaemon();
  started = [];
  h.spawn = (file, args, options) => {
    const daemon = fakeMuxSocketDaemon();
    const entry: Started = { file, args, env: options.env, daemon, ownerEnded: false };
    started.push(entry);
    const child = Object.assign(new EventEmitter(), {
      exitCode: null as number | null,
      signalCode: null,
      unref: () => undefined,
      kill: () => {
        child.exitCode = 0;
        child.emit('exit');
        return true;
      },
      // An ephemeral start passes the owner pipe as descriptor 3; the daemon exits when it closes.
      stdio: [null, null, null, args.includes('--owner-fd=3') ? { end: () => ((entry.ownerEnded = true), child.kill()) } : null],
    });
    // As the real daemon: the source hash is recorded before it listens.
    writeFileSync(join(home, 'daemon-source-hash'), `${h.hash}\n`);
    void daemon.listen(home);
    return child;
  };
});

afterEach(async () => {
  for (const channel of channels.splice(0)) (channel.stdin as Writable).destroy();
  await stopLocalMuxOwners();
  await old.close();
  for (const entry of started) await entry.daemon.close();
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  vi.restoreAllMocks();
  rmSync(home, { recursive: true, force: true });
});

describe('a local daemon of another build that holds no pane', () => {
  it('is stopped through its own shutdown and replaced by the new build: the same launch attaches and a create succeeds', async () => {
    await oldDaemon();
    const channel = await launch();
    // Asked to hand over, then to stop, in that order, on one connection; never anything else.
    expect(methods(old)).toEqual(['pane.respawn', 'mux.upgrade', 'mux.shutdown']);
    expect(old.stopped).toBe(true);
    expect(started).toHaveLength(1);
    expect(recordedHash()).toBe('hash-new');
    await createOver(channel, 't1');
    expect([...started[0]!.daemon.panes.values()].map((p) => p.key)).toEqual(['t1']);
    expect(old.panes.size).toBe(0);
    // A daemon proven to keep specs leaves no marker.
    expect(existsSync(markerPath())).toBe(false);
    // The next launch finds the new build's daemon: nothing is upgraded, stopped or started again.
    await launch();
    expect(started).toHaveLength(1);
    expect(methods(started[0]!.daemon)).not.toContain('mux.upgrade');
    expect(methods(started[0]!.daemon)).not.toContain('mux.shutdown');
  });

  it('starts the new daemon as on a home with none: same arguments, the app-owned environment, no callback variable', async () => {
    process.env['AC_MUX_ENV_PROBE'] = 'kept';
    process.env['COCKPIT_CALLBACK_SOCK'] = '/tmp/outer.sock';
    process.env['COCKPIT_CLI'] = '/outer/cockpit';
    await oldDaemon();
    await launch();
    expect(started).toHaveLength(1);
    expect(started[0]!.file).toBe(binary);
    expect(started[0]!.args).toEqual(['--home', home]);
    const env = started[0]!.env!;
    expect(Object.keys(env).filter((n) => n.startsWith('COCKPIT_CALLBACK_') || n === 'COCKPIT_CLI')).toEqual([]);
    expect(env).toMatchObject({ COCKPIT_MUX_HOME: home, COCKPIT_MUX_BIN: binary, AC_MUX_ENV_PROBE: 'kept' });
  });

  it('two launches at once stop and start it once, and both attach to the new daemon', async () => {
    await oldDaemon();
    const [a, b] = await Promise.all([launch(), launch()]);
    expect(methods(old).filter((m) => m === 'mux.upgrade')).toHaveLength(1);
    expect(methods(old).filter((m) => m === 'mux.shutdown')).toHaveLength(1);
    expect(started).toHaveLength(1);
    await createOver(a, 'a');
    await createOver(b, 'b');
    expect([...started[0]!.daemon.panes.values()].map((p) => p.key).sort()).toEqual(['a', 'b']);
  });

  it('counts as stopped when the answer is lost with the channel, once nothing answers on the socket', async () => {
    await oldDaemon();
    old.dropShutdownAnswer = true;
    const channel = await launch();
    expect(started).toHaveLength(1);
    await createOver(channel, 't1');
    expect(started[0]!.daemon.panes.size).toBe(1);
  });

  it('removes a socket the stopped daemon left behind before the start, so the new daemon is what gets attached', async () => {
    await oldDaemon();
    const path = localMuxSocketPath(home);
    // A daemon that stops listening without removing its socket: a process binds the path and is killed outright.
    old.onShutdown = () => {
      spawnSync(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(path)}, () => process.kill(process.pid, 'SIGKILL'))`]);
      expect(statSync(path).isSocket()).toBe(true);
    };
    const channel = await launch();
    expect(started).toHaveLength(1);
    await createOver(channel, 't1');
    expect(started[0]!.daemon.panes.size).toBe(1);
  });

  it('settles the marker of a daemon it could not prove against the new one: a terminal opened afterwards is not a window from before', async () => {
    await oldDaemon();
    old.respawn = 'old';
    let markedAtHandoff: unknown;
    const onRequest = old.handle;
    old.handle = (method, projectId, data) => {
      if (method === 'mux.upgrade') markedAtHandoff = existsSync(markerPath()) ? JSON.parse(readFileSync(markerPath(), 'utf8')) : null;
      return onRequest(method, projectId, data);
    };
    const channel = await launch();
    // Written pending before the handoff was asked, as for any daemon that cannot be proven.
    expect(markedAtHandoff).toEqual({ v: 1, panes: null });
    // No pane survived the restart, so nothing is left to count and the marker is gone.
    expect(existsSync(markerPath())).toBe(false);
    await createOver(channel, 'plain');
    await expect(readMarked()).resolves.toEqual([]);
  });

  it('an ephemeral run releases its lease on the stopped daemon and holds one on the new', async () => {
    process.env['COCKPIT_MUX_EPHEMERAL'] = '1';
    h.hash = 'hash-a';
    await launch();
    expect(started).toHaveLength(1);
    expect(started[0]!.args).toEqual(['--home', home, '--owner-fd=3']);
    // The build's binary changed under the running app (a development rebuild): the daemon is of another build now.
    h.hash = 'hash-b';
    started[0]!.daemon.fail = { method: 'mux.upgrade', error: IDLE };
    const channel = await launch();
    expect(started).toHaveLength(2);
    expect(started[0]!.daemon.stopped).toBe(true);
    expect(started[0]!.ownerEnded).toBe(true);
    expect(started[1]!.args).toEqual(['--home', home, '--owner-fd=3']);
    expect(started[1]!.ownerEnded).toBe(false);
    await createOver(channel, 't1');
    expect(started[1]!.daemon.panes.size).toBe(1);
    await stopLocalMuxOwners();
    expect(started[1]!.ownerEnded).toBe(true);
  });
});

describe('a handoff the daemon rejects for any other reason', () => {
  it('stays an error: the old daemon keeps serving, no shutdown is sent and nothing is started', async () => {
    for (const error of [
      'mux handoff cannot transfer exited pane pane-3',
      'mux handoff rejected: unsupported manifest version 7',
      // Near the idle answer, not it: only the exact text restarts.
      `${IDLE} (0 found)`,
      `mux handoff rejected: ${IDLE}`,
      LIVE_SESSIONS,
    ]) {
      await oldDaemon();
      old.fail = { method: 'mux.upgrade', error };
      await expect(launch(), error).rejects.toThrow(error);
      expect(methods(old), error).toEqual(['pane.respawn', 'mux.upgrade']);
      expect(old.stopped).toBe(false);
      expect(started).toEqual([]);
      expect(recordedHash()).toBe('hash-old');
      // Still the daemon that serves the home.
      const still = await connectRunningLocalMux(home);
      expect(still).not.toBeNull();
      (still!.stdin as Writable).destroy();
      await old.close();
      old = fakeMuxSocketDaemon();
    }
  });

  it('a handoff that is never answered is not the idle answer: nothing is stopped', async () => {
    await oldDaemon();
    old.fail = null;
    old.hang = 'mux.upgrade';
    await expect(liveUpgradeLocalMux(home, localMuxSocketPath(home), binary, 'hash-new', { probeMs: 200, upgradeMs: 200 })).rejects.toThrow(
      /live handoff timed out/,
    );
    expect(methods(old)).toEqual(['pane.respawn', 'mux.upgrade']);
    expect(old.stopped).toBe(false);
  });

  it('a daemon with a pane is handed off live as before: never stopped, nothing started', async () => {
    await oldDaemon();
    old.fail = null;
    old.put({ projectId: 'p1', key: 't', exited: false, kind: 'terminal' });
    await launch();
    expect(old.upgrades).toEqual([{ binary_path: binary, source_hash: 'hash-new' }]);
    expect(methods(old)).not.toContain('mux.shutdown');
    expect(old.stopped).toBe(false);
    expect(started).toEqual([]);
  });
});

describe('an idle daemon that does not stop', () => {
  it('refuses the shutdown because a pane appeared since: the refusal is the error and the daemon keeps serving', async () => {
    await oldDaemon();
    // Opened by another client between the handoff answer and the shutdown.
    const pane = old.put({ projectId: 'p2', key: 'late', exited: false, kind: 'terminal' });
    await expect(launch()).rejects.toThrow(new RegExp(`did not stop for the new version \\(${LIVE_SESSIONS}\\)`));
    expect(methods(old)).toEqual(['pane.respawn', 'mux.upgrade', 'mux.shutdown']);
    expect(old.stopped).toBe(false);
    expect(started).toEqual([]);
    expect(recordedHash()).toBe('hash-old');
    expect(old.panes.get(pane.sessionId)).toBe(pane);
    // The next launch hands that pane off live.
    old.fail = null;
    await launch();
    expect(old.upgrades).toHaveLength(1);
    expect(started).toEqual([]);
  });

  it('accepts the shutdown and still answers: an error, and no second daemon is started beside it', async () => {
    await oldDaemon();
    // Answers "stopped" and keeps listening.
    old.reply = { method: 'mux.shutdown', value: {} };
    await expect(
      liveUpgradeLocalMux(home, localMuxSocketPath(home), binary, 'hash-new', { probeMs: 200, upgradeMs: 500, stopMs: 300 }),
    ).rejects.toThrow(/still answers/);
    expect(started).toEqual([]);
    const still = await connectRunningLocalMux(home);
    expect(still).not.toBeNull();
    (still!.stdin as Writable).destroy();
  });

  it('accepts the shutdown and its socket then cannot be reached for another reason: not known stopped, an error', async () => {
    await oldDaemon();
    old.reply = { method: 'mux.shutdown', value: {} };
    const handle = old.handle;
    old.handle = (method, projectId, data) => {
      // From the shutdown on, every connect fails with something that is neither "no socket" nor "refused".
      if (method === 'mux.shutdown') {
        vi.spyOn(Socket.prototype, 'connect').mockImplementation(function (this: Socket) {
          process.nextTick(() => this.emit('error', Object.assign(new Error('connect EACCES'), { code: 'EACCES' })));
          return this;
        });
      }
      return handle(method, projectId, data);
    };
    await expect(
      liveUpgradeLocalMux(home, localMuxSocketPath(home), binary, 'hash-new', { probeMs: 200, upgradeMs: 500, stopMs: 300 }),
    ).rejects.toThrow(/still answers/);
    expect(started).toEqual([]);
  });
});

describe('the idle answer both launchers recognize', () => {
  const source = (path: string) => readFileSync(join(process.cwd(), 'cockpit-mux', path), 'utf8');

  it('is the daemon\'s own text, returned unwrapped by mux.upgrade', () => {
    expect(MUX_IDLE_HANDOFF_REFUSAL).toBe(IDLE);
    // The refusal of a daemon with no session at all.
    expect(source('daemon/handoff_prepare.go')).toMatch(
      new RegExp(`if len\\(operations\\.sessions\\) == 0 \\{\\s+operations\\.mu\\.Unlock\\(\\)\\s+return nil, fmt\\.Errorf\\("${IDLE}"\\)`),
    );
    // mux.upgrade passes PrepareHandoff's error on as it is: a wrapped text would no longer be recognized.
    expect(source('cmd/cockpit-mux/main.go')).toMatch(/prepared, err := operations\.PrepareHandoff\(context\)\s+if err != nil \{\s+return nil, err\s+\}/);
    // The shutdown guard that proves "no live pane".
    expect(source('daemon/operations.go')).toContain(`errors.New("${LIVE_SESSIONS}")`);
  });
});

describe('the pending marker after an idle restart', () => {
  it('is settled against the new daemon, never cleared blindly', async () => {
    await oldDaemon();
    old.respawn = 'old';
    const base = h.spawn!;
    h.spawn = (file, args, options) => {
      const child = base(file, args, options);
      started[started.length - 1]!.daemon.put({ projectId: 'p9', key: 'recovered', exited: true, kind: 'terminal' });
      return child;
    };
    await launch();
    expect(existsSync(markerPath())).toBe(true);
    const marked = JSON.parse(readFileSync(markerPath(), 'utf8'));
    expect(marked.panes).toHaveLength(1);
    await expect(readMarked()).rejects.toThrow();
  });
});
