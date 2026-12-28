/**
 * Behavior of the terminal and mux IPC handlers, driven through the real `registerIpc` with its collaborators
 * replaced by recorders:
 *
 *  - A local session reports `connected` BEFORE its callback socket is bound, and the renderer's terminal IPC
 *    addresses the provider directly (`terminalProviderFor`, not `SessionManager.open()`). Every local creation
 *    handler (terminal open, mux split, mux new window) must therefore wait for `sessionManager.callbackReady()` of
 *    the ADDRESSED project BEFORE it creates anything, or the terminal carries no socket for its whole life. A remote
 *    session has nothing to wait for and is never held back.
 *  - The terminal error state offers "Show in Logs": every way a terminal open fails (the provider refusing it, or a
 *    guard refusing it before the provider is reached) leaves an error entry (`loggedOpen`).
 *  - A failing mux topology read is logged once per distinct message until a read succeeds, and never while the
 *    project is not connected (the renderer polls the listing).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
  sessions: new Map<string, unknown>(),
  readiness: new Map<string, Promise<void>>(),
  readyCalls: [] as string[],
  // Each project's connection state (connected unless set).
  states: new Map<string, string>(),
}));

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
    onEviction: () => () => undefined,
    get: (id: string) => h.sessions.get(id),
    listOpen: () => [...h.sessions.keys()],
    callbackReady: (id: string) => {
      h.readyCalls.push(id);
      return h.readiness.get(id) ?? Promise.resolve();
    },
    touch: () => undefined,
    statusOf: (id: string) => ({ state: h.states.get(id) ?? 'connected' }),
  },
  callbackBroker: { onOpen: () => () => undefined },
  localCallbackEnvironment: () => () => undefined,
}));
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
  setNoteResolved: () => undefined,
  updateNote: () => undefined,
}));
vi.mock('../config', () => ({
  onSettingsSaved: () => () => undefined,
  loadSettings: () => ({}),
  saveSettings: () => ({}),
}));
vi.mock('../fonts', () => ({ listSystemFonts: async () => [] }));

import { getBuffer } from '../logger';
import { registerIpc } from './index';

function fakeProvider(projectId: string, kind: 'local' | 'remote' = 'local') {
  return {
    kind,
    projectId,
    openTerminal: vi.fn(async (opts: { key?: string }) => ({ id: opts.key ?? 't' })),
    splitMuxTerminal: vi.fn(async (_source: string, id: string) => ({ id })),
    newMuxWindow: vi.fn(async (_source: string, id: string) => ({ id })),
    listMuxTopology: vi.fn(),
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

/** Error entries in the log buffer whose message matches `re`. */
const errorsMatching = (re: RegExp): number => getBuffer().filter((e) => e.level === 'error' && re.test(e.message)).length;

let locals: Record<string, ReturnType<typeof fakeProvider>>;

beforeEach(() => {
  h.handlers.clear();
  h.sessions.clear();
  h.readiness.clear();
  h.readyCalls.length = 0;
  h.states.clear();
  locals = { p1: fakeProvider('p1'), p2: fakeProvider('p2') };
  for (const [id, provider] of Object.entries(locals)) h.sessions.set(id, provider);
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  registerIpc(() => null, { open: () => undefined, take: () => null });
});

afterEach(() => {
  vi.restoreAllMocks();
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
    expect(h.readyCalls).toEqual(['p1']);
    expect(locals['p1']!.splitMuxTerminal).not.toHaveBeenCalled();
    gate.resolve();
    await expect(split).resolves.toEqual({ terminalId: 't2' });
    expect(locals['p1']!.splitMuxTerminal).toHaveBeenCalledTimes(1);
  });

  it('mux new window: runs only after the bind settled', async () => {
    const gate = deferred();
    h.readiness.set('p1', gate.promise);
    const created = call(Channels.terminalNewWindow, { projectId: 'p1', sourceId: 't1', terminalId: 't3' });
    await flush();
    expect(h.readyCalls).toEqual(['p1']);
    expect(locals['p1']!.newMuxWindow).not.toHaveBeenCalled();
    gate.resolve();
    await expect(created).resolves.toEqual({ terminalId: 't3' });
    expect(locals['p1']!.newMuxWindow).toHaveBeenCalledTimes(1);
  });

  it('waits only on the ADDRESSED project, not on another one that is still binding', async () => {
    const slow = deferred();
    h.readiness.set('p2', slow.promise); // p2 is still binding
    await expect(call(Channels.terminalOpen, { projectId: 'p1', opts: { key: 'a' } })).resolves.toEqual({
      terminalId: 'a',
    });
    expect(h.readyCalls).toEqual(['p1']);
    expect(locals['p2']!.openTerminal).not.toHaveBeenCalled();
    slow.resolve();
  });

  it('a remote session is never held back', async () => {
    const remote = fakeProvider('r1', 'remote');
    h.sessions.set('r1', remote);
    h.readiness.set('r1', new Promise<void>(() => undefined)); // would hang if consulted
    await expect(call(Channels.terminalOpen, { projectId: 'r1', opts: { key: 'rt' } })).resolves.toEqual({
      terminalId: 'rt',
    });
    await expect(
      call(Channels.terminalSplit, { projectId: 'r1', sourceId: 'rt', terminalId: 'rs' }),
    ).resolves.toEqual({ terminalId: 'rs' });
    await expect(
      call(Channels.terminalNewWindow, { projectId: 'r1', sourceId: 'rt', terminalId: 'rw' }),
    ).resolves.toEqual({ terminalId: 'rw' });
    expect(h.readyCalls).toEqual([]);
  });
});

