/**
 * T20 (main half): no call resolves through the ambient active project. Through the real `registerIpc`, with a live
 * ACTIVE project whose provider records every call, each provider read, beads write, Download, terminal and mux
 * topology call that names no project, scope or location is refused (`address-required`) before anything
 * resolves: main never even asks which project is active (only `projects:get-active` does), and the active provider
 * is never called. There is no ambient form: a request marked `onScreen` is refused like any other that names
 * nothing. The static half is `addressing.static.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => {
  const state = {
    handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
    settings: {},
    sessions: new Map<string, unknown>(),
    /** Every call any provider received, as `tag:method`. */
    calls: [] as string[],
    active: null as unknown,
    /** The session manager's one read of which project is active (`activeOrRestore` reads it). */
    activeProjectId: null as unknown as { (): string | null; mock: { calls: unknown[][] } },
  };
  return state;
});

/** A provider whose every method (any name) records `tag:method` and resolves to an empty value. */
function recordingProvider(tag: string, kind: 'local' | 'remote' = 'local'): unknown {
  return new Proxy(
    { projectId: tag, kind },
    {
      get(target, prop) {
        if (prop in target) return (target as Record<string | symbol, unknown>)[prop];
        if (typeof prop !== 'string' || prop === 'then') return undefined;
        return (...args: unknown[]) => {
          void args;
          h.calls.push(`${tag}:${prop}`);
          return Promise.resolve(prop === 'openTerminal' ? { id: 't1' } : []);
        };
      },
    },
  );
}

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  dialog: { showSaveDialog: () => Promise.resolve({ canceled: true }) },
  ipcMain: {
    handle: (channel: string, fn: (e: unknown, req?: unknown) => Promise<unknown>) => {
      h.handlers.set(channel, fn);
    },
  },
}));
vi.mock('../providers', async () => {
  const { vi: v } = await import('vitest');
  h.activeProjectId = v.fn(() => (h.active ? 'ACTIVE' : null)) as never;
  return {
    sessionManager: {
      setStatusListener: () => undefined,
      setWatchListener: () => undefined,
      locationManager: () => ({ isLive: () => false, setActiveWorktree: () => Promise.resolve() }),
      setActiveWorktree: () => Promise.resolve(),
      holdPanelLocation: () => Promise.resolve(),
      panelLocationUnwatched: () => false,
      onEviction: () => () => undefined,
      get: (id: string) => h.sessions.get(id),
      activeProjectId: h.activeProjectId,
      activate: () => Promise.resolve(h.active),
      callbackReady: () => Promise.resolve(),
      statusOf: () => ({ state: 'connected' }),
      touch: () => undefined,
    },
    callbackBroker: { onOpen: () => () => undefined },
    localCallbackEnvironment: () => () => undefined,
  };
});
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
vi.mock('../config', () => ({
  onSettingsSaved: () => () => undefined,
  loadSettings: () => h.settings,
  saveSettings: () => h.settings,
}));
vi.mock('../fonts', () => ({ listSystemFonts: async () => [] }));

import { registerIpc } from './index';

const call = (channel: string, req?: unknown): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return handler({}, req);
};

/**
 * Every channel that reads, writes or acts through a provider, with the rest of a valid request and NO address.
 * Each must be refused `address-required`. (`watch:set-active-worktree` and the `mux-sessions` destroy and pin require
 * a project as a plain argument; they are covered by the sweep below.)
 */
const UNADDRESSED: Array<[string, Record<string, unknown> | undefined]> = [
  [Channels.providerListWorktrees, undefined],
  [Channels.providerListWorktrees, {}],
  [Channels.providerGetChangeset, { worktreePath: '/repo/A' }],
  [Channels.providerGetFileDiff, { worktreePath: '/repo/A', filePath: 'f.ts' }],
  [Channels.providerGetDiffBundle, { worktreePath: '/repo/A', filePath: 'f.ts' }],
  [Channels.providerReadFile, { path: 'f.ts' }],
  [Channels.providerReadFileBytes, { path: 'f.png' }],
  [Channels.providerStat, { path: 'f.ts' }],
  [Channels.providerListDir, { dirPath: '' }],
  [Channels.providerResolvePath, { input: 'f.ts' }],
  [Channels.providerDetectBeads, undefined],
  [Channels.providerGetTaskGraph, {}],
  [Channels.providerGetTask, { issueId: 'x-1' }],
  [Channels.providerBeadsClose, { issueId: 'x-1' }],
  [Channels.providerBeadsReopen, { issueId: 'x-1' }],
  [Channels.providerBeadsComment, { issueId: 'x-1', message: 'm' }],
  [Channels.providerBeadsCreate, { input: { title: 't' } }],
  [Channels.providerBeadsListComments, { issueId: 'x-1' }],
  [Channels.providerResolveBranchPoint, { worktreePath: '/repo/A' }],
  [Channels.filesSaveAs, { path: 'f.ts' }],
  [Channels.terminalOpen, { opts: {} }],
  [Channels.terminalSplit, { sourceId: 's', terminalId: 't' }],
  [Channels.terminalNewWindow, { sourceId: 's', terminalId: 't' }],
  [Channels.terminalHarnessSupport, {}],
  [Channels.terminalHarnessInfo, { terminalId: 't' }],
  [Channels.terminalHarnessResume, { terminalId: 't' }],
  [Channels.terminalWrite, { terminalId: 't', data: 'x' }],
  [Channels.terminalResize, { terminalId: 't', cols: 80, rows: 24 }],
  [Channels.terminalBroadcast, { terminalId: 't', enabled: true }],
  [Channels.terminalBroadcastScope, { terminalId: 't', scope: 'window' }],
  [Channels.terminalScrollback, { terminalId: 't', before: 0, count: 10 }],
  [Channels.terminalClose, { terminalId: 't' }],
  [Channels.terminalList, undefined],
  [Channels.muxTopologyList, {}],
  [Channels.muxTopologySelectWindow, { sessionId: 's', windowId: 'w' }],
  [Channels.muxTopologySelectPane, { sessionId: 's', windowId: 'w', paneId: 'p' }],
  [Channels.muxTopologyZoomPane, { sessionId: 's', windowId: 'w', paneId: 'p' }],
  [Channels.muxTopologyZoomPane, { sessionId: 's', windowId: 'w', paneId: null }],
  [Channels.muxTopologyResizeSplit, { sessionId: 's', windowId: 'w', paneId: 'p', ratio: 0.5 }],
  [Channels.muxTopologyDestroyWindow, { sessionId: 's', windowId: 'w' }],
  // No marker stands in for an address: the retired on-screen form is refused like any request that names nothing.
  [Channels.terminalList, { onScreen: true }],
  [Channels.terminalWrite, { terminalId: 't', data: 'x', onScreen: true }],
  [Channels.muxTopologyList, { onScreen: true }],
];

