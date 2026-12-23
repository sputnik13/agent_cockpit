/**
 * Consent is enforced in MAIN (docs/design/unified-tabs.md "Launch and consent"):
 * agent:start and agent:restart refuse an unapproved directory with a typed error before any
 * host exists, and start the host in the realpath-resolved directory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Channels } from '@shared/ipc/channels';
import { AGENT_TEXT_LIMIT, isConsentRequired } from '@shared/agent/types';
import { DEFAULT_SETTINGS, normalizeSettings, type AppSettings } from '@shared/settings';

const handlers = vi.hoisted(() => new Map<string, (e: unknown, req: unknown) => unknown>());
/** Main's native delete dialog, and the window an IPC request came from. */
const native = vi.hoisted(() => ({
  showMessageBox: vi.fn(async (..._args: unknown[]): Promise<{ response: number; checkboxChecked: boolean }> => ({ response: 0, checkboxChecked: false })),
  fromWebContents: vi.fn((_sender: unknown): unknown => null),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (e: unknown, req: unknown) => unknown) => handlers.set(ch, fn) },
  dialog: { showMessageBox: native.showMessageBox },
  BrowserWindow: { fromWebContents: native.fromWebContents },
}));

import { MUX_STOPPED_CAVEAT, registerAgentIpc, TERMINAL_STANDING_CAVEAT, TERMINAL_TAB_CAVEAT } from './ipc';
import { ForkFailed } from './fork';
import { LOCAL_SCOPE, recordConsent, type ConsentScope, type ConsentStore } from './consent';

let base: string;
let settings: AppSettings;
const store: ConsentStore = {
  load: () => settings,
  save: (patch) => (settings = normalizeSettings({ ...settings, ...patch })),
};
const starts: Array<{ root: string; harness: string }> = [];
const restarts: Array<{ harness: string; root: string }> = [];
let sessionListener: ((ref: { projectId: string; agentId: string }, sessionId: string) => void) | null = null;
const listed: Array<{ harness: string; cwd: string }> = [];
const manager = {
  setListener: () => undefined,
  setStatusListener: () => undefined,
  setSessionListener: (l: typeof sessionListener) => {
    sessionListener = l;
  },
  attach: vi.fn(),
  listed: vi.fn(async (_projectId: string): Promise<Array<{ agentId: string }>> => [{ agentId: 'a1' }]),
  send: vi.fn(async () => ({ ok: true })),
  watchProject: vi.fn(async (projectId: string) => [{ agentId: 'a1', projectId }]),
  harnessStatus: vi.fn(async (_projectId: string) => ({ config: null as unknown, notices: ['claude: unknown item "x" ignored'] })),
  hostSessions: vi.fn(async (_projectId: string, _harness: string, _cwd: string) => [{ id: 'host-1', title: 'on the host', updatedAt: 5 }]),
  hostSessionAction: vi.fn(async (_projectId: string, _req: unknown) => undefined),
  /** Every broker the project's helper lists, of any project. */
  brokerSessions: vi.fn(async (_projectId: string): Promise<Array<{ harness: string; sessionId: string | null }>> => []),
  resumeStarting: vi.fn((_harness: string, _sessionId: string) => false),
  markCockpit: vi.fn(async (_projectId: string, _harness: string, sessions: Array<{ id: string }>) =>
    sessions.map((s) => ({ ...s, fromCockpit: true })),
  ),
  start: vi.fn(async (req: { root: string; harness: string }) => {
    starts.push(req);
    return 'agent-1';
  }),
  setSetting: vi.fn(async () => ({ ok: true })),
  shell: vi.fn(async (_ref: unknown, command: string): Promise<{ ok: boolean; error?: string }> =>
    command === 'busy' ? { ok: false, error: 'A turn is running: run the command when it has ended' } : { ok: true },
  ),
  /** A rewind's dry run answers what would change; an apply what it did. */
  rewind: vi.fn(async (_ref: unknown, _point: string, mode: string) => ({
    ok: true,
    rewind: { kind: 'files', files: [`${snapshotCwd}/a.ts`], ...(mode === 'apply' ? { skippedLinks: 0 } : {}) },
  })),
  otherHolders: vi.fn(async () => 0),
  stopSubagent: vi.fn(async (_ref: unknown, itemId: string) => (itemId === 'a' ? { ok: true } : { ok: false, error: 'Could not stop the subagent: gone' })),
  searchFiles: vi.fn(async (_ref: unknown, query: string) =>
    query === 'no'
      ? { ok: false, error: 'This session cannot search its files for a mention' }
      : { ok: true, files: [{ path: 'src/a.ts', dir: false }, { path: '../out', dir: false }, { path: '.env', dir: false }], truncated: true },
  ),
  mcpAction: vi.fn(async () => ({ ok: true })),
  fork: vi.fn(async (_ref: unknown, title: string, authorize: (h: string, r: string) => Promise<string>) => {
    forks.push({ title, root: await authorize(forkHarness, snapshotCwd) });
    if (forkFails) throw new ForkFailed('agent-fork', 'Could not fork the session: no rollout found');
    forkDone?.();
    return { agentId: 'agent-fork', harness: forkHarness, root: forks.at(-1)!.root };
  }),
  compact: vi.fn(async () => ({ ok: false, error: 'A turn is running: compact when it has ended' })),
  goal: vi.fn(async (_ref: unknown, action: string) => ({ ok: true, note: `goal ${action}` })),
  setToolAccess: vi.fn(async (_ref: unknown, _value: string, authorize: (h: string, r: string) => Promise<string>) => {
    toolAccessRoots.push(await authorize('pi', snapshotCwd));
    return { ok: true };
  }),
  setAgyLevel: vi.fn(async (_ref: unknown, _value: string, authorize: (h: string, r: string) => Promise<string>) => {
    toolAccessRoots.push(await authorize('agy', snapshotCwd));
    return { ok: true };
  }),
  snapshot: vi.fn((): { harness: string; cwd: string } | null => ({ harness: 'claude', cwd: snapshotCwd })),
  cancelQueued: vi.fn(async (_ref: unknown, queueId: string) =>
    queueId === 'q1' ? { ok: true, text: 'the full text' } : { ok: false, error: 'That message was already sent' },
  ),
  sendAllQueuedNow: vi.fn(async (ref: { agentId: string }) =>
    ref.agentId === 'a1' ? { ok: true, sent: 3 } : ref.agentId === 'old' ? { ok: false, error: 'invalid command' } : { ok: true },
  ),
  restart: vi.fn(async (_ref: unknown, authorize?: (h: string, r: string) => Promise<string>) => {
    restarts.push({ harness: restartMetaHarness, root: await authorize!(restartMetaHarness, restartMetaRoot) });
  }),
};
const panes = {
  bind: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  noteSession: vi.fn(),
  noteTurn: vi.fn(),
  reconcile: vi.fn(async (projectId: string) => ({ projectId, supported: true, canCreate: false, panes: [], created: [] })),
};
/** The order main asked things in: the restore is asked for first, and nothing waits for it. */
const order: string[] = [];
const restorer = {
  restore: vi.fn(async (_projectId: string): Promise<void> => {
    order.push('restore');
  }),
  tabs: vi.fn((_projectId: string, hosts: Array<{ agentId: string }>) => [...hosts, { agentId: 'remembered' }]),
};
/** Archive / unarchive / delete on this machine (main's gate runs first). */
const localActions = vi.fn(async (_h: string, _cwd: string, _id: string, _action: string, _archived: boolean) => undefined);
/** Every remembered session of the profile (any project), and main's delete dialog. */
const heldSessions = vi.fn((): Array<{ harness: string; sessionId: string; agentId?: string }> => []);
const confirmSessionDelete = vi.fn(async (_h: string, _s: { id: string; title: string }) => true);
/** Every cockpit-mux harness window of the profile (any project), and what the delete dialog must say. */
const terminalSessions = vi.fn(async (): Promise<Array<{ harness: string; sessionId: string }>> => []);
const terminalCaveats = vi.fn(async () => ({ sessionPerTab: true, muxStopped: false }));
const connected = new Set<string>(['p1']);
const live = new Set<string>(['p1', 'r1']);
/** A host's directories: only these exist there. */
const hostDirs = new Set<string>(['/srv/app', '/srv/other']);
const hostScope: ConsentScope = {
  prefix: 'remote:me@host:22:',
  resolve: async (dir) => (hostDirs.has(dir) ? dir : null),
};
const notifier = { show: vi.fn(() => true), dispose: vi.fn() };
let restartMetaRoot = '';
let snapshotCwd = '';
const toolAccessRoots: string[] = [];
const forks: Array<{ title: string; root: string }> = [];
let forkHarness = 'claude';
let forkFails = false;
let forkDone: (() => void) | null = null;
let restartMetaHarness = 'claude';

