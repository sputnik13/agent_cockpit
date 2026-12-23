/**
 * Terminal scopes through the real `registerIpc` over a REAL SessionManager of fake providers (step 4, P4.5):
 * - terminal and mux calls addressed by a scope id reach the project's attachment to that host, and their events
 *   carry the scope id (so a home and an attachment with the same terminal key never cross);
 * - every other call (reads, tmux control) refuses a scope id: no non-home attachment ever gets a tmux control session;
 * - an attachment's status goes on `evt:scope-status`, never `evt:status`, and its eviction tears down only its own
 *   terminal subscriptions;
 * - a harness terminal is refused off the home;
 * - `nav:set` answers before the project connects, and under Cockpit mux attaches the hosts of its records;
 * - a project call (`projects:*`) refuses a scope id; removing a project or changing its connection closes its
 *   attachments;
 * - the Settings mux shutdown holds and latches attachments like home sessions;
 * - a listing of an attachment's mux topology records its windows, and a confirmed destroy removes the record.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
  settings: { deterministicSessionNames: false, tmuxPauseMode: false, terminalBackend: 'cockpit-mux' },
  sent: [] as Array<[string, unknown]>,
  /** Resolves the home connect of `slow` (nav:set). */
  release: null as null | (() => void),
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  Notification: { isSupported: () => false },
  ipcMain: {
    handle: (channel: string, fn: (e: unknown, req?: unknown) => Promise<unknown>) => {
      h.handlers.set(channel, fn);
    },
  },
}));
vi.mock('../providers', async () => {
  const { SessionManager } = await vi.importActual<typeof import('../providers/sessionManager')>('../providers/sessionManager');
  const { ProviderRegistry } = await vi.importActual<typeof import('../providers/registry')>('../providers/registry');
  const { FakeProvider } = await vi.importActual<typeof import('@shared/providers/fakeProvider')>('@shared/providers/fakeProvider');
  const registry = new ProviderRegistry();
  for (const kind of ['local', 'remote'] as const) {
    registry.register(kind, ({ projectId }) => {
      const p = new FakeProvider(projectId, kind);
      if (projectId === 'slow' && kind === 'local') {
        const connect = p.connect.bind(p);
        p.connect = () => new Promise<void>((resolve) => (h.release = () => void connect().then(resolve)));
      }
      return p;
    });
  }
  const sessionManager = new SessionManager(registry, {
    loadSpec: (id) => ({ kind: 'local', rootPath: `/repo/${id}` }),
    persistActive: () => undefined,
    scopeSpec: (_p, hostId, directory) =>
      hostId === 'h-other' ? { kind: 'remote', user: 'me', host: 'other', port: 22, remotePath: directory } : null,
  });
  return {
    sessionManager,
    callbackBroker: { onOpen: () => () => undefined },
    localCallbackEnvironment: () => () => undefined,
  };
});
vi.mock('../providers/local/controlManager', () => ({ createLocalControlManager: () => ({}) }));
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

import { sessionManager } from '../providers';
import type { FakeProvider } from '@shared/providers/fakeProvider';
import type { MuxTopologySnapshot } from '../providers/types';
import { registerIpc } from './index';

const call = (channel: string, req?: unknown): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return Promise.resolve().then(() => handler({}, req));
};

const recorder = {
  listed: vi.fn(),
  closed: vi.fn(),
  created: vi.fn(),
  records: vi.fn((): Array<{ hostId: string; directory: string; closedAt: string | null }> => []),
};
const SCOPE = 'p\0h-other';

const sentOn = (channel: string) => h.sent.filter(([c]) => c === channel).map(([, payload]) => payload);

beforeEach(async () => {
  await sessionManager.closeAll();
  h.sent.length = 0;
  vi.clearAllMocks();
});

registerIpc(
  () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (c: string, p: unknown) => h.sent.push([c, p]) } }) as never,
  { close: () => undefined } as never,
  undefined,
  null,
  recorder as never,
);