/** Every channel family `registerIpc` serves (the part of a channel name before its first colon). */
const SERVED_FAMILIES = [
  'agent',
  'app',
  'attention',
  'composer',
  'files',
  'logs',
  'mux-sessions',
  'mux-topology',
  'nav',
  'notes',
  'projects',
  'prompt-history',
  'provider',
  'scopes',
  'settings',
  'setup',
  'terminal',
  'watch',
  'window',
];

beforeEach(() => {
  h.handlers.clear();
  h.sessions.clear();
  h.calls.length = 0;
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  // A live, ACTIVE project: an ambient fallback would reach it.
  h.active = recordingProvider('ACTIVE');
  h.sessions.set('ACTIVE', h.active);
  h.sessions.set('B', recordingProvider('B'));
  registerIpc(() => null, { open: () => undefined, take: () => null });
  h.activeProjectId.mock.calls.length = 0;
});

describe('T20: no call resolves through the ambient active project', () => {
  it.each(UNADDRESSED)('%s with no project, scope or location is refused, and nothing is read', async (channel, req) => {
    await expect(call(channel, req)).rejects.toMatchObject({ kind: 'address-required', channel });
    expect(h.calls).toEqual([]);
    // Main never asked which project is active.
    expect(h.activeProjectId.mock.calls).toHaveLength(0);
  });

  it('every handler that can act through a provider refuses an unaddressed request without touching the active one', async () => {
    // A sweep over every registered channel: whatever a request without an address does (refused, or a call that
    // needs no project at all), it never resolves the active project or calls its provider. Channels that show a
    // native dialog or quit are skipped: they need no project and this suite has no window.
    // Every channel that read which project is active is recorded: only `projects:get-active` may (that read is
    // navigation, not a resolution).
    const skip = new Set<string>([Channels.projectsOpenDialog, Channels.logsReveal, Channels.logsExport, Channels.settingsReveal]);
    const askedActive: string[] = [];
    for (const channel of h.handlers.keys()) {
      if (skip.has(channel) || channel.startsWith('agent:') || channel.startsWith('attention:')) continue;
      const before = h.activeProjectId.mock.calls.length;
      try {
        await Promise.race([call(channel, {}), new Promise((r) => setTimeout(r, 50))]);
      } catch {
        // A refusal is the expected answer; only what it reached matters.
      }
      if (h.activeProjectId.mock.calls.length !== before) askedActive.push(channel);
    }
    expect(h.calls.filter((c) => c.startsWith('ACTIVE:'))).toEqual([]);
    expect(askedActive).toEqual([Channels.projectsGetActive]);
  });

  it('a named project is served by that project, never the active one', async () => {
    await call(Channels.providerReadFile, { path: 'f.ts', projectId: 'B' });
    await call(Channels.terminalList, { projectId: 'B' });
    await call(Channels.muxTopologyList, { projectId: 'B' });
    expect(h.calls).toEqual(['B:readFile', 'B:listTerminals', 'B:listMuxTopology']);
    expect(h.activeProjectId.mock.calls).toHaveLength(0);
  });

  it('serves only the listed channel families: no terminal control surface and no session inventory beside the mux', () => {
    // The shared contract names no terminal control or pane-state channel any more; this also catches one added back.
    const families = [...new Set([...h.handlers.keys()].map((c) => c.slice(0, c.indexOf(':'))))].sort();
    expect(families).toEqual(SERVED_FAMILIES);
    expect(h.handlers.has('terminal:pane-state')).toBe(false);
  });
});