const call = (ch: string, req: unknown): Promise<unknown> =>
  Promise.resolve().then(() => handlers.get(ch)!(null, req));

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'agent-ipc-')));
  settings = DEFAULT_SETTINGS;
  starts.length = 0;
  restarts.length = 0;
  restartMetaHarness = 'claude';
  manager.start.mockClear();
  panes.bind.mockClear();
  panes.close.mockClear();
  panes.reconcile.mockClear();
  manager.hostSessions.mockClear();
  manager.hostSessionAction.mockClear();
  localActions.mockClear();
  heldSessions.mockClear();
  confirmSessionDelete.mockClear();
  terminalSessions.mockClear();
  terminalCaveats.mockClear();
  manager.brokerSessions.mockClear();
  manager.markCockpit.mockClear();
  listed.length = 0;
  order.length = 0;
  restorer.restore.mockClear();
  restorer.tabs.mockClear();
  manager.listed.mockClear();
  handlers.clear();
  registerAgentIpc(ipcDeps());
});

function ipcDeps(): Parameters<typeof registerAgentIpc>[0] {
  return {
    manager: manager as never,
    panes: panes as never,
    restorer,
    getWindow: () => null,
    send: () => undefined,
    sendStatus: () => undefined,
    probe: async () => ({}) as never,
    listSessions: async (harness, cwd) => {
      listed.push({ harness, cwd });
      return [{ id: 'local-1', title: 'on this machine', updatedAt: 1 }];
    },
    sessionAction: localActions,
    heldSessions,
    terminalSessions,
    terminalCaveats,
    confirmSessionDelete,
    assertLiveProject: (id: string) => {
      if (!live.has(id)) throw new Error(`no live session for project ${id}`);
    },
    isRemote: (id: string) => id === 'r1',
    consentScope: (id: string) => (id === 'r1' ? hostScope : LOCAL_SCOPE),
    isConnected: (id) => connected.has(id),
    notifier,
    consentStore: store,
  };
}
afterEach(() => rmSync(base, { recursive: true, force: true }));

const start = (cwd: string, harness = 'claude'): Promise<unknown> =>
  call(Channels.agentStart, { projectId: 'p1', cwd, harness, title: 't' });

describe('agent:start consent enforcement in main', () => {
  it('refuses an unconsented directory with the typed error and starts no host', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    const err = await start(dir).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('refuses a directory consented for the OTHER harness (Codex path)', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await recordConsent(store, 'claude', dir);
    expect(isConsentRequired(await start(dir, 'codex').catch((e: unknown) => e))).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
    await recordConsent(store, 'codex', dir);
    await expect(start(dir, 'codex')).resolves.toEqual({ agentId: 'agent-1' });
  });

  it('refuses a resume of an unconsented directory too', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    const err = await call(Channels.agentStart, {
      projectId: 'p1',
      cwd: dir,
      harness: 'claude',
      resume: 'abcdefgh12',
      title: 't',
    }).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('starts the host in the RESOLVED path when the request names a symlink to a consented directory', async () => {
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    await recordConsent(store, 'claude', real);
    await start(link);
    expect(starts).toEqual([expect.objectContaining({ root: real, harness: 'claude' })]);
  });

  it('a symlink to an UNconsented directory is refused (consent is per real path)', async () => {
    const real = join(base, 'real');
    const other = join(base, 'other');
    mkdirSync(real);
    mkdirSync(other);
    const link = join(base, 'link');
    symlinkSync(other, link);
    await recordConsent(store, 'claude', real);
    expect(isConsentRequired(await start(link).catch((e: unknown) => e))).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('a missing directory is a plain not-a-directory error, not consent', async () => {
    const err = await start(join(base, 'gone')).catch((e: unknown) => e);
    expect(String(err)).toMatch(/not a directory/);
    expect(isConsentRequired(err)).toBe(false);
  });
});

describe('agent:start for Pi (PT16)', () => {
  it('is refused before anything starts without the Pi approval, and starts in the resolved path with no level from the request', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await recordConsent(store, 'claude', dir);
    expect(isConsentRequired(await start(dir, 'pi').catch((e: unknown) => e))).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
    await recordConsent(store, 'pi', dir);
    const link = join(base, 'link');
    symlinkSync(dir, link);
    await call(Channels.agentStart, { projectId: 'p1', cwd: link, harness: 'pi', title: 't', toolAccess: 'tools-read-only', permissions: { toolAccess: 'x' } });
    expect(manager.start).toHaveBeenCalledTimes(1);
    // Main names the level (full for a new session); nothing of the request reaches the manager but these fields.
    expect(manager.start.mock.calls[0]![0]).toEqual({ projectId: 'p1', harness: 'pi', root: dir, title: 't' });
  });
});

describe('agent:restart consent re-check in main', () => {
  it('refuses once the approval was removed, and starts in the resolved path while it stands', async () => {
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    restartMetaRoot = link;
    await recordConsent(store, 'claude', real);
    await call(Channels.agentRestart, { projectId: 'p1', agentId: 'a1' });
    expect(restarts).toEqual([{ harness: 'claude', root: real }]);
    settings = normalizeSettings({ ...settings, agentConsent: { claude: [], codex: [] } });
    const err = await call(Channels.agentRestart, { projectId: 'p1', agentId: 'a1' }).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(restarts).toHaveLength(1);
  });

  it('authorizes with the session\'s own harness: a Codex session with only Claude approved is refused', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    restartMetaRoot = dir;
    restartMetaHarness = 'codex';
    await recordConsent(store, 'claude', dir);
    const err = await call(Channels.agentRestart, { projectId: 'p1', agentId: 'a1' }).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(restarts).toHaveLength(0);
    await recordConsent(store, 'codex', dir);
    await call(Channels.agentRestart, { projectId: 'p1', agentId: 'a1' });
    expect(restarts).toEqual([{ harness: 'codex', root: dir }]);
  });
});

describe('agent:status-watch', () => {
  it('starts the feed for a local project and returns the snapshot', async () => {
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).resolves.toEqual({
      statuses: [{ agentId: 'a1', projectId: 'p1' }],
    });
    expect(manager.watchProject).toHaveBeenCalledWith('p1');
  });

  it('refuses a project with no live session before touching the manager, and a missing project id', async () => {
    manager.watchProject.mockClear();
    await expect(call(Channels.agentStatusWatch, { projectId: 'gone' })).rejects.toThrow(/no live session/);
    await expect(call(Channels.agentStatusWatch, {})).rejects.toThrow(/invalid projectId/);
    expect(manager.watchProject).not.toHaveBeenCalled();
  });
});

