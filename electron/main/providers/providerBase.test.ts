/**
 * The contract LocalProvider and RemoteProvider share through ProviderBase (./providerBase.ts), run over both: every
 * read reaches the project's read surface, every mux pass-through reaches its terminal manager, and the explicit mux
 * shutdown latch behaves as the four fixes that were once written twice (once per provider) made it behave:
 *
 * - a manager created while latched is held, and the explicit connect() lifts the latch (ff6ee013);
 * - an open still launching is shut down on its channel, with no channel only local probes, and only the managers that
 *   were shut down are dropped (ae839446);
 * - a project latched because another project stopped its daemon drops that daemon's channel and terminals (dfb43968);
 * - the channel's reconnect cycle reaches the project's machine by the project's kind (6fe080f1).
 *
 * The daemon is a fake counting launches (local: the launcher; remote: a fake host whose mux launcher reaches it). No
 * SSH, no real mux home. The per-provider residency suites (local/muxResident.test.ts, remote/muxResident.test.ts)
 * cover more cases of each.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DuplexChannel } from './remote/transportTypes';
import type { FakeMuxDaemon } from './remote/fakeMuxDaemon';
import type { MuxShutdownOutcome, RemoteConnectionSpec, WorkspaceProvider } from './types';
import type { LocationReadMethod } from '../locations/types';

const hoisted = vi.hoisted(() => ({
  settings: {
    terminalBackend: 'cockpit-mux',
    muxPersistScrollback: true,
    muxScrollbackLines: 10_000,
    devEnv: { mode: 'none', memoryMaxMb: 16384 },
  },
  daemon: null as null | FakeMuxDaemon,
  pool: null as unknown,
  /** When set, replaces the shared shutdown helper's body (the provider's own bookkeeping is what is under test). */
  interceptShutdown: null as null | (() => Promise<MuxShutdownOutcome>),
}));

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('../config', () => ({ loadSettings: () => hoisted.settings }));
vi.mock('./local/mux', () => ({
  LocalMuxLauncher: class {
    launch(): Promise<DuplexChannel> {
      return hoisted.daemon!.launch();
    }
    connectExisting(): Promise<DuplexChannel | null> {
      return hoisted.daemon!.connectExisting();
    }
  },
  localMuxHome: () => '/fake/mux-home',
  stopLocalMuxOwners: async () => {},
}));
vi.mock('./remote/sshConfigResolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./remote/sshConfigResolve')>()),
  resolveSshConfig: () => ({}),
}));
// The real shared pool over fake physical connections: a remote project connects (one fake helper per host).
vi.mock('./remote/transportFactory', async () => {
  const { SharedHostTransport } = await import('./remote/sharedTransport');
  return { createRemoteTransport: () => new SharedHostTransport(hoisted.pool as never) };
});
vi.mock('./remote/muxConnection', async (importOriginal) => {
  const real = await importOriginal<typeof import('./remote/muxConnection')>();
  return {
    ...real,
    shutdownMuxLatched: (...args: Parameters<typeof real.shutdownMuxLatched>) =>
      hoisted.interceptShutdown ? hoisted.interceptShutdown() : real.shutdownMuxLatched(...args),
  };
});

import { fakeMuxDaemon } from './remote/fakeMuxDaemon';
import { fakeHelperLauncher, noopEnvLauncher } from './remote/fakeHostHelper';
import { fakeWireFactory } from './remote/fakeHostWire';
import { HostConnectionManager } from './remote/hostConnection';
import { HostLinkPool } from './remote/hostLink';
import { LocalProvider } from './local/index';
import { RemoteProvider } from './remote/index';

const SPEC: RemoteConnectionSpec = {
  kind: 'remote',
  host: 'example.invalid',
  user: 'deploy',
  port: 22,
  remotePath: '/srv/repo',
};

type Provider = LocalProvider | RemoteProvider;

