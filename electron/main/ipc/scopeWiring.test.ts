/**
 * Terminal scopes through the real `registerIpc` over a REAL SessionManager of fake providers:
 * - terminal and mux calls addressed by a scope id reach the project's attachment to that host, and their events
 *   carry the scope id (so a home and an attachment with the same terminal key never cross);
 * - every other call (reads, project actions) refuses a scope id: an attachment serves terminals only;
 * - an attachment's status goes on `evt:scope-status`, never `evt:status`, and its eviction tears down only its own
 *   terminal subscriptions;
 * - a harness terminal off the home answers to the same gate as at home; a presence's status edge ends only the
 *   agents on its host;
 * - `nav:set` answers before the project connects, and attaches the hosts of its records;
 * - a project call (`projects:*`) refuses a scope id; removing a project or changing its connection closes its
 *   attachments;
 * - the Settings mux shutdown holds and latches attachments like home sessions;
 * - a listing of an attachment's mux topology records its windows, and a confirmed destroy removes the record;
 * - a terminal that exits on its own on an attachment removes its window's record once a fresh listing proves the
 *   window gone, and only then (never on a daemon crash, a home scope, a failed listing or a lost connection);
 * - the mux session inventory names a project whose listing failed (`unreadProjectIds`) instead of passing its
 *   absence off as an empty, readable inventory.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
  settings: {},
  sent: [] as Array<[string, unknown]>,
  /** Resolves the home connect of `slow` (nav:set). */
  release: null as null | (() => void),
  /** Each Pi tool level asked for a terminal: `[projectId, the presence's host (undefined: the project folder's), sessionId]`. */
  piAsked: [] as Array<[string, string | undefined, string | undefined]>,
  /** Each time the OS-notification owner was told to close a project's notifications: `[projectId, which agents]`. */
  notifierForgot: [] as Array<[string, ((agentId: string) => boolean) | undefined]>,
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
// The agent wiring is the real one but for the Pi tool level of a terminal view, whose own rule (the record of the
// tab that runs the session on THAT host) is held over the real store in agent/presenceWiring.test.ts. Here: a Pi
// session that is read-only on `h-other` and has no tab on the project folder's host (so full tools there).
// The real notification owner, with its `forgetProject` recorded (an eviction is the one teardown that calls it).
vi.mock('../agent/notify', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agent/notify')>();
  return {
    ...actual,
    createNeedNotifier: (deps: Parameters<typeof actual.createNeedNotifier>[0]) => {
      const notifier = actual.createNeedNotifier(deps);
      return {
        ...notifier,
        forgetProject: (projectId: string, only?: (agentId: string) => boolean) => {
          h.notifierForgot.push([projectId, only]);
          notifier.forgetProject(projectId, only);
        },
      };
    },
  };
});
vi.mock('../agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agent')>();
  return {
    ...actual,
    // The presence on the other host is a stand-in provider, so its host checks are too (the real ones read its helper;
    // electron/main/agent/presenceWiring.test.ts).
    harnessHostFor: (_projectId: string, hostId: string | undefined) =>
      hostId === 'h-other'
        ? {
            scope: { prefix: 'remote:me@other:22:', resolve: async (dir: string) => dir },
            findExe: async (harness: string) => ({ exe: `/opt/other/${harness}` }),
          }
        : undefined,
    piLevelFor: (projectId: string, hostId?: string) => (sessionId: string | undefined) => {
      h.piAsked.push([projectId, hostId, sessionId]);
      return hostId === 'h-other' ? 'tools-read-only' : 'tools-configured';
    },
  };
});
vi.mock('../store/sqlite', async (importOriginal) => {
  const sqlite = await importOriginal<typeof import('../store/sqlite')>();
  const { default: Database } = await import('better-sqlite3');
  const db = new Database(':memory:');
  sqlite.runMigrations(db);
  return { ...sqlite, getDb: () => db };
});
import { sessionManager } from '../providers';
import type { FakeProvider } from '@shared/providers/fakeProvider';
import type { MuxTopologySnapshot } from '../providers/types';
import { registerIpc } from './index';
import { agentManager, agentRestorer, agentWindows } from '../agent';
import Database from 'better-sqlite3';
import { runMigrations } from '../store/sqlite';
import { TerminalRecorder } from '../windows/terminalRecords';