describe('a remote project (its host)', () => {
  const startRemote = (cwd: string): Promise<unknown> =>
    call(Channels.agentStart, { projectId: 'r1', cwd, harness: 'claude', title: 't' });

  it('is refused without a record for that host, and starts in the host path once approved', async () => {
    expect(isConsentRequired(await startRemote('/srv/app').catch((e: unknown) => e))).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
    await call(Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/app', projectId: 'r1' });
    expect(settings.agentConsent.claude).toEqual(['remote:me@host:22:/srv/app']);
    await expect(startRemote('/srv/app')).resolves.toEqual({ agentId: 'agent-1' });
    expect(starts.at(-1)).toMatchObject({ root: '/srv/app', harness: 'claude' });
  });

  it('never lets a host record approve the same path on this machine, or another host', async () => {
    await call(Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/app', projectId: 'r1' });
    // The same absolute path on this machine is a different directory.
    await expect(call(Channels.agentConsentCheck, { harness: 'claude', dir: '/srv/app', projectId: 'p1' })).resolves.toMatchObject({
      consented: false,
    });
    await expect(call(Channels.agentConsentCheck, { harness: 'claude', dir: '/srv/app', projectId: 'r1' })).resolves.toMatchObject({
      consented: true,
      path: '/srv/app',
    });
    // Another directory on the host asks on its own.
    await expect(call(Channels.agentConsentCheck, { harness: 'claude', dir: '/srv/other', projectId: 'r1' })).resolves.toMatchObject({
      consented: false,
    });
    // A directory the host does not have never consents.
    await expect(call(Channels.agentConsentCheck, { harness: 'claude', dir: '/srv/none', projectId: 'r1' })).resolves.toEqual({
      consented: false,
      path: null,
    });
  });

  it('lists host records as existing, and a restart is authorized in the host scope', async () => {
    await call(Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/app', projectId: 'r1' });
    await expect(call(Channels.agentConsentList, {})).resolves.toEqual({
      entries: [{ harness: 'claude', path: 'remote:me@host:22:/srv/app', exists: true }],
    });
    restartMetaRoot = '/srv/app';
    await call(Channels.agentRestart, { projectId: 'r1', agentId: 'a1' });
    expect(restarts.at(-1)).toEqual({ harness: 'claude', root: '/srv/app' });
  });

  it('does not probe this machine for a host', async () => {
    await expect(call(Channels.agentAvailability, { projectId: 'r1' })).resolves.toEqual({
      availability: { claude: { available: true }, codex: { available: true }, pi: { available: true }, agy: { available: true } },
    });
  });

  it('answers the harness status config for a live project and logs a notice once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(call(Channels.agentHarnessStatus, { projectId: 'r1' })).resolves.toEqual({ config: null, notices: ['claude: unknown item "x" ignored'] });
    await call(Channels.agentHarnessStatus, { projectId: 'r1' });
    expect(manager.harnessStatus).toHaveBeenCalledWith('r1');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    await expect(call(Channels.agentHarnessStatus, {})).rejects.toThrow();
  });

  it("lists a host's earlier sessions through its helper, never from this machine's files, and consents to nothing", async () => {
    await expect(call(Channels.agentListSessions, { projectId: 'r1', harness: 'codex', cwd: '/srv/app' })).resolves.toEqual({
      sessions: [{ id: 'host-1', title: 'on the host', updatedAt: 5, fromCockpit: true }],
    });
    expect(manager.hostSessions).toHaveBeenCalledWith('r1', 'codex', '/srv/app', { archived: false });
    expect(manager.markCockpit).toHaveBeenCalledWith('r1', 'codex', [{ id: 'host-1', title: 'on the host', updatedAt: 5 }]);
    // A listing is a read: nothing local was read or probed, no harness started, no record written.
    expect(listed).toEqual([]);
    expect(manager.start).not.toHaveBeenCalled();
    expect(settings.agentConsent.codex ?? []).toEqual([]);
  });

  it("archives and deletes a host's session through its helper; main confirms a delete itself and refuses a held session", async () => {
    const req = { projectId: 'r1', harness: 'codex', cwd: '/srv/app', sessionId: 'thread-0001', archived: false };
    const listedThread = [{ id: 'thread-0001', title: 'the thread', updatedAt: 5 }];
    await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).resolves.toEqual({ ok: true });
    expect(manager.hostSessionAction).toHaveBeenCalledWith('r1', { harness: 'codex', cwd: '/srv/app', sessionId: 'thread-0001', action: 'archive', archived: false });
    expect(confirmSessionDelete).not.toHaveBeenCalled();
    // The delete is asked of the user by main, naming the session the host lists; a `confirmed` from the renderer counts for nothing.
    manager.hostSessions.mockResolvedValueOnce(listedThread);
    confirmSessionDelete.mockResolvedValueOnce(false);
    await expect(call(Channels.agentSessionAction, { ...req, action: 'delete', confirmed: true })).resolves.toEqual({ ok: true, cancelled: true });
    expect(confirmSessionDelete).toHaveBeenCalledWith('codex', listedThread[0], '/srv/app');
    expect(manager.hostSessionAction).toHaveBeenCalledTimes(1);
    manager.hostSessions.mockResolvedValueOnce(listedThread);
    await expect(call(Channels.agentSessionAction, { ...req, action: 'delete' })).resolves.toEqual({ ok: true });
    expect(manager.hostSessionAction).toHaveBeenCalledTimes(2);
    // Held by a broker of ANY project on the host, by a remembered agent of any project, or by a resume starting.
    manager.brokerSessions.mockResolvedValueOnce([{ harness: 'codex', sessionId: 'thread-0001' }]);
    await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).rejects.toThrow(/open in a tab/);
    heldSessions.mockReturnValueOnce([{ harness: 'codex', sessionId: 'thread-0001' }]);
    await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).rejects.toThrow(/open in a tab/);
    manager.resumeStarting.mockReturnValue(true);
    await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).rejects.toThrow(/being resumed/);
    manager.resumeStarting.mockReturnValue(false);
    expect(manager.brokerSessions).toHaveBeenCalledWith('r1');
    expect(manager.hostSessionAction).toHaveBeenCalledTimes(2);
    expect(localActions).not.toHaveBeenCalled();
  });

  it("asks a delete with main's own native dialog: only its Delete button deletes, Cancel is the default and the dismiss", async () => {
    native.showMessageBox.mockClear();
    native.fromWebContents.mockClear();
    handlers.clear();
    const { confirmSessionDelete: _injected, ...production } = ipcDeps();
    const fallback = { id: 'main-window' };
    const sender = { id: 'sender-window' };
    registerAgentIpc({ ...production, getWindow: () => fallback as never });
    const thread = { id: 'thread-0001', title: 'Fix\u202e it\u061c\u2060\u2063\u00ad\n\u0007 now', updatedAt: 5 };
    const req = { projectId: 'r1', harness: 'codex', cwd: '/srv/app', sessionId: 'thread-0001', archived: false, action: 'delete' };
    const ask = (response: number, e: unknown = null) => {
      manager.hostSessions.mockResolvedValueOnce([thread]);
      native.showMessageBox.mockResolvedValueOnce({ response, checkboxChecked: false });
      return Promise.resolve().then(() => handlers.get(Channels.agentSessionAction)!(e, req));
    };
    // Cancel (response 0, also what a dismissed dialog answers: cancelId) and anything but the Delete button delete nothing.
    for (const response of [0, -1, 2]) await expect(ask(response)).resolves.toEqual({ ok: true, cancelled: true });
    expect(manager.hostSessionAction).not.toHaveBeenCalled();
    expect(localActions).not.toHaveBeenCalled();
    // A request with no window of its own: the dialog is the main window's.
    expect(native.showMessageBox.mock.calls[0]![0]).toBe(fallback);
    const options = native.showMessageBox.mock.calls[0]![1] as Electron.MessageBoxOptions;
    expect(options.buttons).toEqual(['Cancel', 'Delete permanently']);
    expect(options.defaultId).toBe(0);
    expect(options.cancelId).toBe(0);
    expect(options.buttons![options.cancelId!]).toBe('Cancel');
    // The title, with every control, bidi and invisible format character removed; the id and the directory named.
    expect(options.message).toBe('Delete "Fix it now" permanently?');
    expect(options.detail).toContain('Codex session thread-0001 in /srv/app.');
    expect(options.detail).toContain(TERMINAL_TAB_CAVEAT);
    // Only the Delete button deletes, and the dialog is attached to the window the request came from.
    native.fromWebContents.mockReturnValueOnce(sender);
    await expect(ask(1, { sender: { id: 7 } })).resolves.toEqual({ ok: true });
    expect(native.fromWebContents).toHaveBeenLastCalledWith({ id: 7 });
    expect(native.showMessageBox.mock.calls.at(-1)![0]).toBe(sender);
    expect(manager.hostSessionAction).toHaveBeenCalledTimes(1);
    expect(manager.hostSessionAction).toHaveBeenCalledWith('r1', { harness: 'codex', cwd: '/srv/app', sessionId: 'thread-0001', action: 'delete', archived: false });
  });

  it('carries a terminal-tab caveat only for tabs main did not read, and both when that cannot be told', async () => {
    native.showMessageBox.mockClear();
    handlers.clear();
    const { confirmSessionDelete: _injected, ...production } = ipcDeps();
    registerAgentIpc(production);
    const thread = { id: 'thread-0001', title: 'T', updatedAt: 5 };
    const req = { projectId: 'r1', harness: 'codex', cwd: '/srv/app', sessionId: 'thread-0001', archived: false, action: 'delete' };
    const detail = async (): Promise<string> => {
      manager.hostSessions.mockResolvedValueOnce([thread]);
      native.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      await expect(call(Channels.agentSessionAction, req)).resolves.toEqual({ ok: true, cancelled: true });
      return (native.showMessageBox.mock.calls.at(-1)![0] as Electron.MessageBoxOptions).detail ?? '';
    };
    // Every terminal tab main reads (cockpit-mux, running): only the standing line, for what no backend shows.
    terminalCaveats.mockResolvedValueOnce({ sessionPerTab: false, muxStopped: false });
    const none = await detail();
    expect(none).toContain(TERMINAL_STANDING_CAVEAT);
    expect(none).toMatch(/shell prompt.*new Codex window.*\/resume or \/clear/);
    expect(none).not.toContain(TERMINAL_TAB_CAVEAT);
    expect(none).not.toContain(MUX_STOPPED_CAVEAT);
    terminalCaveats.mockResolvedValueOnce({ sessionPerTab: false, muxStopped: true });
    const stopped = await detail();
    expect(stopped).toContain(MUX_STOPPED_CAVEAT);
    expect(stopped).toMatch(/may still be running/);
    expect(stopped).toContain(TERMINAL_STANDING_CAVEAT);
    expect(stopped).not.toContain(TERMINAL_TAB_CAVEAT);
    terminalCaveats.mockRejectedValueOnce(new Error('tmux hung'));
    const unknown = await detail();
    expect(unknown).toContain(TERMINAL_STANDING_CAVEAT);
    expect(unknown).toContain(TERMINAL_TAB_CAVEAT);
    expect(unknown).toContain(MUX_STOPPED_CAVEAT);
    expect(manager.hostSessionAction).not.toHaveBeenCalled();
  });

  it('refuses every action when the terminal windows cannot be read, and counts one of any project', async () => {
    const req = { projectId: 'p1', harness: 'claude', cwd: base, sessionId: 'sess-00000009', action: 'archive', archived: false };
    terminalSessions.mockRejectedValueOnce(new Error('mux daemon timed out'));
    await expect(call(Channels.agentSessionAction, req)).rejects.toThrow(/nothing was changed/);
    terminalSessions.mockResolvedValueOnce([{ harness: 'claude', sessionId: 'sess-00000009' }]);
    await expect(call(Channels.agentSessionAction, req)).rejects.toThrow(/open in a tab/);
    expect(localActions).not.toHaveBeenCalled();
    await expect(call(Channels.agentSessionAction, req)).resolves.toEqual({ ok: true });
    expect(terminalSessions).toHaveBeenCalledTimes(3);
  });

  it('lists this machine\'s sessions for a local project exactly as before', async () => {
    await expect(call(Channels.agentListSessions, { projectId: 'p1', harness: 'claude', cwd: base })).resolves.toEqual({
      sessions: [{ id: 'local-1', title: 'on this machine', updatedAt: 1, fromCockpit: true }],
    });
    expect(listed).toEqual([{ harness: 'claude', cwd: base }]);
    expect(manager.hostSessions).not.toHaveBeenCalled();
  });

  it("acts on this machine's session for a local project, never through a helper", async () => {
    await expect(
      call(Channels.agentSessionAction, { projectId: 'p1', harness: 'claude', cwd: base, sessionId: 'sess-0001', action: 'unarchive', archived: true }),
    ).resolves.toEqual({ ok: true });
    expect(localActions).toHaveBeenCalledWith('claude', base, 'sess-0001', 'unarchive', true);
    expect(manager.hostSessionAction).not.toHaveBeenCalled();
    await expect(
      call(Channels.agentSessionAction, { projectId: 'gone', harness: 'claude', cwd: base, sessionId: 'sess-0001', action: 'archive' }),
    ).rejects.toThrow(/no live session/);
  });
});

