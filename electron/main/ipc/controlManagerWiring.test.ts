/**
 * Behavior of the IPC handlers around callback injection, driven through the
 * real `registerIpc` with its collaborators replaced by recorders:
 *
 *  - A local session reports `connected` BEFORE its callback socket is bound, and
 *    the renderer's terminal and control-mode IPC addresses the provider directly
 *    (not through `SessionManager.open()`). Every local creation/attach handler
 *    must therefore wait for `sessionManager.callbackReady()` BEFORE it builds or
 *    opens anything, or an attach could carry no socket and the server-wide
 *    `update-environment` entries would strip the values the session already held.
 *    A remote session has nothing to wait for.
 *  - The lazily created control-mode manager takes its `deterministicSessionNames`
 *    gate from ONE settings read at creation, and is discarded and rebuilt (with a
 *    NEW read) on `tmuxControl.close` and on eviction.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

interface FakeManager {
  opens: unknown[];
  closes: number;
  listeners: Array<(n: { type: string; [key: string]: unknown }) => void>;
  open(opts: unknown): void;
  close(): void;
  killSession(): void;
  sessionName(): string;
  onNotification(fn: (n: { type: string; [key: string]: unknown }) => void): () => void;
  command(): Promise<{ num: number; error: boolean; lines: string[] }>;
}

const h = vi.hoisted(() => {
  const state = {
    handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
    evictionListeners: [] as Array<(projectId: string) => void>,
    // `deterministicSessionNames` is read through a counting getter (see `setting`).
    settings: { deterministicSessionNames: false, tmuxPauseMode: false, terminalBackend: 'control-mode' as string },
    gateReads: 0,
    sessions: new Map<string, unknown>(),
    active: null as string | null,
    readiness: new Map<string, Promise<void>>(),
    readyCalls: [] as string[],
    // What main pushed to the renderer window, and each project's connection state (connected unless set).
    sent: [] as Array<{ channel: string; payload: unknown }>,
    states: new Map<string, string>(),
    created: [] as Array<{
      input: {
        projectId: string;
        rootPath: string;
        deterministicSessionNames: boolean;
        callbackEnvironment: { projectId?: string };
      };
      mgr: unknown;
    }>,
  };
  class RemoteProvider {
    readonly kind = 'remote' as const;
    readonly manager = {
      opens: 0,
      listeners: [] as Array<(n: { type: string; [key: string]: unknown }) => void>,
      open: async (): Promise<void> => {
        this.manager.opens += 1;
      },
      close: (): void => undefined,
      onNotification: (fn: (n: { type: string; [key: string]: unknown }) => void): (() => void) => {
        this.manager.listeners.push(fn);
        return () => undefined;
      },
      command: async () => ({ num: 0, error: false, lines: [] as string[] }),
      onOutputActivity: undefined as undefined | (() => void),
      onUnresponsive: undefined as undefined | (() => void),
    };
    readonly openTerminal = vi.fn(async (opts: { key?: string }) => ({ id: opts.key ?? 't' }));
    readonly closeTmuxControl = vi.fn(async (_opts: { kill: boolean }) => undefined);
    constructor(readonly projectId: string) {}
    tmuxControl() {
      return this.manager;
    }
    tmuxControlSessionName(): string {
      return `agent-cockpit-${this.projectId}`;
    }
    onTerminalData = (): (() => void) => () => undefined;
    onTerminalExit = (): (() => void) => () => undefined;
  }
  return { ...state, RemoteProvider };
});

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  ipcMain: {
    handle: (channel: string, fn: (e: unknown, req?: unknown) => Promise<unknown>) => {
      h.handlers.set(channel, fn);
    },
  },
}));
vi.mock('../providers', () => ({
  sessionManager: {
    setStatusListener: () => undefined,
    setWatchListener: () => undefined,
    onEviction: (fn: (projectId: string) => void) => {
      h.evictionListeners.push(fn);
      return () => undefined;
    },
    get: (id: string) => h.sessions.get(id),
    listOpen: () => [...h.sessions.keys()],
    getActive: () => (h.active ? h.sessions.get(h.active) : undefined),
    callbackReady: (id: string) => {
      h.readyCalls.push(id);
      return h.readiness.get(id) ?? Promise.resolve();
    },
    touch: () => undefined,
    statusOf: (id: string) => ({ state: h.states.get(id) ?? 'connected' }),
  },
  // registerIpc forwards the broker's classified opens to the renderer; this suite
  // never emits one.
  callbackBroker: { onOpen: () => () => undefined },
  // A distinct source per call, tagged with the project it was built for.
  localCallbackEnvironment: (projectId: string) => Object.assign(() => undefined, { projectId }),
}));
vi.mock('../providers/local/controlManager', () => ({
  createLocalControlManager: (input: (typeof h.created)[number]['input']) => {
    const mgr: FakeManager = {
      opens: [],
      closes: 0,
      listeners: [],
      open(opts) {
        this.opens.push(opts);
      },
      close() {
        this.closes += 1;
      },
      killSession() {
        this.closes += 1;
      },
      sessionName: () => `agent-cockpit-${input.projectId}`,
      onNotification(fn) {
        this.listeners.push(fn);
        return () => undefined;
      },
      command: async () => ({ num: 0, error: false, lines: [] }),
    };
    h.created.push({ input, mgr });
    return mgr;
  },
}));
vi.mock('../providers/remote', () => ({ RemoteProvider: h.RemoteProvider }));
vi.mock('../store/projects', () => ({
  addProject: () => undefined,
  getProject: (id: string) => ({ id, connection: { kind: 'local', rootPath: `/repo/${id}` } }),
  listProjects: () => [],
  removeProject: () => undefined,
  reorderProjects: () => undefined,
  setActiveProjectId: () => undefined,
  setProjectRunCommand: () => undefined,
  getActiveProjectId: () => null,
  touchProject: () => undefined,
  relabelRemoteProjects: () => undefined,
  updateProject: () => undefined,
}));
vi.mock('../store/notes', () => ({
  createNote: () => undefined,
  deleteNote: () => undefined,
  exportNotesMarkdown: () => '',
  listNotes: () => [],
  updateNote: () => undefined,
}));
vi.mock('../config', () => ({
  onSettingsSaved: () => () => undefined,
  loadSettings: () => h.settings,
  saveSettings: (patch: Record<string, unknown>) => Object.assign(h.settings, patch),
}));
vi.mock('../fonts', () => ({ listSystemFonts: async () => [] }));
vi.mock('../sessions', () => ({
  killCockpitSession: () => undefined,
  killDetachedCockpitSessions: () => undefined,
  listCockpitSessions: () => [],
}));

import { registerIpc } from './index';

function localProvider(projectId: string) {
  return {
    kind: 'local' as const,
    projectId,
    openTerminal: vi.fn(async (opts: { key?: string }) => ({ id: opts.key ?? 't' })),
    splitMuxTerminal: vi.fn(async (_source: string, id: string) => ({ id })),
    newMuxWindow: vi.fn(async (_source: string, id: string) => ({ id })),
    onTerminalData: () => () => undefined,
    onTerminalExit: () => () => undefined,
  };
}

const call = (channel: string, req?: unknown): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return handler({}, req);
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

let locals: Record<string, ReturnType<typeof localProvider>>;

beforeEach(() => {
  h.handlers.clear();
  h.evictionListeners.length = 0;
  h.sessions.clear();
  h.readiness.clear();
  h.readyCalls.length = 0;
  h.sent.length = 0;
  h.states.clear();
  h.created.length = 0;
  h.active = null;
  h.gateReads = 0;
  h.settings.terminalBackend = 'control-mode';
  let gate = false;
  Object.defineProperty(h.settings, 'deterministicSessionNames', {
    configurable: true,
    enumerable: true,
    get: () => {
      h.gateReads += 1;
      return gate;
    },
    set: (value: boolean) => {
      gate = value;
    },
  });
  locals = { p1: localProvider('p1'), p2: localProvider('p2') };
  for (const [id, provider] of Object.entries(locals)) h.sessions.set(id, provider);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  const win = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send: (channel: string, payload: unknown) => h.sent.push({ channel, payload }),
    },
  };
  registerIpc(
    () => win as never,
    { open: () => undefined, take: () => null },
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('control-mode open waits for the local callback socket', () => {
  it('builds and opens nothing until the pending bind has settled', async () => {
    const gate = deferred();
    h.readiness.set('p1', gate.promise);
    const opened = call(Channels.tmuxControlOpen, { cols: 100, rows: 30, projectId: 'p1' });
    await flush();
    expect(h.readyCalls).toEqual(['p1']);
    expect(h.created).toHaveLength(0); // not even the manager exists yet
    gate.resolve();
    await expect(opened).resolves.toEqual({ sessionName: 'agent-cockpit-p1' });
    expect(h.created).toHaveLength(1);
    expect((h.created[0]!.mgr as FakeManager).opens).toEqual([{ cols: 100, rows: 30 }]);
  });

  it('waits only on the ADDRESSED project, not on another one that is still binding', async () => {
    const slow = deferred();
    h.readiness.set('p2', slow.promise); // p2 is still binding
    await expect(call(Channels.tmuxControlOpen, { projectId: 'p1' })).resolves.toBeDefined();
    expect(h.readyCalls).toEqual(['p1']);
    expect(h.created.map((c) => c.input.projectId)).toEqual(['p1']);
    slow.resolve();
  });

  it('refuses an open that names no project, even with a project active (no ambient open)', async () => {
    h.active = 'p1';
    await expect(call(Channels.tmuxControlOpen, {})).rejects.toMatchObject({ kind: 'address-required' });
    expect(h.readyCalls).toEqual([]);
    expect(h.created).toHaveLength(0);
  });

  it('does not open a session that was evicted while it waited', async () => {
    const gate = deferred();
    h.readiness.set('p1', gate.promise);
    const opened = call(Channels.tmuxControlOpen, { projectId: 'p1' });
    await flush();
    h.sessions.delete('p1'); // the session ended during the wait
    gate.resolve();
    await expect(opened).rejects.toMatchObject({ kind: 'session-gone', projectId: 'p1' });
    expect(h.created).toHaveLength(0);
  });

  it("never waits for, or delays, a remote session's attach", async () => {
    const remote = new h.RemoteProvider('r1');
    h.sessions.set('r1', remote);
    h.readiness.set('r1', new Promise<void>(() => undefined)); // would hang if consulted
    await expect(call(Channels.tmuxControlOpen, { projectId: 'r1' })).resolves.toEqual({
      sessionName: 'agent-cockpit-r1',
    });
    expect(h.readyCalls).toEqual([]);
    expect(remote.manager.opens).toBe(1);
  });
});

describe('tmux control mode under the Cockpit mux backend', () => {
  it('refuses to open a control session (local or remote) and builds no manager', async () => {
    h.settings.terminalBackend = 'cockpit-mux';
    const remote = new h.RemoteProvider('r1');
    h.sessions.set('r1', remote);
    await expect(call(Channels.tmuxControlOpen, { projectId: 'p1' })).rejects.toThrow(/Cockpit mux/);
    await expect(call(Channels.tmuxControlOpen, { projectId: 'r1' })).rejects.toThrow(/Cockpit mux/);
    expect(h.created).toHaveLength(0);
    expect(remote.manager.opens).toBe(0);
  });

  it('a switch to Cockpit mux closes every control manager and ends each remote control session', async () => {
    const remote = new h.RemoteProvider('r1');
    h.sessions.set('r1', remote);
    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    await call(Channels.tmuxControlOpen, { projectId: 'r1' });
    const local = h.created[0]!.mgr as FakeManager;

    await call(Channels.settingsSet, { patch: { terminalBackend: 'cockpit-mux' } });

    expect(local.closes).toBe(1);
    expect(remote.closeTmuxControl).toHaveBeenCalledWith({ kill: true });
    // A later control-mode use builds a fresh manager (the cached one was dropped).
    h.settings.terminalBackend = 'control-mode';
    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    expect(h.created).toHaveLength(2);
  });

  it('an open waiting for the callback bind is refused when a switch to Cockpit mux lands meanwhile', async () => {
    const gate = deferred();
    h.readiness.set('p1', gate.promise);
    const opened = call(Channels.tmuxControlOpen, { projectId: 'p1' });
    await flush();
    await call(Channels.settingsSet, { patch: { terminalBackend: 'cockpit-mux' } });
    gate.resolve();
    await expect(opened).rejects.toThrow(/Cockpit mux/);
    expect(h.created).toHaveLength(0);
  });

  it('a control manager that throws on close neither fails the save nor stops the other projects', async () => {
    const remote = new h.RemoteProvider('r1');
    h.sessions.set('r1', remote);
    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    (h.created[0]!.mgr as FakeManager).close = () => {
      throw new Error('already disposed');
    };
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(call(Channels.settingsSet, { patch: { terminalBackend: 'cockpit-mux' } })).resolves.toBeDefined();
    expect(remote.closeTmuxControl).toHaveBeenCalledWith({ kill: true });
    // The throwing manager is not left cached: a later control-mode use builds a fresh one.
    h.settings.terminalBackend = 'control-mode';
    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    expect(h.created).toHaveLength(2);
  });

  it('a save that does not change the backend closes nothing', async () => {
    const remote = new h.RemoteProvider('r1');
    h.sessions.set('r1', remote);
    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    await call(Channels.settingsSet, { patch: { fontSize: 15 } });
    expect((h.created[0]!.mgr as FakeManager).closes).toBe(0);
    expect(remote.closeTmuxControl).not.toHaveBeenCalled();
  });
});

describe('terminal creation waits for the local callback socket', () => {
  it('terminal open: provider.openTerminal runs only after the bind settled', async () => {
    const gate = deferred();
    h.readiness.set('p1', gate.promise);
    const opened = call(Channels.terminalOpen, { projectId: 'p1', opts: { key: 't1' } });
    await flush();
    expect(h.readyCalls).toEqual(['p1']);
    expect(locals['p1']!.openTerminal).not.toHaveBeenCalled();
    gate.resolve();
    await expect(opened).resolves.toEqual({ terminalId: 't1' });
    expect(locals['p1']!.openTerminal).toHaveBeenCalledTimes(1);
  });

  it('mux split: runs only after the bind settled', async () => {
    const gate = deferred();
    h.readiness.set('p1', gate.promise);
    const split = call(Channels.terminalSplit, {
      projectId: 'p1',
      sourceId: 't1',
      terminalId: 't2',
      direction: 'vertical',
    });
    await flush();
    expect(locals['p1']!.splitMuxTerminal).not.toHaveBeenCalled();
    gate.resolve();
    await expect(split).resolves.toEqual({ terminalId: 't2' });
    expect(locals['p1']!.splitMuxTerminal).toHaveBeenCalledTimes(1);
  });

  it('mux new window: runs only after the bind settled', async () => {
    const gate = deferred();
    h.readiness.set('p1', gate.promise);
    const created = call(Channels.terminalNewWindow, {
      projectId: 'p1',
      sourceId: 't1',
      terminalId: 't3',
    });
    await flush();
    expect(locals['p1']!.newMuxWindow).not.toHaveBeenCalled();
    gate.resolve();
    await expect(created).resolves.toEqual({ terminalId: 't3' });
    expect(locals['p1']!.newMuxWindow).toHaveBeenCalledTimes(1);
  });

  it('a remote session is never held back', async () => {
    const remote = new h.RemoteProvider('r1');
    h.sessions.set('r1', remote);
    h.readiness.set('r1', new Promise<void>(() => undefined)); // would hang if consulted
    await expect(
      call(Channels.terminalOpen, { projectId: 'r1', opts: { key: 'rt' } }),
    ).resolves.toEqual({ terminalId: 'rt' });
    expect(h.readyCalls).toEqual([]);
  });
});

describe('the control-mode manager and its shared-session gate', () => {
  it("is built for the addressed project with that project's own callback source", async () => {
    await call(Channels.tmuxControlOpen, { projectId: 'p2' });
    expect(h.created).toHaveLength(1);
    expect(h.created[0]!.input).toMatchObject({ projectId: 'p2', rootPath: '/repo/p2' });
    expect(h.created[0]!.input.callbackEnvironment.projectId).toBe('p2');
  });

  it('takes the gate from ONE settings read at creation, and keeps it while the manager lives', async () => {
    h.settings.deterministicSessionNames = true;
    h.gateReads = 0;
    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    expect(h.created[0]!.input.deterministicSessionNames).toBe(true);
    expect(h.gateReads).toBe(1); // the one read that names the session and decides the gate

    h.settings.deterministicSessionNames = false; // toggled while the manager is cached
    h.gateReads = 0;
    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    expect(h.created).toHaveLength(1); // no rebuild...
    expect(h.gateReads).toBe(0); // ...and no new read
  });

  it('rebuilds with a NEW settings read after tmuxControl.close', async () => {
    h.settings.deterministicSessionNames = true;
    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    h.settings.deterministicSessionNames = false;
    await call(Channels.tmuxControlClose, { projectId: 'p1' });
    expect((h.created[0]!.mgr as FakeManager).closes).toBe(1);

    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    expect(h.created).toHaveLength(2);
    expect(h.created[1]!.input.deterministicSessionNames).toBe(false);
    expect(h.created[1]!.mgr).not.toBe(h.created[0]!.mgr);
  });

  it('rebuilds with a NEW settings read after the session is evicted', async () => {
    h.settings.deterministicSessionNames = true;
    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    for (const listener of h.evictionListeners) listener('p1');
    expect((h.created[0]!.mgr as FakeManager).closes).toBe(1);

    h.settings.deterministicSessionNames = false;
    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    expect(h.created).toHaveLength(2);
    expect(h.created[1]!.input.deterministicSessionNames).toBe(false);
  });

  it('keeps one manager per project', async () => {
    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    await call(Channels.tmuxControlOpen, { projectId: 'p2' });
    expect(h.created.map((c) => c.input.projectId)).toEqual(['p1', 'p2']);
    expect(h.created[0]!.mgr).not.toBe(h.created[1]!.mgr);
  });
});

describe('failures the terminal error state sends to Logs', () => {
  it('logs a terminal that could not be opened, and still rejects', async () => {
    const { getBuffer } = await import('../logger');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    locals.p1!.openTerminal.mockRejectedValueOnce(new Error('cockpit-mux could not start'));
    await expect(call(Channels.terminalOpen, { projectId: 'p1', opts: { key: 'k' } })).rejects.toThrow(
      'cockpit-mux could not start',
    );
    expect(getBuffer().some((e) => e.level === 'error' && /terminal open failed for p1: cockpit-mux could not start/.test(e.message))).toBe(true);
  });

  it('logs each distinct mux topology failure once until a read succeeds', async () => {
    const { getBuffer } = await import('../logger');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const provider = locals.p1 as unknown as { listMuxTopology: ReturnType<typeof vi.fn> };
    provider.listMuxTopology = vi.fn().mockRejectedValue(new Error('read mux artifact directory'));
    const count = (): number =>
      getBuffer().filter((e) => /cockpit-mux topology read failed for p1: read mux artifact directory/.test(e.message)).length;
    const before = count();
    for (let i = 0; i < 3; i += 1) await expect(call(Channels.muxTopologyList, { projectId: 'p1' })).rejects.toThrow();
    expect(count()).toBe(before + 1);
    provider.listMuxTopology.mockResolvedValueOnce({ epoch: 'e', sessions: [], activeSessionId: null });
    await call(Channels.muxTopologyList, { projectId: 'p1' });
    await expect(call(Channels.muxTopologyList, { projectId: 'p1' })).rejects.toThrow();
    expect(count()).toBe(before + 2);
  });

  it('does not log a mux topology read that fails while the project is not connected', async () => {
    const { getBuffer } = await import('../logger');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const provider = locals.p1 as unknown as { listMuxTopology: ReturnType<typeof vi.fn> };
    provider.listMuxTopology = vi.fn().mockRejectedValue(new Error('SSH client is not connected'));
    const count = (): number => getBuffer().filter((e) => /SSH client is not connected/.test(e.message)).length;
    const before = count();
    for (const state of ['disconnected', 'connecting', 'reconnecting', 'failed']) {
      h.states.set('p1', state);
      await expect(call(Channels.muxTopologyList, { projectId: 'p1' })).rejects.toThrow();
    }
    expect(count()).toBe(before);
  });

  it('logs a terminal open that a guard refuses before the provider is reached', async () => {
    const { getBuffer } = await import('../logger');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(call(Channels.terminalOpen, { projectId: 'gone', opts: { key: 'k' } })).rejects.toThrow();
    expect(getBuffer().some((e) => e.level === 'error' && /terminal open failed for gone/.test(e.message))).toBe(true);
  });

  it('logs a control-mode open that a guard refuses before the manager is built', async () => {
    const { getBuffer } = await import('../logger');
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(call(Channels.tmuxControlOpen, { projectId: 'gone' })).rejects.toThrow();
    expect(getBuffer().some((e) => e.level === 'error' && /tmux control open failed for gone/.test(e.message))).toBe(true);
  });
});

describe('control-mode notifications forwarded to the renderer', () => {
  const tmuxEvents = (): Array<{ projectId: string; notification: { type: string } }> =>
    h.sent.filter((m) => m.channel === Channels.evtTmux).map((m) => m.payload as never);

  // tmux's %exit reaches the remote manager before it reattaches (and a Disconnect closes the manager before the
  // status changes): forwarded, it would show "could not start" for a link that is reconnecting or closed on purpose.
  it('does not forward a remote exit, but forwards its other notifications', async () => {
    const remote = new h.RemoteProvider('r1');
    h.sessions.set('r1', remote);
    await call(Channels.tmuxControlOpen, { projectId: 'r1' });
    const [emit] = remote.manager.listeners;
    emit!({ type: 'exit', reason: 'detached' });
    emit!({ type: 'attached', epoch: 2 });
    expect(tmuxEvents().map((e) => e.notification.type)).toEqual(['attached']);
  });

  it('forwards a local exit (nothing reattaches a local session)', async () => {
    await call(Channels.tmuxControlOpen, { projectId: 'p1' });
    const mgr = h.created[0]!.mgr as FakeManager;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    mgr.listeners[0]!({ type: 'exit', reason: 'server exited' });
    expect(tmuxEvents()).toEqual([{ projectId: 'p1', notification: expect.objectContaining({ type: 'exit' }) }]);
  });
});