const call = (channel: string, req?: unknown): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return Promise.resolve().then(() => handler({}, req));
};

const recorder = {
  listed: vi.fn(),
  closed: vi.fn(),
  exited: vi.fn(),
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

describe('terminal scopes through the IPC', () => {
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

  it('every non-terminal call refuses a scope id: no read off the home', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    const other = sessionManager.get(SCOPE) as FakeProvider;
    const reads = [vi.spyOn(other, 'readFile'), vi.spyOn(other, 'listDir'), vi.spyOn(other, 'getChangeset')];
    await expect(call(Channels.providerReadFile, { projectId: SCOPE, path: 'a.txt' })).rejects.toThrow(/not a project/);
    await expect(call(Channels.providerListDir, { projectId: SCOPE, dirPath: '' })).rejects.toThrow(/not a project/);
    await expect(call(Channels.providerGetChangeset, { projectId: SCOPE })).rejects.toThrow(/not a project/);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });

  it('a harness terminal off the home answers to the same gate as at home: a backend that can run one and an approved directory, before anything spawns', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    const other = sessionManager.get(SCOPE) as FakeProvider;
    const open = vi.spyOn(other, 'openTerminal');
    const newWindow = vi.spyOn(other, 'newMuxWindow');
    const harness = { harness: 'claude', cwd: '/nonexistent-dir-for-this-test/w' };
    // A backend that cannot run a harness window refuses (never a refusal by host alone).
    const support = vi.spyOn(other, 'harnessTerminalSupport').mockResolvedValue({ open: false } as never);
    await expect(
      call(Channels.terminalOpen, { projectId: SCOPE, opts: { key: 'h1', cols: 80, rows: 24, harness } }),
    ).rejects.toThrow(/cannot run a harness/);
    // One that can still needs the directory approved for that harness ON THAT HOST: nothing spawns without it, and
    // this computer's approval of the same path does not count.
    support.mockResolvedValue({ open: true } as never);
    const settingsBefore = h.settings;
    h.settings = { agentConsent: { claude: ['/work/p'], codex: [], pi: [], agy: [] } };
    try {
      const there = { harness: 'claude', cwd: '/work/p' };
      await expect(
        call(Channels.terminalOpen, { projectId: SCOPE, opts: { key: 'h1', cols: 80, rows: 24, harness: there } }),
      ).rejects.toThrow(/agent-consent-required/);
      await expect(
        call(Channels.terminalNewWindow, { projectId: SCOPE, sourceId: 't0', terminalId: 'h2', harness: there }),
      ).rejects.toThrow(/agent-consent-required/);
      expect(open).not.toHaveBeenCalled();
      expect(newWindow).not.toHaveBeenCalled();
      // Approved for that host, it starts with the executable found there.
      h.settings = { agentConsent: { claude: ['remote:me@other:22:/work/p'], codex: [], pi: [], agy: [] } };
      await call(Channels.terminalOpen, { projectId: SCOPE, opts: { key: 'h1', cols: 80, rows: 24, harness: there } });
      expect(open.mock.calls[0]![0]).toMatchObject({ harness: { harness: 'claude', cwd: '/work/p', exe: '/opt/other/claude' } });
    } finally {
      h.settings = settingsBefore;
    }
  });

  it('a Pi terminal on a presence starts with the tool level of THAT host’s tabs: a session read-only there never gets full tools', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'scope-pi-')));
    const session = '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b';
    const settingsBefore = h.settings;
    h.settings = { agentConsent: { claude: [], codex: [], pi: [dir, `remote:me@other:22:${dir}`], agy: [] } };
    h.piAsked.length = 0;
    try {
      const other = sessionManager.get(SCOPE) as FakeProvider;
      const home = sessionManager.get('p') as FakeProvider;
      for (const provider of [other, home]) vi.spyOn(provider, 'harnessTerminalSupport').mockResolvedValue({ open: true, resume: true });
      const openOther = vi.spyOn(other, 'openTerminal');
      const newWindowOther = vi.spyOn(other, 'newMuxWindow');
      const openHome = vi.spyOn(home, 'openTerminal');
      const harness = { harness: 'pi', cwd: dir, resume: session };
      await call(Channels.terminalOpen, { projectId: SCOPE, opts: { key: 'pi1', cols: 80, rows: 24, harness } });
      await call(Channels.terminalNewWindow, { projectId: SCOPE, sourceId: 'pi1', terminalId: 'pi2', harness });
      await call(Channels.terminalOpen, { projectId: 'p', opts: { key: 'pi1', cols: 80, rows: 24, harness } });
      // The level was asked of the host each terminal runs on, and is the one that reaches the terminal.
      expect(h.piAsked).toEqual([
        ['p', 'h-other', session],
        ['p', 'h-other', session],
        ['p', undefined, session],
      ]);
      expect(openOther.mock.calls[0]![0]).toMatchObject({ harness: { harness: 'pi', resume: session, toolAccess: 'tools-read-only' } });
      expect(JSON.stringify(newWindowOther.mock.calls[0])).toContain('"toolAccess":"tools-read-only"');
      expect(openHome.mock.calls[0]![0]).toMatchObject({ harness: { harness: 'pi', toolAccess: 'tools-configured' } });
      // Resume of a recovered Pi window there: the same host's level, again.
      vi.spyOn(other, 'harnessTerminalInfo').mockResolvedValue({ harness: 'pi', sessionId: session, cwd: dir } as never);
      const resume = vi.spyOn(other, 'resumeHarnessTerminal').mockResolvedValue(undefined);
      h.piAsked.length = 0;
      await call(Channels.terminalHarnessResume, { projectId: SCOPE, terminalId: 'pi1' });
      expect(h.piAsked).toEqual([['p', 'h-other', session]]);
      expect(resume.mock.calls[0]![1]).toMatchObject({ harness: 'pi', sessionId: session, toolAccess: 'tools-read-only' });
    } finally {
      h.settings = settingsBefore;
      rmSync(dir, { recursive: true, force: true });
    }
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

  it('nav:set attaches each host its terminal records are on, never the home host', async () => {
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
    } finally {
      recorder.records.mockReturnValue([]);
      attach.mockRestore();
    }
  });

  it('nav:set attaches the hosts its agent windows are recorded on too (their sessions are restored on that host’s connect), never the home host', async () => {
    const attach = vi.spyOn(sessionManager, 'attach');
    const agents = vi.spyOn(agentWindows, 'list').mockReturnValue([
      { hostId: 'h-agents', directory: '/srv/agent' },
      { hostId: 'local', directory: '/repo/q' }, // on the home host of q: no other host to attach
      { hostId: 'h-other', directory: '/srv/second' }, // a host a terminal record already asked for
    ] as never);
    recorder.records.mockReturnValue([{ hostId: 'h-other', directory: '/work/a', closedAt: null }]);
    try {
      await call(Channels.navSet, { projectId: 'q' });
      expect(agents).toHaveBeenCalledWith('q');
      expect(attach.mock.calls).toEqual([
        ['q', 'h-other', '/work/a'],
        ['q', 'h-agents', '/srv/agent'],
      ]);
    } finally {
      recorder.records.mockReturnValue([]);
      agents.mockRestore();
      attach.mockRestore();
    }
  });

  it('a presence going down tears down only ITS agents: the attachment’s edge names its host, the home’s edge leaves the attachment’s agents', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    const detach = vi.spyOn(agentManager, 'detachProject').mockImplementation(() => undefined);
    const forget = vi.spyOn(agentRestorer, 'forgetProject').mockImplementation(() => undefined);
    const HOSTS = ['local', 'h-other'];
    const detachedHosts = (): string[][] => detach.mock.calls.map(([, accepts]) => HOSTS.filter((host) => accepts!(host)));
    try {
      // The presence on the other host goes: only the sessions on that host are detached and forgotten.
      await sessionManager.disconnect(SCOPE);
      expect(detach.mock.calls.map(([projectId]) => projectId)).toEqual(['p']);
      expect(detachedHosts()).toEqual([['h-other']]);
      expect(forget.mock.calls).toEqual([['p', 'h-other']]);
      // It comes back (its old session is replaced), and now the project folder's host goes: the sessions on the
      // other host stay attached.
      await sessionManager.attach('p', 'h-other', '/work/p');
      expect(sessionManager.statusOf(SCOPE)?.state).toBe('connected');
      detach.mockClear();
      forget.mockClear();
      await sessionManager.disconnect('p');
      expect(sessionManager.statusOf(SCOPE)?.state).toBe('connected');
      expect(detachedHosts()).toEqual([['local']]);
      expect(forget.mock.calls).toEqual([['p', undefined]]);
    } finally {
      detach.mockRestore();
      forget.mockRestore();
    }
  });

  it('an evicted attachment ends the agents on ITS host as its status edge does, and closes the OS notifications of exactly those agents', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    const detach = vi.spyOn(agentManager, 'detachProject').mockImplementation(() => undefined);
    const forget = vi.spyOn(agentRestorer, 'forgetProject').mockImplementation(() => undefined);
    // Main's records: one agent of the project on the other host, one on the project folder's.
    const records = vi
      .spyOn(agentWindows, 'get')
      .mockImplementation((agentId) => (agentId === 'agent-there' ? ({ id: agentId, kind: 'agent', projectId: 'p', hostId: 'h-other' } as never) : null));
    const HOSTS = ['local', 'h-other'];
    try {
      await sessionManager.disconnect(SCOPE);
      detach.mockClear();
      forget.mockClear();
      h.notifierForgot.length = 0;
      // The disconnected session is still held; the next attach replaces it, which evicts it.
      await sessionManager.attach('p', 'h-other', '/work/p');
      expect(detach.mock.calls.length).toBeGreaterThan(0);
      for (const [projectId, accepts] of detach.mock.calls) expect([projectId, HOSTS.filter((host) => accepts!(host))]).toEqual(['p', ['h-other']]);
      for (const c of forget.mock.calls) expect(c).toEqual(['p', 'h-other']);
      // The eviction, and only it, closes notifications: those of the agents on that host, never the others'.
      expect(h.notifierForgot.map(([projectId]) => projectId)).toEqual(['p']);
      const only = h.notifierForgot[0]![1]!;
      expect(only('agent-there')).toBe(true);
      expect(only('agent-here')).toBe(false);
    } finally {
      detach.mockRestore();
      forget.mockRestore();
      records.mockRestore();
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
      refusedProjectIds: [],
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

describe('a terminal that exits', () => {
  const oneWindow: MuxTopologySnapshot = {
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
            panes: [{ sessionId: 's', paneId: 'x', key: 't1', exited: false, cols: 1, rows: 1, actualCols: 1, actualRows: 1, kind: 'terminal', hostRef: null }],
            activePaneId: null,
            zoomedPaneId: null,
            layout: null,
          },
        ],
      },
    ],
  };
  const empty: MuxTopologySnapshot = { epoch: 'e', revision: 2, sessions: [] };

  async function open(scope: string): Promise<FakeProvider> {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    const provider = sessionManager.get(scope) as FakeProvider;
    await call(Channels.terminalOpen, { projectId: scope, opts: { key: 't1', cols: 80, rows: 24 } });
    return provider;
  }
  const exit = (provider: FakeProvider, signal: string | null): void => {
    const handlers = (provider as unknown as { terminalExit: Map<string, Set<(i: unknown) => void>> }).terminalExit.get('t1')!;
    for (const handler of [...handlers]) handler({ code: null, signal });
  };
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

  it('on an attachment removes the window record and tells the project, once the listing shows the window gone', async () => {
    const db = new Database(':memory:');
    runMigrations(db);
    const real = new TerminalRecorder({
      db: () => db,
      specOf: (id) => sessionManager.attachmentSpec(id),
      scopeConnected: () => true,
      changed: (projectId) => h.sent.push([Channels.evtWindowsChanged, { projectId }]),
    });
    const other = await open(SCOPE);
    real.listed(SCOPE, oneWindow);
    expect(real.records('p')).toHaveLength(1);
    h.sent.length = 0;
    vi.spyOn(other, 'listMuxTopology').mockResolvedValue(empty);
    recorder.exited.mockImplementationOnce((...args: Parameters<TerminalRecorder['exited']>) => real.exited(...args));
    exit(other, null);
    await vi.waitFor(() => expect(real.records('p')).toEqual([]));
    expect(sentOn(Channels.evtWindowsChanged)).toEqual([{ projectId: 'p' }]);
    expect(sentOn(Channels.evtTerminalExit)).toEqual([{ projectId: SCOPE, terminalId: 't1', info: { code: null, signal: null } }]);
    db.close();
  });

  it('by a daemon crash is not taken as gone', async () => {
    const other = await open(SCOPE);
    const list = vi.spyOn(other, 'listMuxTopology').mockResolvedValue(empty);
    exit(other, 'daemon-crash');
    await settle();
    expect(list).not.toHaveBeenCalled();
    expect(recorder.exited).not.toHaveBeenCalled();
  });

  it('on the project folder\'s host reads nothing', async () => {
    const home = await open('p');
    const list = vi.spyOn(home, 'listMuxTopology').mockResolvedValue(empty);
    exit(home, null);
    await settle();
    expect(list).not.toHaveBeenCalled();
    expect(recorder.exited).not.toHaveBeenCalled();
  });

  it('whose listing fails removes nothing', async () => {
    const other = await open(SCOPE);
    const list = vi.spyOn(other, 'listMuxTopology').mockRejectedValue(new Error('daemon down'));
    exit(other, null);
    await settle();
    expect(list).toHaveBeenCalled();
    expect(recorder.exited).not.toHaveBeenCalled();
  });

  it('on an attachment that is not connected is not even listed', async () => {
    const other = await open(SCOPE);
    const list = vi.spyOn(other, 'listMuxTopology').mockResolvedValue(empty);
    const status = vi.spyOn(sessionManager, 'statusOf').mockReturnValue({ state: 'reconnecting', since: '' });
    try {
      exit(other, null);
      await settle();
      expect(list).not.toHaveBeenCalled();
    } finally {
      status.mockRestore();
    }
  });

  it('whose attachment drops while it is being listed removes nothing', async () => {
    const other = await open(SCOPE);
    let answer: (s: MuxTopologySnapshot) => void = () => undefined;
    vi.spyOn(other, 'listMuxTopology').mockReturnValue(new Promise((resolve) => (answer = resolve)));
    exit(other, null);
    const status = vi.spyOn(sessionManager, 'statusOf').mockReturnValue({ state: 'disconnected', since: '' });
    try {
      answer(empty);
      await settle();
      expect(recorder.exited).not.toHaveBeenCalled();
    } finally {
      status.mockRestore();
    }
  });
});