describe('connection gate and notification request', () => {
  it('status-watch and attach refuse a project that is no longer connected (a late call after detach)', async () => {
    manager.watchProject.mockClear();
    manager.attach.mockClear();
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).resolves.toMatchObject({ statuses: expect.any(Array) });
    await expect(call(Channels.agentAttach, { projectId: 'p1', agentId: 'a1' })).resolves.toEqual({ ok: true });
    connected.delete('p1');
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).rejects.toThrow(/not connected/);
    await expect(call(Channels.agentAttach, { projectId: 'p1', agentId: 'a1' })).rejects.toThrow(/not connected/);
    expect(manager.watchProject).toHaveBeenCalledTimes(1);
    expect(manager.attach).toHaveBeenCalledTimes(1);
    connected.add('p1');
  });

  it('notify-need validates explicit ids and forwards the text to the main notifier', async () => {
    notifier.show.mockClear();
    await expect(
      call(Channels.agentNotifyNeed, { projectId: 'p1', agentId: 'a1', title: 'Claude needs you', body: 'api · Alpha' }),
    ).resolves.toEqual({ shown: true });
    expect(notifier.show).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, { title: 'Claude needs you', body: 'api · Alpha' });
    await expect(call(Channels.agentNotifyNeed, { agentId: 'a1', title: 't' })).rejects.toThrow(/invalid projectId/);
    await expect(call(Channels.agentNotifyNeed, { projectId: 'p1', title: 't' })).rejects.toThrow(/invalid agentId/);
    await expect(call(Channels.agentNotifyNeed, { projectId: 'p1', agentId: 'a1' })).rejects.toThrow(/invalid title/);
    expect(notifier.show).toHaveBeenCalledTimes(1);
  });
});

describe('agent panes on the mux (main half of the pane binding)', () => {
  it('binds a pane after a consented start, with the caller\'s split target', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await recordConsent(store, 'claude', dir);
    await call(Channels.agentStart, { projectId: 'p1', cwd: dir, harness: 'claude', place: { paneId: 'pane-7', direction: 'vertical' } });
    expect(panes.bind).toHaveBeenCalledWith(
      { projectId: 'p1', agentId: 'agent-1' },
      { paneId: 'pane-7', direction: 'vertical' },
      // The resume facts main keeps for the pane: the RESOLVED directory, never the renderer's string.
      { harness: 'claude', cwd: dir, sessionId: null },
    );
  });

  it('keeps the resumed session id as the pane\'s resume fact, and forwards a later harness session id', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await recordConsent(store, 'codex', dir);
    await call(Channels.agentStart, { projectId: 'p1', cwd: dir, harness: 'codex', resume: 'thread-12345678' });
    expect(panes.bind).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1' }, undefined, {
      harness: 'codex',
      cwd: dir,
      sessionId: 'thread-12345678',
      // No conversation is claimed from the resume id alone (the pane layer carries it from the resumed facts).
    });
    sessionListener!({ projectId: 'p1', agentId: 'agent-1' }, 'thread-abcdefgh');
    expect(panes.noteSession).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1' }, 'thread-abcdefgh');
  });

  it('records a turn for the pane\'s resume path only once the session took it', async () => {
    panes.noteTurn.mockClear();
    await call(Channels.agentSend, { projectId: 'p1', agentId: 'agent-1', text: 'hi' });
    expect(panes.noteTurn).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1' });
    panes.noteTurn.mockClear();
    manager.send.mockResolvedValueOnce({ ok: false, error: 'busy' } as never);
    await expect(call(Channels.agentSend, { projectId: 'p1', agentId: 'agent-1', text: 'hi' })).rejects.toThrow('busy');
    expect(panes.noteTurn).not.toHaveBeenCalled();
  });

  it('a refused (pre-consent) start has no host and so no pane', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    expect(isConsentRequired(await start(dir).catch((e: unknown) => e))).toBe(true);
    expect(panes.bind).not.toHaveBeenCalled();
  });

  it('rejects a malformed place before starting anything', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await recordConsent(store, 'claude', dir);
    for (const place of [
      { paneId: '' },
      [],
      { paneId: 'pane 7' },
      { paneId: 'pane-7\n' },
      { paneId: 'p'.repeat(129) },
      { paneId: 'pane-7', direction: 'diagonal' },
      { paneId: 'pane-7', sessionId: 'other' },
    ]) {
      await expect(call(Channels.agentStart, { projectId: 'p1', cwd: dir, harness: 'claude', place })).rejects.toThrow(/invalid place/);
    }
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('closes through the panes seam, so the session stops before its pane goes', async () => {
    await call(Channels.agentClose, { projectId: 'p1', agentId: 'agent-1' });
    expect(panes.close).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1' });
  });

  it('reconciles after the status watch and on request', async () => {
    await call(Channels.agentStatusWatch, { projectId: 'p1' });
    expect(panes.reconcile).toHaveBeenCalledWith('p1');
    await expect(call(Channels.agentPanesReconcile, { projectId: 'p1' })).resolves.toMatchObject({ supported: true });
  });

  it('a failing reconcile after the status watch is handled (never an unhandled rejection) and rejects on request', async () => {
    const failed = Promise.reject(new Error('daemon busy'));
    const handled = vi.spyOn(failed, 'catch');
    panes.reconcile.mockReturnValueOnce(failed as never);
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).resolves.toMatchObject({ statuses: expect.any(Array) });
    expect(handled).toHaveBeenCalled();
    await failed.catch(() => undefined);
    panes.reconcile.mockRejectedValueOnce(new Error('daemon busy'));
    await expect(call(Channels.agentPanesReconcile, { projectId: 'p1' })).rejects.toThrow('daemon busy');
  });
});

