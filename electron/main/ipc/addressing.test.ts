/**
 * T20 (main half): no read resolves through the ambient active project. Through the real `registerIpc`, with a live
 * ACTIVE project whose provider records every call, each provider read, beads write, Download, terminal, mux
 * topology and tmux control call that names no project, scope or location is refused (`address-required`) before
 * anything resolves: main never even asks which project is active, and the active provider is never called. The
 * one ambient form, a tmux command sent `onScreen: true`, runs against the active project; a named project wins
 * over it. The static half is `addressing.static.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => {
  const state = {
    handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
    settings: { deterministicSessionNames: false, tmuxPauseMode: false, terminalBackend: 'control-mode' },
    sessions: new Map<string, unknown>(),
    /** Every call any provider or control manager received, as `tag:method`. */
    calls: [] as string[],
    active: null as unknown,
    getActive: null as unknown as { (): unknown; mock: { calls: unknown[][] } },
  };
  class RemoteProvider {}
  return { ...state, RemoteProvider };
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
  h.getActive = v.fn(() => h.active) as never;
  return {
    sessionManager: {
      setStatusListener: () => undefined,
      setWatchListener: () => undefined,
      locationManager: () => ({ isLive: () => false, setActiveWorktree: () => Promise.resolve() }),
      setActiveWorktree: () => Promise.resolve(),
      holdPanelLocation: () => Promise.resolve(),
      onEviction: () => () => undefined,
      get: (id: string) => h.sessions.get(id),
      getActive: h.getActive,
      callbackReady: () => Promise.resolve(),
      statusOf: () => ({ state: 'connected' }),
      touch: () => undefined,
    },
    callbackBroker: { onOpen: () => () => undefined },
    localCallbackEnvironment: () => () => undefined,
  };
});
vi.mock('../providers/local/controlManager', () => ({
  createLocalControlManager: (input: { projectId: string }) => ({
    sessionName: () => `agent-cockpit-${input.projectId}`,
    onNotification: () => () => undefined,
    open: () => {
      h.calls.push(`${input.projectId}:control.open`);
    },
    close: () => {
      h.calls.push(`${input.projectId}:control.close`);
    },
    command: async (args: string) => {
      h.calls.push(`${input.projectId}:control.command:${args}`);
      return { num: 1, error: false, lines: [] };
    },
    input: async () => {
      h.calls.push(`${input.projectId}:control.input`);
    },
    resizeClient: async () => {
      h.calls.push(`${input.projectId}:control.resize`);
    },
    capturePane: async () => {
      h.calls.push(`${input.projectId}:control.capture`);
      return [];
    },
  }),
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
vi.mock('../config', () => ({
  onSettingsSaved: () => () => undefined,
  loadSettings: () => h.settings,
  saveSettings: () => h.settings,
}));
vi.mock('../fonts', () => ({ listSystemFonts: async () => [] }));
vi.mock('../sessions', () => ({
  killCockpitSession: () => undefined,
  killDetachedCockpitSessions: () => undefined,
  listCockpitSessions: () => [],
}));

import { registerIpc } from './index';

const call = (channel: string, req?: unknown): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return handler({}, req);
};

/**
 * Every channel that reads, writes or acts through a provider, with the rest of a valid request and NO address.
 * Each must be refused `address-required`. (`watch:set-active-worktree` and the mux topology verbs other than the
 * listing already required a project before this package; they are covered by the "no ambient fallback" sweep.)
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
  [Channels.terminalPaneState, { terminalId: 't' }],
  [Channels.terminalBroadcast, { terminalId: 't', enabled: true }],
  [Channels.terminalBroadcastScope, { terminalId: 't', scope: 'window' }],
  [Channels.terminalScrollback, { terminalId: 't', before: 0, count: 10 }],
  [Channels.terminalClose, { terminalId: 't' }],
  [Channels.terminalList, undefined],
  [Channels.muxTopologyList, {}],
  [Channels.tmuxControlOpen, { cols: 80, rows: 24 }],
  [Channels.tmuxControlClose, { kill: false }],
  [Channels.tmuxControlCommand, { args: 'list-windows' }],
  [Channels.tmuxControlCommand, { args: 'list-windows', onScreen: false }],
  [Channels.tmuxControlInput, { paneId: '%0', hex: '61' }],
  [Channels.tmuxControlResize, { cols: 80, rows: 24 }],
  [Channels.tmuxControlCapturePane, { paneId: '%0' }],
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
  h.getActive.mock.calls.length = 0;
});

describe('T20: no call resolves through the ambient active project', () => {
  it.each(UNADDRESSED)('%s with no project, scope or location is refused, and nothing is read', async (channel, req) => {
    await expect(call(channel, req)).rejects.toMatchObject({ kind: 'address-required', channel });
    expect(h.calls).toEqual([]);
    // Main never asked which project is active.
    expect(h.getActive.mock.calls).toHaveLength(0);
  });

  it('every handler that can act through a provider refuses an unaddressed request without touching the active one', async () => {
    // A sweep over every registered channel: whatever a request without an address does (refused, or a call that
    // needs no project at all), it never resolves the active project or calls its provider. Channels that show a
    // native dialog or quit are skipped: they need no project and this suite has no window.
    const skip = new Set<string>([Channels.projectsOpenDialog, Channels.logsReveal, Channels.logsExport, Channels.settingsReveal]);
    for (const channel of h.handlers.keys()) {
      if (skip.has(channel) || channel.startsWith('agent:') || channel.startsWith('attention:')) continue;
      try {
        await Promise.race([call(channel, {}), new Promise((r) => setTimeout(r, 50))]);
      } catch {
        // A refusal is the expected answer; only what it reached matters.
      }
    }
    expect(h.calls.filter((c) => c.startsWith('ACTIVE:'))).toEqual([]);
    expect(h.getActive.mock.calls).toHaveLength(0);
  });

  it('a named project is served by that project, never the active one', async () => {
    await call(Channels.providerReadFile, { path: 'f.ts', projectId: 'B' });
    await call(Channels.terminalList, { projectId: 'B' });
    await call(Channels.tmuxControlCommand, { args: 'list-windows', projectId: 'B' });
    expect(h.calls).toEqual(['B:readFile', 'B:listTerminals', 'B:control.command:list-windows']);
    expect(h.getActive.mock.calls).toHaveLength(0);
  });

  it('the one ambient form: a tmux command marked onScreen runs against the active project', async () => {
    const res = (await call(Channels.tmuxControlCommand, { args: 'select-pane -L', onScreen: true })) as {
      reply: { projectId: string };
    };
    expect(h.calls).toEqual(['ACTIVE:control.command:select-pane -L']);
    expect(res.reply.projectId).toBe('ACTIVE');
    expect(h.getActive.mock.calls).toHaveLength(1);
  });

  it('a named project wins over onScreen (the marker never redirects an addressed command)', async () => {
    await call(Channels.tmuxControlCommand, { args: 'kill-window -t @3', projectId: 'B', onScreen: true });
    expect(h.calls).toEqual(['B:control.command:kill-window -t @3']);
    expect(h.getActive.mock.calls).toHaveLength(0);
  });

  it('onScreen with no active project fails, and runs nothing', async () => {
    h.active = null;
    await expect(call(Channels.tmuxControlCommand, { args: 'select-pane -L', onScreen: true })).rejects.toThrow(
      'no active project',
    );
    expect(h.calls).toEqual([]);
  });
});