/** The base's state, as the tests reach it (protected in TypeScript, plain fields at run time). */
interface Internals {
  reads: unknown;
  muxTerminals: unknown;
  muxConnectionManager: ({ isOpen(): boolean; close(): void } & Record<string, unknown>) | null;
  muxTerminalManager(): unknown;
  closeMux(): void;
}
const internals = (p: Provider): Internals => p as unknown as Internals;

let hosts: HostConnectionManager;
const providers: Provider[] = [];

interface Subject {
  kind: 'local' | 'remote';
  /** A connected project. */
  make(id: string): Promise<Provider>;
}
const SUBJECTS: Subject[] = [
  {
    kind: 'local',
    make: async (id) => {
      const p = new LocalProvider(id, '/repo');
      providers.push(p);
      return p;
    },
  },
  {
    kind: 'remote',
    make: async (id) => {
      const p = new RemoteProvider(id, SPEC, { hosts });
      providers.push(p);
      await p.connect();
      return p;
    },
  },
];

beforeEach(() => {
  hoisted.daemon = fakeMuxDaemon();
  hoisted.interceptShutdown = null;
  hoisted.pool = new HostLinkPool({ createConnection: fakeWireFactory().createConnection });
  hosts = new HostConnectionManager({
    createLauncher: fakeHelperLauncher().createLauncher,
    createEnvLauncher: () => noopEnvLauncher(),
    createMuxLauncher: () => ({
      launch: async () => ({ channel: await hoisted.daemon!.launch() }),
    }),
  });
  for (const level of ['info', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(async () => {
  hoisted.interceptShutdown = null;
  for (const p of providers.splice(0)) await p.disconnect().catch(() => undefined);
  vi.restoreAllMocks();
});

/** Each read method with arguments that name every parameter (so a dropped or reordered one shows). */
const READ_CALLS: Record<LocationReadMethod, unknown[]> = {
  listWorktrees: [],
  getChangeset: ['/wt', 'main'],
  getFileDiff: ['/wt', 'a.txt', 'main'],
  getDiffBundle: ['/wt', 'a.txt', 'main'],
  resolveBranchPoint: ['/wt'],
  readFile: ['a.txt', { worktreePath: '/wt', ref: 'HEAD' }],
  stat: ['a.txt'],
  listDir: ['src', '/wt'],
  resolvePath: ['a.txt', { worktreePath: '/wt' }],
  readFileBytes: ['a.png', { worktreePath: '/wt', ref: 'HEAD' }],
  exportFile: ['a.bin', '/dest/a.bin', { worktreePath: '/wt' }],
  detectBeads: ['/base'],
  getTaskGraph: ['/base'],
  getTask: ['bd-1', '/base'],
  beadsClose: ['bd-1', 'done', '/base'],
  beadsReopen: ['bd-1', '/base'],
  beadsComment: ['bd-1', 'a note', '/base'],
  beadsCreate: [{ title: 't', issueType: 'task', priority: 2 }, '/base'],
  beadsListComments: ['bd-1', '/base'],
};

/** Each mux pass-through: its arguments, the manager method it reaches, and whether it answers the manager's value. */
const MUX_CALLS: Array<[keyof WorkspaceProvider, unknown[], string, boolean]> = [
  ['splitMuxTerminal', ['t1', 't2', 'vertical'], 'split', true],
  ['writeTerminal', ['t1', 'ls\r', 'paste'], 'write', false],
  ['resizeTerminal', ['t1', 80, 24], 'resize', false],
  ['scrollbackTerminal', ['t1', 100, 50], 'scrollback', true],
  ['setTerminalBroadcast', ['t1', true], 'setBroadcast', false],
  ['setTerminalBroadcastScope', ['t1', 'session'], 'setBroadcastScope', false],
  ['closeTerminal', ['t1', { kill: true }], 'close', false],
  ['listTerminals', [], 'listSessions', true],
  ['listMuxSessions', [], 'listMuxSessions', true],
  ['listMuxTopology', [], 'listMuxTopology', true],
  ['selectMuxWindow', ['s1', 'w1'], 'selectMuxWindow', true],
  ['selectMuxPane', ['s1', 'w1', 'p1'], 'selectMuxPane', true],
  ['zoomMuxPane', ['s1', 'w1', null], 'zoomMuxPane', true],
  ['resizeMuxSplit', ['s1', 'w1', 'p1', 0.4], 'resizeMuxSplit', true],
  ['destroyMuxWindow', ['s1', 'w1'], 'destroyWindow', true],
  ['moveMuxWindow', ['w1', 'other'], 'moveWindow', true],
  ['destroyMuxSession', ['s1'], 'destroySession', false],
  ['pinMuxSession', ['s1', true], 'pinSession', false],
];

/** A terminal manager that records every call and answers each with a value naming the method; holds only `t1`. */
function recordingManager(): {
  manager: Record<string, unknown>;
  calls: Array<[string, unknown[]]>;
} {
  const calls: Array<[string, unknown[]]> = [];
  const manager = new Proxy({} as Record<string, unknown>, {
    get: (_target, name) => {
      if (name === 'then') return undefined;
      if (name === 'has') return (id: string) => id === 't1';
      if (name === 'closeAll') return () => undefined;
      return (...args: unknown[]) => {
        calls.push([String(name), args]);
        return Promise.resolve(`answer:${String(name)}`);
      };
    },
  });
  return { manager, calls };
}

const call = (p: Provider, method: string, args: unknown[]): Promise<unknown> =>
  (p as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[method]!(...args);

describe.each(SUBJECTS)('ProviderBase contract ($kind provider)', (subject) => {
  it('every read goes to the read surface with its arguments and answers its value', async () => {
    const p = await subject.make('p1');
    const calls: Array<[string, unknown[]]> = [];
    internals(p).reads = new Proxy(
      {},
      {
        get:
          (_target, name) =>
          (...args: unknown[]) => {
            calls.push([String(name), args]);
            return Promise.resolve(`read:${String(name)}`);
          },
      },
    );
    for (const [method, args] of Object.entries(READ_CALLS)) {
      await expect(call(p, method, args)).resolves.toBe(`read:${method}`);
    }
    expect(calls).toEqual(Object.entries(READ_CALLS));
  });

  it('every mux pass-through reaches the terminal manager with its arguments', async () => {
    const p = await subject.make('p1');
    const { manager, calls } = recordingManager();
    internals(p).muxTerminals = manager;
    internals(p).muxTerminalManager = () => manager;
    for (const [method, args, target, answers] of MUX_CALLS) {
      calls.length = 0;
      const result = await call(p, method, args);
      expect(calls, method).toEqual([[target, args]]);
      if (answers) expect(result, method).toBe(`answer:${target}`);
      else expect(result, method).toBeUndefined();
    }
  });

  it('a write, resize or broadcast change for a terminal it does not hold is a no-op and creates no manager', async () => {
    const p = await subject.make('p1');
    const create = vi.fn();
    internals(p).muxTerminalManager = create;
    // No manager yet: nothing is created, and the Sessions list is empty.
    await p.writeTerminal('t9', 'x');
    await p.resizeTerminal('t9', 80, 24);
    await p.setTerminalBroadcast('t9', true);
    await p.setTerminalBroadcastScope('t9', 'window');
    await expect(p.listMuxSessions()).resolves.toEqual([]);
    expect(create).not.toHaveBeenCalled();
    // A manager that does not hold the terminal is not asked either.
    const { manager, calls } = recordingManager();
    internals(p).muxTerminals = manager;
    await p.writeTerminal('t9', 'x');
    await p.resizeTerminal('t9', 80, 24);
    await p.setTerminalBroadcast('t9', true);
    await p.setTerminalBroadcastScope('t9', 'window');
    expect(calls).toEqual([]);
    expect(create).not.toHaveBeenCalled();
  });

  it('after a shutdown that stopped the daemon, a manager created later is held and the next connect lifts it', async () => {
    const p = await subject.make('p1');
    const daemon = hoisted.daemon!;
    await p.listMuxTopology();
    expect(daemon.launches).toBe(1);

    await expect(p.shutdownMux()).resolves.toBe('stopped');
    expect(daemon.running).toBe(false);
    // The stopped managers were dropped; the on-demand read builds new ones, held by the latch: no launch.
    expect(internals(p).muxConnectionManager).toBeNull();
    expect(internals(p).muxTerminals).toBeNull();
    await expect(p.listMuxTopology()).rejects.toThrow(/shut down/);
    expect(daemon.launches).toBe(1);

    await p.connect();
    await expect(p.listMuxTopology()).resolves.toMatchObject({ sessions: [] });
    expect(daemon.launches).toBe(2);
  });

  it('releaseMuxShutdown lifts the latch on the held manager', async () => {
    const p = await subject.make('p1');
    const daemon = hoisted.daemon!;
    await p.listMuxTopology();
    await p.shutdownMux();
    await expect(p.listMuxTopology()).rejects.toThrow(/shut down/);
    p.releaseMuxShutdown();
    await expect(p.listMuxTopology()).resolves.toMatchObject({ sessions: [] });
    expect(daemon.launches).toBe(2);
  });

  it('releaseMuxShutdown clears the latch flag itself: a manager created after the release is not held', async () => {
    const p = await subject.make('p1');
    const daemon = hoisted.daemon!;
    await p.listMuxTopology();
    await p.shutdownMux();
    await expect(p.listMuxTopology()).rejects.toThrow(/shut down/);
    p.releaseMuxShutdown();
    // Drop the channel without the explicit connect() (which would lift the flag itself): the next read builds a
    // fresh manager, held only if the flag is still set.
    internals(p).closeMux();
    expect(internals(p).muxConnectionManager).toBeNull();
    await expect(p.listMuxTopology()).resolves.toMatchObject({ sessions: [] });
    expect(daemon.launches).toBe(2);
  });

  it('a shutdown while the open is still launching stops the daemon on that channel', async () => {
    const daemon = hoisted.daemon!;
    const proceed = daemon.gateNextLaunch();
    const p = await subject.make('p1');
    const read = p.listMuxTopology().catch((error: unknown) => error);
    await vi.waitFor(() => expect(daemon.launches).toBe(1));
    const shutdown = p.shutdownMux();
    proceed();
    await expect(shutdown).resolves.toBe('stopped');
    await read;
    expect(daemon.probes).toBe(0);
    expect(daemon.methods).toContain('mux.shutdown');
    expect(daemon.running).toBe(false);
    expect(daemon.launches).toBe(1);
  });

  it('with no channel, only a local project reaches a running daemon (a probe, never a launch)', async () => {
    const daemon = hoisted.daemon!;
    // Started by something else (another project, or before this provider opened anything).
    (await daemon.launch()).stdin.end();
    const p = await subject.make('p1');
    if (subject.kind === 'local') {
      await expect(p.shutdownMux()).resolves.toBe('stopped');
      expect(daemon.probes).toBe(1);
      expect(daemon.methods).toEqual(['mux.shutdown']);
      expect(daemon.running).toBe(false);
      await expect(p.listMuxTopology()).rejects.toThrow(/shut down/);
    } else {
      await expect(p.shutdownMux()).resolves.toBe('not-open');
      expect(daemon.probes).toBe(0);
      expect(daemon.methods).toEqual([]);
      expect(daemon.running).toBe(true);
      // The per-daemon settlement (shutdownMuxDaemons) releases a daemon nobody stopped; the project then opens its
      // channel on demand as before.
      p.releaseMuxShutdown();
      await expect(p.listMuxTopology()).resolves.toMatchObject({ sessions: [] });
    }
    expect(daemon.launches).toBe(1);
  });

  it('a refusal keeps the project working, unlatched', async () => {
    const p = await subject.make('p1');
    const daemon = hoisted.daemon!;
    await p.listMuxTopology();
    const channel = internals(p).muxConnectionManager;
    daemon.refuseShutdown = 'mux shutdown refused while live sessions exist';
    await expect(p.shutdownMux()).rejects.toThrow(/refused/);
    expect(internals(p).muxConnectionManager).toBe(channel);
    await expect(p.listMuxTopology()).resolves.toMatchObject({ sessions: [] });
    expect(daemon.running).toBe(true);
    expect(daemon.launches).toBe(1);
  });

  it('a stopped shutdown drops only the managers it shut down, never ones put in place during the await', async () => {
    const p = await subject.make('p1');
    await p.listMuxTopology();
    const shutDown = {
      terminals: internals(p).muxTerminals,
      connection: internals(p).muxConnectionManager,
    };
    let finish!: (outcome: MuxShutdownOutcome) => void;
    hoisted.interceptShutdown = () => new Promise((resolve) => (finish = resolve));

    const pending = p.shutdownMux();
    // A disconnect and connect during the await put new managers in place.
    const replaced = {
      terminals: { closeAll: () => undefined },
      connection: { close: () => undefined },
    };
    internals(p).muxTerminals = replaced.terminals;
    internals(p).muxConnectionManager = replaced.connection as never;
    finish('stopped');
    await expect(pending).resolves.toBe('stopped');
    expect(internals(p).muxTerminals).toBe(replaced.terminals);
    expect(internals(p).muxConnectionManager).toBe(replaced.connection);

    // Unreplaced, the ones it shut down go.
    internals(p).muxTerminals = shutDown.terminals;
    internals(p).muxConnectionManager = shutDown.connection;
    hoisted.interceptShutdown = () => Promise.resolve('stopped');
    await expect(p.shutdownMux()).resolves.toBe('stopped');
    expect(internals(p).muxTerminals).toBeNull();
    expect(internals(p).muxConnectionManager).toBeNull();
    (shutDown.terminals as { closeAll(): void }).closeAll();
    shutDown.connection!.close();
  });

  it('a shutdown that stopped nothing leaves the managers in place', async () => {
    const p = await subject.make('p1');
    await p.listMuxTopology();
    const before = {
      terminals: internals(p).muxTerminals,
      connection: internals(p).muxConnectionManager,
    };
    for (const outcome of ['not-running', 'not-open'] as const) {
      hoisted.interceptShutdown = () => Promise.resolve(outcome);
      await expect(p.shutdownMux()).resolves.toBe(outcome);
      expect(internals(p).muxTerminals).toBe(before.terminals);
      expect(internals(p).muxConnectionManager).toBe(before.connection);
    }
  });

  it('latched because another project stopped the daemon: its channel and terminals go, nothing opens until released', async () => {
    const p = await subject.make('p1');
    const daemon = hoisted.daemon!;
    await p.listMuxTopology();
    const channel = internals(p).muxConnectionManager!;
    expect(channel.isOpen()).toBe(true);

    p.latchMuxShutdown();
    expect(channel.isOpen()).toBe(false);
    expect(internals(p).muxConnectionManager).toBeNull();
    expect(internals(p).muxTerminals).toBeNull();
    expect(daemon.methods).not.toContain('mux.shutdown');
    await expect(p.listMuxTopology()).rejects.toThrow(/shut down/);
    expect(daemon.launches).toBe(1);

    p.releaseMuxShutdown();
    await expect(p.listMuxTopology()).resolves.toMatchObject({ sessions: [] });
  });

  it("the channel's reconnect cycle reaches the project's machine by the project's kind", async () => {
    const p = await subject.make('p1');
    internals(p).muxTerminalManager();
    const hooks = internals(p).muxConnectionManager as unknown as {
      onReconnecting(): void;
      onReattached(): void;
      onReattachExhausted(): void;
    };
    expect(p.status().state).toBe('connected');
    hooks.onReconnecting();
    expect(p.status().state).toBe('reconnecting');
    hooks.onReattached();
    expect(p.status().state).toBe('connected');
    hooks.onReconnecting();
    hooks.onReattachExhausted();
    expect(p.status()).toMatchObject({
      state: 'failed',
      detail: subject.kind === 'local' ? 'local cockpit-mux daemon lost' : 'mux channel lost',
    });
    // A local project short-circuits back to connected once its channel works; a remote one stays failed until the
    // user reconnects.
    hooks.onReattached();
    expect(p.status().state).toBe(subject.kind === 'local' ? 'connected' : 'failed');
  });
});

describe('a harness window asked of main (createMuxWindow)', () => {
  it('a remote project refuses one whose executable main did not resolve on the host, before the daemon is reached (T19)', async () => {
    const provider = (await SUBJECTS[1]!.make('p-harness')) as RemoteProvider;
    const launches = vi.spyOn(internals(provider), 'muxTerminalManager');
    const harness = { harness: 'claude', cwd: '/srv/repo' } as const;
    await expect(provider.createMuxWindow('t-new', '/srv/repo', harness)).rejects.toThrow(/path on this host is not known/);
    await expect(provider.openTerminal({ key: 't-new', cols: 80, rows: 24, harness })).rejects.toThrow(/path on this host/);
    await expect(provider.newMuxWindow('t0', 't-new', undefined, harness)).rejects.toThrow(/path on this host/);
    await expect(
      provider.resumeHarnessTerminal('t-new', { harness: 'claude', sessionId: 's', cwd: '/srv/repo' }),
    ).rejects.toThrow(/path on this host/);
    expect(launches).not.toHaveBeenCalled();
  });

  it('a remote project passes a resolved one to its host\'s terminals', async () => {
    const provider = (await SUBJECTS[1]!.make('p-harness')) as RemoteProvider;
    const { manager, calls } = recordingManager();
    internals(provider).muxTerminals = manager;
    internals(provider).muxTerminalManager = () => manager;
    const harness = { harness: 'claude', cwd: '/srv/repo', exe: '/opt/claude' } as const;
    await provider.createMuxWindow('t-new', '/srv/repo', harness);
    await provider.newMuxWindow('t0', 't-new2', undefined, harness);
    await provider.openTerminal({ key: 't-new3', cols: 80, rows: 24, harness });
    expect(calls.map(([, args]) => JSON.stringify(args)).filter((a) => a.includes('/opt/claude'))).toHaveLength(3);
  });

  it('a remote project offers a harness window only where its daemon can respawn a pane, and reads it only while connected', async () => {
    const provider = (await SUBJECTS[1]!.make('p-harness')) as RemoteProvider;
    const manager = {
      canRespawn: vi.fn(async (): Promise<boolean | null> => true),
      harnessInfo: vi.fn(async () => ({ harness: 'codex' as const, resume: 'thread-1', cwd: '/srv/repo', recovered: true })),
      resumeHarness: vi.fn(async () => undefined),
    };
    internals(provider).muxTerminalManager = () => manager;
    await expect(provider.harnessTerminalSupport()).resolves.toEqual({ open: true, resume: true });
    manager.canRespawn.mockResolvedValueOnce(false);
    await expect(provider.harnessTerminalSupport()).resolves.toEqual({ open: false, resume: false });
    manager.canRespawn.mockResolvedValueOnce(null);
    await expect(provider.harnessTerminalSupport()).resolves.toEqual({ open: false, resume: false, resumeUnknown: true });
    manager.canRespawn.mockRejectedValueOnce(new Error('mux channel closed'));
    await expect(provider.harnessTerminalSupport()).resolves.toEqual({ open: false, resume: false, resumeUnknown: true });
    await expect(provider.harnessTerminalInfo('t1')).resolves.toEqual({
      harness: 'codex', sessionId: 'thread-1', cwd: '/srv/repo', recovered: true,
    });
    const expected = { harness: 'codex' as const, sessionId: 'thread-1', cwd: '/srv/repo', exe: '/opt/codex' };
    await provider.resumeHarnessTerminal('t1', expected);
    expect(manager.resumeHarness).toHaveBeenCalledWith('t1', expected);

    await provider.disconnect();
    manager.canRespawn.mockClear();
    await expect(provider.harnessTerminalSupport()).resolves.toEqual({ open: false, resume: false });
    expect(manager.canRespawn).not.toHaveBeenCalled();
    await expect(provider.harnessTerminalInfo('t1')).rejects.toThrow(/not connected/);
  });
});