describe('remembered sessions are started again in the background: nothing waits for the pass', () => {
  /** A pass that never settles on its own: what is answered meanwhile is what the user sees at once. */
  const hold = (): (() => void) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    restorer.restore.mockImplementation(async () => {
      order.push('restore');
      await gate;
    });
    return release;
  };
  afterEach(() => {
    restorer.restore.mockImplementation(async () => {
      order.push('restore');
    });
  });

  it("agent:list answers at once with the helper's sessions and the remembered tabs, the restore started first", async () => {
    const release = hold();
    manager.listed.mockImplementationOnce(async () => {
      order.push('list');
      return [{ agentId: 'a1' }];
    });
    await expect(call(Channels.agentList, { projectId: 'p1' })).resolves.toEqual({
      hosts: [{ agentId: 'a1' }, { agentId: 'remembered' }],
    });
    // Answered while the pass is still running: it was asked for (so its sessions are restoring), not awaited.
    expect(order).toEqual(['restore', 'list']);
    expect(restorer.restore).toHaveBeenCalledWith('p1');
    expect(restorer.tabs).toHaveBeenCalledWith('p1', [{ agentId: 'a1' }]);
    release();
  });

  it('agent:list rejects only when the helper cannot list, never for a failed pass, and never for a project that is not live', async () => {
    restorer.restore.mockRejectedValueOnce(new Error('helper unavailable'));
    await expect(call(Channels.agentList, { projectId: 'p1' })).resolves.toMatchObject({ hosts: expect.any(Array) });
    manager.listed.mockRejectedValueOnce(new Error('the project is not connected'));
    await expect(call(Channels.agentList, { projectId: 'p1' })).rejects.toThrow('not connected');
    restorer.restore.mockClear();
    await expect(call(Channels.agentList, { projectId: 'gone' })).rejects.toThrow(/no live session/);
    expect(restorer.restore).not.toHaveBeenCalled();
  });

  it('the status watch and the pane reconcile start the restore and answer without waiting for it', async () => {
    const release = hold();
    manager.watchProject.mockImplementationOnce(async (projectId: string) => {
      order.push('watch');
      return [{ agentId: 'a1', projectId }];
    });
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).resolves.toMatchObject({ statuses: expect.any(Array) });
    expect(order).toEqual(['restore', 'watch']);

    order.length = 0;
    panes.reconcile.mockImplementationOnce(async (projectId: string) => {
      order.push('reconcile');
      return { projectId, supported: true, canCreate: false, panes: [], created: [] };
    });
    await expect(call(Channels.agentPanesReconcile, { projectId: 'p1' })).resolves.toMatchObject({ supported: true });
    expect(order).toEqual(['restore', 'reconcile']);
    release();

    restorer.restore.mockRejectedValue(new Error('helper unavailable'));
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).resolves.toMatchObject({ statuses: expect.any(Array) });
    await expect(call(Channels.agentPanesReconcile, { projectId: 'p1' })).resolves.toMatchObject({ supported: true });
  });

  it('a project that is not connected is restored by neither', async () => {
    connected.delete('p1');
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).rejects.toThrow(/not connected/);
    await expect(call(Channels.agentPanesReconcile, { projectId: 'p1' })).rejects.toThrow(/not connected/);
    expect(restorer.restore).not.toHaveBeenCalled();
    connected.add('p1');
  });
});

describe('agent:set-setting for a dangerous permission mode', () => {
  const set = (setting: string, value: string, confirmed?: boolean): Promise<unknown> =>
    call(Channels.agentSetSetting, { projectId: 'p1', agentId: 'a1', setting, value, ...(confirmed === undefined ? {} : { confirmed }) });
  beforeEach(() => {
    manager.setSetting.mockClear();
    snapshotCwd = join(base, 'proj');
    mkdirSync(snapshotCwd);
  });

  it('passes a safe mode through without a confirm', async () => {
    await set('permissionMode', 'acceptEdits');
    await set('effort', 'high');
    // Codex presets and custom values with no dangerous part.
    await set('permissions', 'ask');
    await set('permissions', 'read-only');
    await set('permissions', 'custom:untrusted:read-only:user');
    expect(manager.setSetting).toHaveBeenCalledTimes(5);
  });

  it.each([
    ['permissionMode', 'bypassPermissions'],
    ['permissions', 'full-access'],
    ['permissions', 'auto-review'],
    // A custom value with any part that takes the user out of approvals or the sandbox away.
    ['permissions', 'custom:never:workspace-write:user'],
    ['permissions', 'custom:on-request:danger-full-access:user'],
    ['permissions', 'custom:untrusted:read-only:auto_review'],
    // A value that is neither a preset nor a valid custom value is held to the same gate.
    ['permissions', 'custom:on-request:workspace-write:guardian_subagent'],
    ['permissions', 'bogus'],
  ])('refuses %s=%s without an explicit confirm', async (setting, value) => {
    await expect(set(setting, value)).rejects.toThrow(/explicit confirmation/);
    await expect(set(setting, value, false)).rejects.toThrow(/explicit confirmation/);
    expect(manager.setSetting).not.toHaveBeenCalled();
  });

  it('refuses a confirmed one in a directory the user has not approved', async () => {
    const err = await set('permissionMode', 'bypassPermissions', true).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(manager.setSetting).not.toHaveBeenCalled();
  });

  it('applies a confirmed one in an approved directory', async () => {
    await recordConsent(store, 'claude', snapshotCwd, LOCAL_SCOPE);
    await set('permissionMode', 'bypassPermissions', true);
    expect(manager.setSetting).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'permissionMode', 'bypassPermissions');
  });

  it('the Codex Auto-review preset needs the confirm and the Codex consent for the directory', async () => {
    manager.snapshot.mockReturnValue({ harness: 'codex', cwd: snapshotCwd });
    try {
      expect(isConsentRequired(await set('permissions', 'auto-review', true).catch((e: unknown) => e))).toBe(true);
      expect(manager.setSetting).not.toHaveBeenCalled();
      await recordConsent(store, 'codex', snapshotCwd, LOCAL_SCOPE);
      await set('permissions', 'auto-review', true);
      expect(manager.setSetting).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'permissions', 'auto-review');
    } finally {
      manager.snapshot.mockReturnValue({ harness: 'claude', cwd: snapshotCwd });
    }
  });
});

describe("agent:shell (the user's own !command)", () => {
  const run = (req: Record<string, unknown>): Promise<unknown> => call(Channels.agentShell, { projectId: 'p1', agentId: 'a1', ...req });
  beforeEach(() => {
    manager.shell.mockClear();
    snapshotCwd = join(base, 'proj');
    mkdirSync(snapshotCwd);
    manager.snapshot.mockReturnValue({ harness: 'codex', cwd: snapshotCwd });
  });
  afterEach(() => {
    manager.snapshot.mockReturnValue({ harness: 'claude', cwd: snapshotCwd });
  });

  it('refuses a command without the explicit confirm', async () => {
    await recordConsent(store, 'codex', snapshotCwd, LOCAL_SCOPE);
    await expect(run({ command: 'ls' })).rejects.toThrow(/explicit confirmation/);
    await expect(run({ command: 'ls', confirmed: false })).rejects.toThrow(/explicit confirmation/);
    await expect(run({ command: 'ls', confirmed: 'true' })).rejects.toThrow(/explicit confirmation/);
    expect(manager.shell).not.toHaveBeenCalled();
  });

  it.each([
    ['no command', {}],
    ['an empty one', { command: '  ' }],
    ['two lines', { command: 'ls\nrm -rf x' }],
    ['a control character', { command: 'echo \u001b[2J' }],
    ['an invisible character', { command: 'rm\u200b -rf x' }],
    ['a long one', { command: 'x'.repeat(4097) }],
    ['a non-string', { command: ['ls'] }],
    ['a non-boolean exclude', { command: 'ls', excludeFromContext: 'yes' }],
  ])('refuses %s, confirmed or not', async (_name, req) => {
    await recordConsent(store, 'codex', snapshotCwd, LOCAL_SCOPE);
    await expect(run({ ...req, confirmed: true })).rejects.toThrow();
    expect(manager.shell).not.toHaveBeenCalled();
  });

  it('refuses a confirmed one in a directory the user has not approved for the harness', async () => {
    await recordConsent(store, 'claude', snapshotCwd, LOCAL_SCOPE);
    const err = await run({ command: 'ls', confirmed: true }).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(manager.shell).not.toHaveBeenCalled();
  });

  it('refuses for a session that is not attached or a project that is gone', async () => {
    manager.snapshot.mockReturnValueOnce(null);
    await expect(run({ command: 'ls', confirmed: true })).rejects.toThrow(/not attached/);
    await expect(call(Channels.agentShell, { projectId: 'gone', agentId: 'a1', command: 'ls', confirmed: true })).rejects.toThrow(/no live session/);
    expect(manager.shell).not.toHaveBeenCalled();
  });

  it('runs a confirmed one in an approved directory, trimmed, and turns a refusal into a rejection', async () => {
    await recordConsent(store, 'codex', snapshotCwd, LOCAL_SCOPE);
    await expect(run({ command: '  git status ', confirmed: true })).resolves.toEqual({});
    expect(manager.shell).toHaveBeenLastCalledWith({ projectId: 'p1', agentId: 'a1' }, 'git status', false);
    await run({ command: 'ls', excludeFromContext: true, confirmed: true });
    expect(manager.shell).toHaveBeenLastCalledWith({ projectId: 'p1', agentId: 'a1' }, 'ls', true);
    await expect(run({ command: 'busy', confirmed: true })).rejects.toThrow(/turn is running/);
  });
});