describe('terminal scopes through the IPC (P4.5)', () => {
  it('a terminal addressed by a scope id runs on the attachment, and its data carries the scope id', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    const home = sessionManager.get('p') as FakeProvider;
    const other = sessionManager.get(SCOPE) as FakeProvider;
    const homeOpen = vi.spyOn(home, 'openTerminal');
    await call(Channels.terminalOpen, { projectId: SCOPE, opts: { key: 't1', cols: 80, rows: 24, cwd: '/work/p/sub' } });
    await call(Channels.terminalOpen, { projectId: 'p', opts: { key: 't1', cols: 80, rows: 24 } });
    expect(homeOpen).toHaveBeenCalledTimes(1);
    expect(recorder.created).toHaveBeenCalledWith(SCOPE, 't1', '/work/p/sub');
    await call(Channels.terminalWrite, { projectId: SCOPE, terminalId: 't1', data: 'on other' });
    await call(Channels.terminalWrite, { projectId: 'p', terminalId: 't1', data: 'at home' });
    const data = sentOn(Channels.evtTerminalData) as Array<{ projectId: string; data: string }>;
    expect(data.map((d) => [d.projectId, d.data])).toEqual([
      [SCOPE, 'on other'],
      ['p', 'at home'],
    ]);
    expect(other.projectId).toBe('p'); // the provider is the project's own, on that host
  });

  it('every non-terminal call refuses a scope id: no tmux control session and no read off the home', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    h.settings.terminalBackend = 'control-mode'; // the backend under which a control session could exist at all
    try {
      await expect(call(Channels.tmuxControlOpen, { projectId: SCOPE })).rejects.toThrow(/not a project/);
      await expect(call(Channels.tmuxControlCommand, { projectId: SCOPE, args: 'list-windows' })).rejects.toThrow(/not a project/);
      await expect(call(Channels.tmuxControlCapturePane, { projectId: SCOPE, paneId: '%1' })).rejects.toThrow(/not a project/);
    } finally {
      h.settings.terminalBackend = 'cockpit-mux';
    }
  });

  it('a harness terminal is refused off the home before anything spawns', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    const other = sessionManager.get(SCOPE) as FakeProvider;
    const open = vi.spyOn(other, 'openTerminal');
    await expect(
      call(Channels.terminalOpen, { projectId: SCOPE, opts: { key: 'h1', cols: 80, rows: 24, harness: { harness: 'claude', cwd: '/w' } } }),
    ).rejects.toThrow(/agent-other-host/);
    await expect(call(Channels.terminalHarnessResume, { projectId: SCOPE, terminalId: 'h1' })).rejects.toThrow(/agent-other-host/);
    const newWindow = vi.spyOn(other, 'newMuxWindow');
    await expect(
      call(Channels.terminalNewWindow, { projectId: SCOPE, sourceId: 't0', terminalId: 'h2', harness: { harness: 'claude', cwd: '/w' } }),
    ).rejects.toThrow(/agent-other-host/);
    expect(open).not.toHaveBeenCalled();
    expect(newWindow).not.toHaveBeenCalled();
  });

  it('an attachment\'s status goes on evt:scope-status only, and its eviction leaves the home\'s terminals live', async () => {
    await sessionManager.activate('p');
    h.sent.length = 0;
    await sessionManager.attach('p', 'h-other', '/work/p');
    await call(Channels.terminalOpen, { projectId: SCOPE, opts: { key: 't1', cols: 80, rows: 24 } });
    await call(Channels.terminalOpen, { projectId: 'p', opts: { key: 't1', cols: 80, rows: 24 } });
    expect(sentOn(Channels.evtStatus)).toEqual([]);
    expect(sentOn(Channels.evtScopeStatus)).toContainEqual(
      expect.objectContaining({ scopeId: SCOPE, projectId: 'p', hostId: 'h-other', status: expect.objectContaining({ state: 'connected' }) }),
    );
    await expect(call(Channels.scopesStatuses)).resolves.toEqual({
      scopes: [expect.objectContaining({ scopeId: SCOPE, hostId: 'h-other' })],
    });
    const home = sessionManager.get('p') as FakeProvider;
    await sessionManager.close(SCOPE);
    h.sent.length = 0;
    await home.writeTerminal('t1', 'still here');
    expect((sentOn(Channels.evtTerminalData) as Array<{ projectId: string }>).map((d) => d.projectId)).toEqual(['p']);
    expect(sentOn(Channels.evtStatus)).toEqual([]);
  });

  it('nav:set answers before the project connects and makes it active at once', async () => {
    let settled = false;
    const answer = call(Channels.navSet, { projectId: 'slow' }).then((r) => {
      settled = true;
      return r;
    });
    await expect(answer).resolves.toEqual({ ok: true });
    expect(settled).toBe(true);
    expect(sessionManager.activeProjectId()).toBe('slow');
    expect(sessionManager.get('slow')?.status().state).not.toBe('connected');
    h.release?.();
    await vi.waitFor(() => expect(sessionManager.get('slow')?.status().state).toBe('connected'));
    await expect(call(Channels.navSet, { projectId: 'p\0h-other' })).rejects.toThrow(/not a project session: p on host h-other/);
  });

  it('nav:set attaches each host its terminal records are on, under Cockpit mux only, never the home host', async () => {
    const attach = vi.spyOn(sessionManager, 'attach');
    recorder.records.mockReturnValue([
      { hostId: 'h-other', directory: '/work/a', closedAt: null },
      { hostId: 'h-other', directory: '/work/b', closedAt: null },
      { hostId: 'local', directory: '/repo/q', closedAt: null }, // the home host of q (a local project)
    ]);
    try {
      await call(Channels.navSet, { projectId: 'q' });
      expect(attach.mock.calls).toEqual([['q', 'h-other', '/work/a']]);
      await vi.waitFor(() => expect(sessionManager.get('q\0h-other')?.status().state).toBe('connected'));
      attach.mockClear();
      h.settings.terminalBackend = 'control-mode';
      await call(Channels.navSet, { projectId: 'q' });
      expect(attach).not.toHaveBeenCalled();
    } finally {
      h.settings.terminalBackend = 'cockpit-mux';
      recorder.records.mockReturnValue([]);
      attach.mockRestore();
    }
  });

  it('nav:set never attaches a host whose only records the user closed', async () => {
    const attach = vi.spyOn(sessionManager, 'attach');
    recorder.records.mockReturnValue([
      { hostId: 'h-other', directory: '/work/a', closedAt: '2026-12-22T10:00:00Z' },
      { hostId: 'h-third', directory: '/work/c', closedAt: '2026-12-22T10:00:00Z' },
      { hostId: 'h-third', directory: '/work/d', closedAt: null },
    ]);
    try {
      await call(Channels.navSet, { projectId: 'q' });
      expect(attach.mock.calls).toEqual([['q', 'h-third', '/work/d']]);
    } finally {
      recorder.records.mockReturnValue([]);
      attach.mockRestore();
    }
  });

  it('a project call given a scope id refuses it and touches nothing', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    for (const channel of [
      Channels.projectsDisconnect,
      Channels.projectsReconnect,
      Channels.projectsRemove,
      Channels.projectsUpdate,
      Channels.projectsActivate,
      Channels.projectsConnect,
    ]) {
      await expect(call(channel, { id: SCOPE, patch: {} }), channel).rejects.toThrow(/not a project session: p on host h-other/);
    }
    expect(sessionManager.get(SCOPE)?.status().state).toBe('connected');
    expect(sessionManager.listScopes()).toEqual(['p', SCOPE]);
  });

  it('removing a project, or changing its connection, closes its attachments; a label edit does not', async () => {
    await sessionManager.attach('p', 'h-other', '/work/p');
    await call(Channels.projectsUpdate, { id: 'p', patch: { label: 'renamed' } });
    expect(sessionManager.get(SCOPE)).toBeDefined();
    await call(Channels.projectsUpdate, { id: 'p', patch: { connection: { kind: 'local', rootPath: '/elsewhere' } } });
    expect(sessionManager.get(SCOPE)).toBeUndefined();
    await sessionManager.attach('p', 'h-other', '/work/p');
    await call(Channels.projectsRemove, { id: 'p' });
    expect(sessionManager.get(SCOPE)).toBeUndefined();
  });

  it('the Settings mux shutdown holds and latches an attachment like a home session', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    const home = sessionManager.get('p') as FakeProvider;
    const other = sessionManager.get(SCOPE) as FakeProvider;
    vi.spyOn(home, 'shutdownMux').mockResolvedValue('stopped');
    const otherStop = vi.spyOn(other, 'shutdownMux').mockResolvedValue('failed');
    const otherLatch = vi.spyOn(other, 'latchMuxShutdown');
    await expect(call(Channels.muxSessionsShutdown)).resolves.toEqual({
      failedProjectIds: ['p'],
      stopped: true,
      unreached: false,
    });
    expect(otherStop).toHaveBeenCalledTimes(1);
    // Same daemon (one key) and the home stopped it: the attachment is latched, so its bridge starts nothing.
    expect(otherLatch).toHaveBeenCalledTimes(1);
     // Both of a project's sessions failing name the project once.
    vi.spyOn(home, 'shutdownMux').mockResolvedValue('failed');
    await expect(call(Channels.muxSessionsShutdown)).resolves.toMatchObject({ failedProjectIds: ['p'], stopped: false });
  });

  it('terminal subscriptions are keyed by scope: re-opening or closing a scope\'s terminal leaves the home\'s live', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    const home = sessionManager.get('p') as FakeProvider;
    await call(Channels.terminalOpen, { projectId: 'p', opts: { key: 't1', cols: 80, rows: 24 } });
    await call(Channels.terminalOpen, { projectId: SCOPE, opts: { key: 't1', cols: 80, rows: 24 } });
    await call(Channels.terminalOpen, { projectId: SCOPE, opts: { key: 't1', cols: 80, rows: 24 } }); // a reload
    h.sent.length = 0;
    await home.writeTerminal('t1', 'after reopen');
    await call(Channels.terminalClose, { projectId: SCOPE, terminalId: 't1' });
    await home.writeTerminal('t1', 'after close');
    expect((sentOn(Channels.evtTerminalData) as Array<{ projectId: string; data: string }>).map((d) => [d.projectId, d.data])).toEqual([
      ['p', 'after reopen'],
      ['p', 'after close'],
    ]);
  });

  it('a listing of an attachment\'s topology is recorded, and a confirmed destroy removes the record', async () => {
    await sessionManager.attach('p', 'h-other', '/work/p');
    const other = sessionManager.get(SCOPE) as FakeProvider;
    const snap: MuxTopologySnapshot = {
      epoch: 'e',
      revision: 1,
      sessions: [
        {
          sessionId: 's',
          windowOrder: ['w'],
          activeWindowId: 'w',
          windows: [
            {
              windowId: 'w',
              panes: [{ sessionId: 's', paneId: 'x', key: 'k1', exited: false, cols: 1, rows: 1, actualCols: 1, actualRows: 1, kind: 'terminal', hostRef: null }],
              activePaneId: null,
              zoomedPaneId: null,
              layout: null,
            },
          ],
        },
      ],
    };
    vi.spyOn(other, 'listMuxTopology').mockResolvedValue(snap);
    const destroy = vi.spyOn(other, 'destroyMuxWindow').mockResolvedValue({ ...snap, sessions: [] });
    await call(Channels.muxTopologyList, { projectId: SCOPE });
    expect(recorder.listed).toHaveBeenCalledWith(SCOPE, snap);
    destroy.mockRejectedValueOnce(new Error('daemon gone'));
    await expect(call(Channels.muxTopologyDestroyWindow, { projectId: SCOPE, sessionId: 's', windowId: 'w' })).rejects.toThrow();
    expect(recorder.closed).not.toHaveBeenCalled();
    await call(Channels.muxTopologyDestroyWindow, { projectId: SCOPE, sessionId: 's', windowId: 'w' });
    expect(recorder.closed).toHaveBeenCalledWith(SCOPE, ['k1']);
  });
});