describe('terminal open failures reach Logs', () => {
  it('logs a terminal that could not be opened, and still rejects', async () => {
    locals['p1']!.openTerminal.mockRejectedValueOnce(new Error('cockpit-mux could not start'));
    const before = errorsMatching(/terminal open failed for p1: cockpit-mux could not start/);
    await expect(call(Channels.terminalOpen, { projectId: 'p1', opts: { key: 'k' } })).rejects.toThrow(
      'cockpit-mux could not start',
    );
    expect(errorsMatching(/terminal open failed for p1: cockpit-mux could not start/)).toBe(before + 1);
  });

  it('logs a terminal open that a guard refuses before the provider is reached', async () => {
    const before = errorsMatching(/terminal open failed for gone: session gone/);
    await expect(call(Channels.terminalOpen, { projectId: 'gone', opts: { key: 'k' } })).rejects.toMatchObject({
      name: 'SessionGoneError',
    });
    expect(errorsMatching(/terminal open failed for gone: session gone/)).toBe(before + 1);
    for (const provider of Object.values(locals)) expect(provider.openTerminal).not.toHaveBeenCalled();
  });
});

describe('mux topology read failures reach Logs once', () => {
  it('logs each distinct failure once until a read succeeds', async () => {
    const provider = locals['p1']!;
    provider.listMuxTopology.mockRejectedValue(new Error('read mux artifact directory'));
    const re = /cockpit-mux topology read failed for p1: read mux artifact directory/;
    const before = errorsMatching(re);
    for (let i = 0; i < 3; i += 1) await expect(call(Channels.muxTopologyList, { projectId: 'p1' })).rejects.toThrow();
    expect(errorsMatching(re)).toBe(before + 1);
    // A success clears it: the same failure afterwards is logged again.
    provider.listMuxTopology.mockResolvedValueOnce({ epoch: 'e', sessions: [], activeSessionId: null });
    await call(Channels.muxTopologyList, { projectId: 'p1' });
    await expect(call(Channels.muxTopologyList, { projectId: 'p1' })).rejects.toThrow();
    expect(errorsMatching(re)).toBe(before + 2);
    // A different message is a new failure, and the first one after it is new again.
    const other = /cockpit-mux topology read failed for p1: socket closed/;
    const otherBefore = errorsMatching(other);
    provider.listMuxTopology.mockRejectedValueOnce(new Error('socket closed'));
    await expect(call(Channels.muxTopologyList, { projectId: 'p1' })).rejects.toThrow('socket closed');
    expect(errorsMatching(other)).toBe(otherBefore + 1);
    await expect(call(Channels.muxTopologyList, { projectId: 'p1' })).rejects.toThrow();
    expect(errorsMatching(re)).toBe(before + 3);
  });

  it('does not log a read that fails while the project is not connected', async () => {
    const provider = locals['p1']!;
    provider.listMuxTopology.mockRejectedValue(new Error('SSH client is not connected'));
    const re = /SSH client is not connected/;
    const before = errorsMatching(re);
    for (const state of ['disconnected', 'connecting', 'reconnecting', 'failed']) {
      h.states.set('p1', state);
      await expect(call(Channels.muxTopologyList, { projectId: 'p1' })).rejects.toThrow();
    }
    expect(errorsMatching(re)).toBe(before);
  });
});