describe("agent:set-setting for a Pi session's tool level", () => {
  const set = (value: string, confirmed?: boolean): Promise<unknown> =>
    call(Channels.agentSetSetting, { projectId: 'p1', agentId: 'a1', setting: 'toolAccess', value, ...(confirmed === undefined ? {} : { confirmed }) });
  beforeEach(() => {
    manager.setToolAccess.mockClear();
    manager.setSetting.mockClear();
    toolAccessRoots.length = 0;
    snapshotCwd = join(base, 'proj');
    mkdirSync(snapshotCwd);
    manager.snapshot.mockReturnValue({ harness: 'pi', cwd: snapshotCwd });
  });
  afterEach(() => manager.snapshot.mockReturnValue({ harness: 'claude', cwd: snapshotCwd }));

  it('full access needs the confirm and the Pi approval; it is a restart through the manager, never a plain setting', async () => {
    await expect(set('tools-configured')).rejects.toThrow(/explicit confirmation/);
    expect(isConsentRequired(await set('tools-configured', true).catch((e: unknown) => e))).toBe(true);
    expect(manager.setToolAccess).not.toHaveBeenCalled();
    await recordConsent(store, 'pi', snapshotCwd, LOCAL_SCOPE);
    await set('tools-configured', true);
    expect(manager.setToolAccess).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'tools-configured', expect.any(Function));
    expect(manager.setSetting).not.toHaveBeenCalled();
  });

  it('read-only needs no confirm, and the restart still checks the directory again', async () => {
    const err = await set('tools-read-only').catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true); // the authorizer refused: the approval was withdrawn
    await recordConsent(store, 'pi', snapshotCwd, LOCAL_SCOPE);
    await set('tools-read-only');
    expect(toolAccessRoots).toEqual([snapshotCwd]);
    expect(manager.setSetting).not.toHaveBeenCalled();
  });
});

describe("agent:set-setting for an agy session's level (AT13, AT28)", () => {
  const set = (value: string, confirmed?: boolean): Promise<unknown> =>
    call(Channels.agentSetSetting, { projectId: 'p1', agentId: 'a1', setting: 'agyLevel', value, ...(confirmed === undefined ? {} : { confirmed }) });
  beforeEach(() => {
    manager.setAgyLevel.mockClear();
    manager.setSetting.mockClear();
    toolAccessRoots.length = 0;
    snapshotCwd = join(base, 'proj');
    mkdirSync(snapshotCwd);
    manager.snapshot.mockReturnValue({ harness: 'agy', cwd: snapshotCwd });
  });
  afterEach(() => manager.snapshot.mockReturnValue({ harness: 'claude', cwd: snapshotCwd }));

  it('Skip permissions needs the confirm and the agy approval; it goes to the manager with the consent check, never a plain setting', async () => {
    await expect(set('skip-permissions')).rejects.toThrow(/explicit confirmation/);
    await expect(set('skip-permissions', false)).rejects.toThrow(/explicit confirmation/);
    await recordConsent(store, 'claude', snapshotCwd, LOCAL_SCOPE);
    expect(isConsentRequired(await set('skip-permissions', true).catch((e: unknown) => e))).toBe(true);
    expect(manager.setAgyLevel).not.toHaveBeenCalled();
    await recordConsent(store, 'agy', snapshotCwd, LOCAL_SCOPE);
    await set('skip-permissions', true);
    expect(manager.setAgyLevel).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'skip-permissions', expect.any(Function));
    expect(toolAccessRoots).toEqual([snapshotCwd]);
    expect(manager.setSetting).not.toHaveBeenCalled();
  });

  it('Auto (withheld) and an unknown value are held to the dangerous gate', async () => {
    for (const v of ['auto', 'bypassPermissions', 'everything']) await expect(set(v)).rejects.toThrow(/explicit confirmation/);
    expect(manager.setAgyLevel).not.toHaveBeenCalled();
  });

  it('a mode needs no confirm; the manager still gets the consent check for a restart out of Skip permissions', async () => {
    // The stand-in manager always restarts (as from Skip permissions): its authorizer refuses an unapproved directory.
    expect(isConsentRequired(await set('plan').catch((e: unknown) => e))).toBe(true);
    expect(manager.setAgyLevel).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'plan', expect.any(Function));
    await recordConsent(store, 'agy', snapshotCwd, LOCAL_SCOPE);
    await set('plan');
    expect(toolAccessRoots).toEqual([snapshotCwd]);
    expect(manager.setSetting).not.toHaveBeenCalled();
  });
});

describe('agent:start for agy consent (AT12)', () => {
  it('refuses an unconsented directory, and one approved only for another harness; starts in the resolved path once approved', async () => {
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    expect(isConsentRequired(await start(link, 'agy').catch((e: unknown) => e))).toBe(true);
    await recordConsent(store, 'claude', real);
    await recordConsent(store, 'pi', real);
    expect(isConsentRequired(await start(link, 'agy').catch((e: unknown) => e))).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
    await recordConsent(store, 'agy', real);
    await start(link, 'agy');
    expect(starts).toEqual([expect.objectContaining({ root: real, harness: 'agy' })]);
  });
});

describe('agent:set-permission-defaults', () => {
  const safe = {
    claude: { permissionMode: 'auto' },
    codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
    agy: { agyLevel: 'default' },
  };
  const set = (permissions: unknown, confirmed?: boolean): Promise<unknown> =>
    call(Channels.agentSetPermissionDefaults, { permissions, ...(confirmed === undefined ? {} : { confirmed }) });

  it('saves a safe default without a confirm and refuses an invalid one', async () => {
    expect(await set(safe)).toMatchObject({ settings: { agentPermissions: safe } });
    await expect(set({ ...safe, codex: { approvalPolicy: 'on-failure', sandbox: 'workspace-write' } })).rejects.toThrow(/invalid/);
    expect(settings.agentPermissions).toEqual(safe);
  });

  it('refuses a new dangerous default without the confirm, saving nothing, and saves it with one', async () => {
    const danger = { ...safe, codex: { approvalPolicy: 'never', sandbox: 'danger-full-access' } };
    await expect(set(danger)).rejects.toThrow(/explicit confirmation/);
    await expect(set(danger, false)).rejects.toThrow(/explicit confirmation/);
    expect(settings.agentPermissions).toEqual(DEFAULT_SETTINGS.agentPermissions);
    await set(danger, true);
    expect(settings.agentPermissions).toEqual(danger);
    // A change to another field keeps the confirmed value without asking again.
    await set({ ...danger, claude: { permissionMode: 'plan' } });
    expect(settings.agentPermissions.claude.permissionMode).toBe('plan');
    // Back to safe and then dangerous again asks again.
    await set(safe);
    await expect(set(danger)).rejects.toThrow(/explicit confirmation/);
  });

  it('an Auto-review Codex default (reviewer auto_review) needs the confirm too, and is saved with its reviewer', async () => {
    await set(safe);
    const autoReview = { ...safe, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' } };
    await expect(set(autoReview)).rejects.toThrow(/explicit confirmation/);
    expect(settings.agentPermissions).toEqual(safe);
    await set(autoReview, true);
    expect(settings.agentPermissions).toEqual(autoReview);
    await expect(set({ ...safe, codex: { ...safe.codex, approvalsReviewer: 'guardian_subagent' } }, true)).rejects.toThrow(/invalid/);
    expect(settings.agentPermissions).toEqual(autoReview);
  });

  it('an agy Skip permissions default needs the confirm and is reported newly dangerous; Auto is never a default (AT28)', async () => {
    await set(safe);
    const skip = { ...safe, agy: { agyLevel: 'skip-permissions' } };
    await expect(set(skip)).rejects.toThrow(/explicit confirmation/);
    expect(settings.agentPermissions).toEqual(safe);
    await set(skip, true);
    expect(settings.agentPermissions).toEqual(skip);
    // Kept, without asking again, while another field changes; Accept edits or Plan need no confirm.
    await set({ ...skip, claude: { permissionMode: 'plan' } });
    expect(settings.agentPermissions.agy.agyLevel).toBe('skip-permissions');
    await set({ ...safe, agy: { agyLevel: 'accept-edits' } });
    expect(settings.agentPermissions.agy.agyLevel).toBe('accept-edits');
    await expect(set({ ...safe, agy: { agyLevel: 'auto' } }, true)).rejects.toThrow(/invalid/);
    expect(settings.agentPermissions.agy.agyLevel).toBe('accept-edits');
  });
});

describe('agent:queue-send-all-now', () => {
  it('passes the explicit pane to the manager and resolves with how many went; an older host is refused, never a silent success', async () => {
    manager.sendAllQueuedNow.mockClear();
    await expect(call(Channels.agentQueueSendAllNow, { projectId: 'p1', agentId: 'a1' })).resolves.toEqual({ sent: 3 });
    expect(manager.sendAllQueuedNow).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' });
    await expect(call(Channels.agentQueueSendAllNow, { projectId: 'p1', agentId: 'old' })).rejects.toThrow('invalid command');
    // A reply without the count (it cannot come from this build's host) reads as none sent.
    await expect(call(Channels.agentQueueSendAllNow, { projectId: 'p1', agentId: 'other' })).resolves.toEqual({ sent: 0 });
  });
});

describe('agent:queue-cancel', () => {
  it('passes the explicit pane and queued id to the manager and resolves with the full text taken back', async () => {
    manager.cancelQueued.mockClear();
    await expect(call(Channels.agentQueueCancel, { projectId: 'p1', agentId: 'a1', queueId: 'q1' })).resolves.toEqual({
      text: 'the full text',
    });
    expect(manager.cancelQueued).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'q1');
  });

  it("rejects with the session's refusal, and refuses a request without a queued id", async () => {
    await expect(call(Channels.agentQueueCancel, { projectId: 'p1', agentId: 'a1', queueId: 'q2' })).rejects.toThrow(
      'That message was already sent',
    );
    manager.cancelQueued.mockClear();
    await expect(call(Channels.agentQueueCancel, { projectId: 'p1', agentId: 'a1' })).rejects.toThrow(/invalid queueId/);
    expect(manager.cancelQueued).not.toHaveBeenCalled();
  });
});