describe('mux-sessions:list', () => {
  it('names a project whose inventory could not be read, keeps the others\' rows, and lists nothing for it', async () => {
    await sessionManager.activate('p');
    await sessionManager.activate('q');
    const p = sessionManager.get('p') as FakeProvider;
    const q = sessionManager.get('q') as FakeProvider;
    vi.spyOn(p, 'listMuxSessions').mockRejectedValue(new Error('daemon down'));
    vi.spyOn(q, 'listMuxSessions').mockResolvedValue([{ sessionId: 's1', key: 'k1', broadcast: false } as never]);
    const answer = (await call(Channels.muxSessionsList)) as { sessions: Array<{ projectId: string }>; unreadProjectIds: string[] };
    expect(answer.unreadProjectIds).toEqual(['p']);
    expect(answer.sessions).toEqual([expect.objectContaining({ projectId: 'q', key: 'k1' })]);
  });

  it('a readable empty inventory is not unread', async () => {
    await sessionManager.activate('p');
    await expect(call(Channels.muxSessionsList)).resolves.toEqual({ sessions: [], unreadProjectIds: [] });
  });

  it('the hand-off inventory (no flag) never holds another host\'s rows: pane ids repeat across daemons', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    vi.spyOn(sessionManager.get('p') as FakeProvider, 'listMuxSessions').mockResolvedValue([{ sessionId: 's1', key: 'home', broadcast: false } as never]);
    const other = vi.spyOn(sessionManager.get(SCOPE) as FakeProvider, 'listMuxSessions').mockResolvedValue([{ sessionId: 's1', key: 'away', broadcast: true } as never]);
    const answer = (await call(Channels.muxSessionsList)) as { sessions: Array<{ projectId: string; key: string }>; unreadProjectIds: string[] };
    expect(answer.sessions).toEqual([expect.objectContaining({ projectId: 'p', key: 'home' })]);
    expect(other).not.toHaveBeenCalled();
    // Anything but the literal flag is the hand-off form.
    for (const req of [{}, { presences: 'true' }, { presences: 1 }, null]) {
      const again = (await call(Channels.muxSessionsList, req)) as { sessions: Array<{ key: string }> };
      expect(again.sessions.map((r) => r.key)).toEqual(['home']);
    }
  });

  it('with `presences` every presence is listed: a row on another host names its project, its host and the scope it is addressed by', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    vi.spyOn(sessionManager.get('p') as FakeProvider, 'listMuxSessions').mockResolvedValue([{ sessionId: 's1', key: 'home', broadcast: false } as never]);
    vi.spyOn(sessionManager.get(SCOPE) as FakeProvider, 'listMuxSessions').mockResolvedValue([{ sessionId: 's1', key: 'away', broadcast: false } as never]);
    const answer = (await call(Channels.muxSessionsList, { presences: true })) as {
      sessions: Array<{ projectId: string; key: string; hostId?: string; scopeId?: string }>;
      unreadProjectIds: string[];
    };
    const home = answer.sessions.find((r) => r.key === 'home')!;
    const away = answer.sessions.find((r) => r.key === 'away')!;
    expect(answer.sessions).toHaveLength(2);
    // The project folder's row is what it always was: no host, no scope.
    expect(home.projectId).toBe('p');
    expect('hostId' in home || 'scopeId' in home).toBe(false);
    // The other host's row carries the REAL project id (never the scope id as a project) beside its address.
    expect(away).toMatchObject({ projectId: 'p', hostId: 'h-other', scopeId: SCOPE });
    expect(answer.unreadProjectIds).toEqual([]);
  });

  it('with `presences`, another host\'s inventory that cannot be read lists nothing for it and never marks its PROJECT unread', async () => {
    await sessionManager.activate('p');
    await sessionManager.attach('p', 'h-other', '/work/p');
    vi.spyOn(sessionManager.get('p') as FakeProvider, 'listMuxSessions').mockResolvedValue([{ sessionId: 's1', key: 'home', broadcast: false } as never]);
    vi.spyOn(sessionManager.get(SCOPE) as FakeProvider, 'listMuxSessions').mockRejectedValue(new Error('daemon down'));
    const answer = (await call(Channels.muxSessionsList, { presences: true })) as { sessions: Array<{ key: string }>; unreadProjectIds: string[] };
    expect(answer.sessions.map((r) => r.key)).toEqual(['home']);
    expect(answer.unreadProjectIds).toEqual([]);
  });
});