describe('agent:compact and agent:goal', () => {
  const ref = { projectId: 'p1', agentId: 'a1' };

  it('forwards a goal action with its objective only for set, and answers with the note', async () => {
    await expect(call(Channels.agentGoal, { ...ref, action: 'set', objective: 'ship it' })).resolves.toEqual({ note: 'goal set' });
    expect(manager.goal).toHaveBeenLastCalledWith(ref, 'set', 'ship it');
    await expect(call(Channels.agentGoal, { ...ref, action: 'clear', objective: 'ignored' })).resolves.toEqual({ note: 'goal clear' });
    expect(manager.goal).toHaveBeenLastCalledWith(ref, 'clear');
    await expect(call(Channels.agentGoal, { ...ref, action: 'resume', objective: 'ignored' })).resolves.toEqual({ note: 'goal resume' });
    expect(manager.goal).toHaveBeenLastCalledWith(ref, 'resume');
    await expect(call(Channels.agentGoal, { ...ref, action: 'pause' })).rejects.toThrow('invalid goal action');
    await expect(call(Channels.agentGoal, { ...ref, action: 'set' })).rejects.toThrow('invalid objective');
    expect(manager.goal).toHaveBeenCalledTimes(3);
  });

  it("turns the session's refusal of a compact into a rejection", async () => {
    await expect(call(Channels.agentCompact, ref)).rejects.toThrow('A turn is running: compact when it has ended');
    expect(manager.compact).toHaveBeenCalledWith(ref);
  });

  it('forwards compact instructions, trimmed, and refuses ones that are not text', async () => {
    await expect(call(Channels.agentCompact, { ...ref, instructions: '  keep the plan ' })).rejects.toThrow();
    expect(manager.compact).toHaveBeenLastCalledWith(ref, 'keep the plan');
    await expect(call(Channels.agentCompact, { ...ref, instructions: 3 })).rejects.toThrow('invalid instructions');
    await expect(call(Channels.agentCompact, { ...ref, instructions: 'x'.repeat(AGENT_TEXT_LIMIT + 1) })).rejects.toThrow('invalid instructions');
    expect(manager.compact).toHaveBeenCalledTimes(2);
  });
});

describe('images in a prompt (gap 24)', () => {
  const image = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', name: 'shot.png' };

  it('checks the images again in main and passes them to the session, never the renderer\'s thumbnail', async () => {
    manager.send.mockClear();
    await call(Channels.agentSend, { projectId: 'p1', agentId: 'agent-1', text: 'look', images: [{ ...image, thumbnail: 'data:image/png;base64,AAAA' }] });
    expect(manager.send).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1' }, 'look', [image]);
    manager.send.mockClear();
    await call(Channels.agentSend, { projectId: 'p1', agentId: 'agent-1', text: 'plain' });
    expect(manager.send).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1' }, 'plain');
  });

  it('refuses images whose bytes are not an image before anything is sent', async () => {
    manager.send.mockClear();
    const key = Buffer.from('-----BEGIN OPENSSH PRIVATE KEY-----').toString('base64');
    await expect(
      call(Channels.agentSend, { projectId: 'p1', agentId: 'agent-1', text: 'look', images: [{ mimeType: 'image/png', data: key }] }),
    ).rejects.toThrow(/not the type it claims|not a PNG/);
    await expect(call(Channels.agentSend, { projectId: 'p1', agentId: 'agent-1', text: 'look', images: 'x' })).rejects.toThrow('invalid images');
    expect(manager.send).not.toHaveBeenCalled();
  });

  it('gives a queued message\'s images back with its text', async () => {
    manager.cancelQueued.mockResolvedValueOnce({ ok: true, text: 'with a picture', images: [image] } as never);
    await expect(call(Channels.agentQueueCancel, { projectId: 'p1', agentId: 'a1', queueId: 'q1' })).resolves.toEqual({ text: 'with a picture', images: [image] });
  });

  it('registers the picker channel', () => {
    expect(handlers.has(Channels.agentPickImages)).toBe(true);
  });
});

describe('agent:fork and agent:subagent-stop', () => {
  const ref = { projectId: 'p1', agentId: 'a1' };

  it('forks under the source directory\'s consent, resolved, and gives the new tab its own pane', async () => {
    forks.length = 0;
    forkHarness = 'claude';
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    snapshotCwd = link;
    // No approval: refused before anything starts.
    expect(isConsentRequired(await call(Channels.agentFork, { ...ref, title: 'fix' }).catch((e: unknown) => e))).toBe(true);
    expect(panes.bind).not.toHaveBeenCalled();
    await recordConsent(store, 'claude', real);
    await expect(call(Channels.agentFork, { ...ref, title: '  fix   login ' })).resolves.toEqual({
      agentId: 'agent-fork',
      harness: 'claude',
      cwd: real,
      title: 'fix login (fork)',
    });
    expect(forks.at(-1)).toEqual({ title: 'fix login (fork)', root: real });
    expect(panes.bind).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-fork' }, undefined, { harness: 'claude', cwd: real, sessionId: null });
    // The consent is the source harness's own: Codex is refused with only Claude approved.
    forkHarness = 'codex';
    expect(isConsentRequired(await call(Channels.agentFork, ref).catch((e: unknown) => e))).toBe(true);
    // A project that is not live is refused before the manager is asked.
    await expect(call(Channels.agentFork, { projectId: 'gone', agentId: 'a1' })).rejects.toThrow(/no live session/);
    expect(manager.fork).toHaveBeenCalledTimes(3);
  });

  it('names a fork without a title after its harness', async () => {
    forkHarness = 'claude';
    const dir = join(base, 'p');
    mkdirSync(dir);
    snapshotCwd = dir;
    await recordConsent(store, 'claude', dir);
    await expect(call(Channels.agentFork, ref)).resolves.toMatchObject({ title: 'Claude (fork)' });
  });

  it('stops one subagent by its item id, and turns a refusal into a rejection', async () => {
    await expect(call(Channels.agentSubagentStop, { ...ref, itemId: 'a' })).resolves.toEqual({});
    expect(manager.stopSubagent).toHaveBeenLastCalledWith(ref, 'a');
    await expect(call(Channels.agentSubagentStop, { ...ref, itemId: 'b' })).rejects.toThrow('Could not stop the subagent: gone');
    await expect(call(Channels.agentSubagentStop, ref)).rejects.toThrow(/itemId/);
    expect(manager.stopSubagent).toHaveBeenCalledTimes(2);
  });

  it('searches the session for an @ mention and passes on only paths inside it; a refusal rejects', async () => {
    await expect(call(Channels.agentFiles, { ...ref, query: 'a' })).resolves.toEqual({ files: [{ path: 'src/a.ts', dir: false }], truncated: true });
    expect(manager.searchFiles).toHaveBeenLastCalledWith(ref, 'a');
    await expect(call(Channels.agentFiles, { ...ref, query: 'no' })).rejects.toThrow('cannot search its files');
    await expect(call(Channels.agentFiles, { ...ref, query: 'a'.repeat(201) })).rejects.toThrow(/invalid query/);
    await expect(call(Channels.agentFiles, ref)).rejects.toThrow(/invalid query/);
    expect(manager.searchFiles).toHaveBeenCalledTimes(2);
  });

  it('logs nothing of a file search: neither the query nor a path', async () => {
    const { subscribe } = await import('../logger');
    const seen: unknown[] = [];
    const stop = subscribe((e) => seen.push(e));
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    try {
      await call(Channels.agentFiles, { ...ref, query: 'secretquery' });
      await call(Channels.agentFiles, { ...ref, query: 'no' }).catch(() => undefined);
    } finally {
      stop();
    }
    const logged = JSON.stringify([seen, ...spies.map((s) => s.mock.calls)]);
    spies.forEach((s) => s.mockRestore());
    expect(logged).not.toContain('secretquery');
    expect(logged).not.toContain('src/a.ts');
  });

  it('passes an MCP sign-in on to the session, and no unknown action', async () => {
    await expect(call(Channels.agentMcp, { ...ref, server: 'linear', action: 'sign-in' })).resolves.toEqual({});
    expect(manager.mcpAction).toHaveBeenLastCalledWith(ref, 'linear', 'sign-in');
    await expect(call(Channels.agentMcp, { ...ref, server: 'linear', action: 'login' })).rejects.toThrow(/invalid action/);
  });

  it('closes a fork whose session never ran, and one whose project went while it started; neither gets a pane', async () => {
    forkHarness = 'claude';
    const dir = join(base, 'f');
    mkdirSync(dir);
    snapshotCwd = dir;
    await recordConsent(store, 'claude', dir);
    forkFails = true;
    try {
      await expect(call(Channels.agentFork, ref)).rejects.toThrow('Could not fork the session: no rollout found');
    } finally {
      forkFails = false;
    }
    expect(panes.close).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-fork' });
    expect(panes.bind).not.toHaveBeenCalled();
    panes.close.mockClear();
    forkDone = () => live.delete('p1');
    try {
      await expect(call(Channels.agentFork, ref)).rejects.toThrow(/no live session/);
    } finally {
      forkDone = null;
      live.add('p1');
    }
    expect(panes.close).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-fork' });
    expect(panes.bind).not.toHaveBeenCalled();
  });
});

describe('agent:rewind', () => {
  const ref = { projectId: 'p1', agentId: 'a1' };
  /** Main's own view of an idle Claude session with one rewind point. */
  const rewindable = () => ({
    state: 'idle',
    link: 'attached',
    harness: 'claude',
    cwd: snapshotCwd,
    pending: [],
    queue: [],
    entries: [{ key: 'u:1', type: 'user', text: 'fix it', point: 'P1' }],
    session: { type: 'session', sessionId: 'S', harness: 'claude', capabilities: { rewind: 'files' }, setup: {} },
  });

  it("refuses a bad point or an unconsented directory before anything is sent, and asks with main's own dialog", async () => {
    snapshotCwd = join(base, 'proj');
    mkdirSync(snapshotCwd);
    manager.rewind.mockClear();
    await expect(call(Channels.agentRewind, { ...ref, point: '../x' })).rejects.toThrow('invalid point');
    await expect(call(Channels.agentRewind, { projectId: 'gone', agentId: 'a1', point: 'P1' })).rejects.toThrow(/no live session/);
    manager.snapshot.mockReturnValueOnce(rewindable() as never);
    expect(isConsentRequired(await call(Channels.agentRewind, { ...ref, point: 'P1' }).catch((e: unknown) => e))).toBe(true);
    expect(manager.rewind).not.toHaveBeenCalled();

    await recordConsent(store, 'claude', snapshotCwd);
    native.showMessageBox.mockClear();
    native.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    manager.snapshot.mockReturnValue(rewindable() as never);
    try {
      // The dry run, then main's dialog: Cancel (the default and the dismiss) sends no apply.
      await expect(call(Channels.agentRewind, { ...ref, point: 'P1' })).resolves.toEqual({ status: 'cancelled', note: 'Rewind cancelled' });
      expect(manager.rewind.mock.calls.map((c) => c[2])).toEqual(['preview']);
      const options = native.showMessageBox.mock.calls[0]![0] as Electron.MessageBoxOptions;
      expect(options.buttons).toEqual(['Cancel', 'Rewind files']);
      expect([options.defaultId, options.cancelId]).toEqual([0, 0]);
      expect(options.message).toBe('Rewind 1 file to before "fix it"?');
      expect(options.detail).toContain('  a.ts');
      // Only its own button rewinds.
      native.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
      await expect(call(Channels.agentRewind, { ...ref, point: 'P1' })).resolves.toEqual({ status: 'done', note: 'Claude rewound the 1 file it listed' });
      expect(manager.rewind.mock.calls.map((c) => c[2])).toEqual(['preview', 'preview', 'apply']);
      expect(manager.rewind.mock.calls[2]![3]).toEqual({ kind: 'files', files: [`${snapshotCwd}/a.ts`] });
    } finally {
      manager.snapshot.mockReset();
      manager.snapshot.mockImplementation(() => ({ harness: 'claude', cwd: snapshotCwd }));
    }
  });

  /**
   * The production wiring of the holder and path checks: each case below must refuse before any dialog or apply,
   * through what `registerAgentIpc` passes `runRewind` (the tab memory, the manager, the project's host).
   */
  describe('refusals through the wiring', () => {
    const refused = async (what: RegExp): Promise<void> => {
      await expect(call(Channels.agentRewind, { ...ref, point: 'P1' })).rejects.toThrow(what);
      expect(native.showMessageBox).not.toHaveBeenCalled();
      expect(manager.rewind.mock.calls.map((c) => c[2])).not.toContain('apply');
    };
    beforeEach(async () => {
      snapshotCwd = join(base, 'proj');
      mkdirSync(snapshotCwd);
      await recordConsent(store, 'claude', snapshotCwd);
      manager.rewind.mockClear();
      native.showMessageBox.mockClear();
      native.showMessageBox.mockResolvedValue({ response: 1, checkboxChecked: false });
      manager.snapshot.mockReturnValue(rewindable() as never);
    });
    afterEach(() => {
      native.showMessageBox.mockReset();
      native.showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false });
      manager.snapshot.mockReset();
      manager.snapshot.mockImplementation(() => ({ harness: 'claude', cwd: snapshotCwd }));
      manager.otherHolders.mockReset();
      manager.otherHolders.mockResolvedValue(0);
      manager.resumeStarting.mockReset();
      manager.resumeStarting.mockReturnValue(false);
      heldSessions.mockReset();
      heldSessions.mockReturnValue([]);
      terminalSessions.mockReset();
      terminalSessions.mockResolvedValue([]);
      terminalCaveats.mockReset();
      terminalCaveats.mockResolvedValue({ sessionPerTab: true, muxStopped: false });
      manager.rewind.mockReset();
      manager.rewind.mockImplementation(async (_ref: unknown, _point: string, mode: string) => ({
        ok: true,
        rewind: { kind: 'files', files: [`${snapshotCwd}/a.ts`], ...(mode === 'apply' ? { skippedLinks: 0 } : {}) },
      }));
    });

    it("a remembered tab of the session under another agent id refuses; the pane's own does not", async () => {
      heldSessions.mockReturnValue([{ harness: 'claude', sessionId: 'S', agentId: 'a1' }]);
      await expect(call(Channels.agentRewind, { ...ref, point: 'P1' })).resolves.toMatchObject({ status: 'done' });
      manager.rewind.mockClear();
      native.showMessageBox.mockClear();
      heldSessions.mockReturnValue([
        { harness: 'claude', sessionId: 'S', agentId: 'a1' },
        { harness: 'claude', sessionId: 'S', agentId: 'other-tab' },
      ]);
      await refused(/Another tab holds this session/);
      expect(manager.rewind).not.toHaveBeenCalled();
    });

    it('a live broker or view the manager counts refuses', async () => {
      manager.otherHolders.mockResolvedValue(1);
      await refused(/Another tab holds this session/);
      expect(manager.otherHolders).toHaveBeenCalledWith(ref, 'claude', 'S');
      expect(manager.rewind).not.toHaveBeenCalled();
    });

    it('a resume of the session that is starting refuses', async () => {
      manager.resumeStarting.mockImplementation((harness: string, sessionId: string) => harness === 'claude' && sessionId === 'S');
      await refused(/Another tab holds this session/);
      expect(manager.rewind).not.toHaveBeenCalled();
    });

    it("a cockpit-mux terminal tab running the session refuses, and so does a daemon that cannot be read", async () => {
      terminalSessions.mockResolvedValue([{ harness: 'claude', sessionId: 'S' }]);
      await refused(/A terminal tab runs this session: close it first/);
      terminalSessions.mockReset();
      terminalSessions.mockRejectedValue(new Error('mux daemon timed out'));
      await refused(/Could not check whether another tab holds this session/);
      expect(manager.rewind).not.toHaveBeenCalled();
    });

    it("the dialog carries the terminal tabs' caveats that apply", async () => {
      await expect(call(Channels.agentRewind, { ...ref, point: 'P1' })).resolves.toMatchObject({ status: 'done' });
      const detail = (native.showMessageBox.mock.calls[0]!.at(-1) as Electron.MessageBoxOptions).detail!;
      expect(detail).toContain(`\n\n${TERMINAL_STANDING_CAVEAT}`);
      expect(detail).toContain(TERMINAL_TAB_CAVEAT);
      expect(detail).not.toContain(MUX_STOPPED_CAVEAT);
    });

    it("a file of a project on this machine behind a link out of the root refuses (its real path is checked, not only its name)", async () => {
      const elsewhere = join(base, 'elsewhere');
      mkdirSync(elsewhere);
      symlinkSync(elsewhere, join(snapshotCwd, 'out'));
      manager.rewind.mockImplementation(async () => ({ ok: true, rewind: { kind: 'files', files: [`${snapshotCwd}/out/x.ts`] } }));
      await refused(/outside the session's directory \(.*\/out\/x\.ts\)/);
      expect(manager.rewind.mock.calls.map((c) => c[2])).toEqual(['preview']);
    });
  });
});
