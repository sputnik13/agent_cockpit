/**
 * The hosts a project's windows are recorded on, attached by the three routes that do so (the startup restore, a
 * user switch `nav:set`, `projects:activate`), through the real `registerIpc` over a REAL SessionManager of fake
 * providers:
 * - the cold-start restore (`projects:get-active` with nothing active): no `nav:set` comes from the renderer for a
 *   project it finds active at start, so the restore itself attaches those hosts, in the background;
 * - a host that does not connect, or is slow, neither fails nor delays the answer: a WARN, the presence stays down
 *   and a later attach (Reconnect) still works;
 * - a user switch (`nav:set`, `projects:activate`) attaches once, and the `projects:get-active` that follows it (the
 *   renderer's refresh) attaches nothing again;
 * - a project with no record on another host attaches nothing; a restore that failed attaches nothing, and neither
 *   does a `projects:activate` that failed;
 * - `nav:set` keeps its own rules: records that cannot be read refuse it, and its WARN is logged under its own route.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
  settings: {},
  sent: [] as Array<[string, unknown]>,
  /** The persisted active project (`agent_cockpit_meta`). */
  persisted: null as string | null,
  /** Hosts whose connect rejects. */
  down: new Set<string>(),
  /** Hosts (or `home`) whose connect waits until released. */
  slow: new Set<string>(),
  release: [] as Array<() => void>,
  /** Every provider built, as `<projectId>@<host or home>`. */
  built: [] as string[],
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
    registry.register(kind, ({ projectId, spec }) => {
      const p = new FakeProvider(projectId, kind);
      const where = spec.kind === 'remote' ? spec.host : 'home';
      h.built.push(`${projectId}@${where}`);
      const connect = p.connect.bind(p);
      p.connect = () => {
        if (h.down.has(where)) return Promise.reject(new Error(`${where} does not answer`));
        if (h.slow.has(where)) return new Promise<void>((resolve, reject) => h.release.push(() => void connect().then(resolve, reject)));
        return connect();
      };
      return p;
    });
  }
  const sessionManager = new SessionManager(registry, {
    loadSpec: (id) => ({ kind: 'local', rootPath: `/repo/${id}` }),
    persistActive: () => undefined,
    scopeSpec: (_p, hostId, directory) => ({ kind: 'remote', user: 'me', host: hostId, port: 22, remotePath: directory }),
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
  getActiveProjectId: () => h.persisted,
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

import { sessionManager } from '../providers';
import { agentWindows } from '../agent';
import { logger } from '../logger';
import { registerIpc } from './index';

const call = (channel: string, req?: unknown): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return Promise.resolve().then(() => handler({}, req));
};

type TerminalRecord = { hostId: string; directory: string; closedAt: string | null };
const recorder = {
  listed: vi.fn(),
  closed: vi.fn(),
  created: vi.fn(),
  records: vi.fn((_projectId: string): TerminalRecord[] => []),
};
/** Each project's terminal window records. */
let terminals: Record<string, TerminalRecord[]> = {};
/** Each project's agent window records. */
let agents: Record<string, Array<{ hostId: string; directory: string }>> = {};

const attach = vi.spyOn(sessionManager, 'attach');
const warn = vi.spyOn(logger, 'warn');
const agentList = vi.spyOn(agentWindows, 'list');
const warned = (): string[] => warn.mock.calls.map(([message]) => String(message));
const scopeStatuses = (): Array<[string, string]> =>
  h.sent
    .filter(([c]) => c === Channels.evtScopeStatus)
    .map(([, p]) => p as { scopeId: string; status: { state: string } })
    .map((p) => [p.scopeId, p.status.state]);

beforeEach(async () => {
  await sessionManager.closeAll();
  h.sent.length = 0;
  h.persisted = null;
  h.down.clear();
  h.slow.clear();
  h.release.length = 0;
  h.built.length = 0;
  terminals = {};
  agents = {};
  vi.clearAllMocks();
  recorder.records.mockImplementation((projectId) => terminals[projectId] ?? []);
  agentList.mockImplementation(((projectId: string) => agents[projectId] ?? []) as never);
});

registerIpc(
  () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (c: string, p: unknown) => h.sent.push([c, p]) } }) as never,
  { close: () => undefined } as never,
  undefined,
  null,
  recorder as never,
);

describe('the cold-start restore attaches the hosts of the restored project’s windows', () => {
  it('a project restored as active gets the hosts its terminal and agent windows are recorded on, with no nav:set', async () => {
    h.persisted = 'p';
    terminals.p = [
      { hostId: 'host-b', directory: '/work/a', closedAt: null },
      { hostId: 'local', directory: '/repo/p', closedAt: null }, // the project folder's host
      { hostId: 'host-closed', directory: '/work/x', closedAt: '2026-12-22T10:00:00Z' }, // closed by the user: no tab
    ];
    agents.p = [
      { hostId: 'host-c', directory: '/srv/agent' },
      { hostId: 'host-b', directory: '/srv/second' }, // a host a terminal record already asked for
    ];
    // Another project's records make nothing connect: only the active project is attached.
    terminals.q = [{ hostId: 'host-q', directory: '/work/q', closedAt: null }];
    await expect(call(Channels.projectsGetActive)).resolves.toEqual({ id: 'p' });
    expect(attach.mock.calls).toEqual([
      ['p', 'host-b', '/work/a'],
      ['p', 'host-c', '/srv/agent'],
    ]);
    await vi.waitFor(() => {
      expect(sessionManager.statusOf('p\0host-b')?.state).toBe('connected');
      expect(sessionManager.statusOf('p\0host-c')?.state).toBe('connected');
    });
    // The presence's status goes out as any attachment's does.
    expect(scopeStatuses()).toContainEqual(['p\0host-b', 'connected']);
    expect(sessionManager.listScopes().sort()).toEqual(['p', 'p\0host-b', 'p\0host-c']);
    expect(warned()).toEqual([]);
  });

  it('a host that does not answer fails nothing: the project is restored, a WARN names the host, and a later attach works', async () => {
    h.persisted = 'p';
    h.down.add('host-b');
    terminals.p = [
      { hostId: 'host-b', directory: '/work/a', closedAt: null },
      { hostId: 'host-c', directory: '/work/c', closedAt: null },
    ];
    await expect(call(Channels.projectsGetActive)).resolves.toEqual({ id: 'p' });
    expect(sessionManager.activeProjectId()).toBe('p');
    await vi.waitFor(() => expect(warned()).toEqual(['restore: p on host host-b did not connect: host-b does not answer']));
    // The host that is up is not held back by the one that is down.
    await vi.waitFor(() => expect(sessionManager.statusOf('p\0host-c')?.state).toBe('connected'));
    expect(sessionManager.get('p\0host-b')).toBeUndefined();
    // Reconnect: the same attach, once the host answers.
    h.down.clear();
    await expect(sessionManager.attach('p', 'host-b', '/work/a')).resolves.toBe('p\0host-b');
  });

  it('a slow host does not delay the answer', async () => {
    h.persisted = 'p';
    h.slow.add('host-b');
    terminals.p = [{ hostId: 'host-b', directory: '/work/a', closedAt: null }];
    await expect(call(Channels.projectsGetActive)).resolves.toEqual({ id: 'p' });
    expect(attach).toHaveBeenCalledTimes(1);
    expect(sessionManager.statusOf('p\0host-b')?.state).not.toBe('connected');
    h.release.splice(0).forEach((go) => go());
    await vi.waitFor(() => expect(sessionManager.statusOf('p\0host-b')?.state).toBe('connected'));
  });

  it('records that cannot be read fail nothing either: the project is restored and a WARN says so', async () => {
    h.persisted = 'p';
    recorder.records.mockImplementation(() => {
      throw new Error('the store is busy');
    });
    await expect(call(Channels.projectsGetActive)).resolves.toEqual({ id: 'p' });
    expect(attach).not.toHaveBeenCalled();
    expect(warned()).toEqual(['restore: the hosts of p\'s windows were not attached: the store is busy']);
  });

  it('a project with no record on another host attaches nothing', async () => {
    h.persisted = 'p';
    terminals.p = [{ hostId: 'local', directory: '/repo/p', closedAt: null }];
    agents.p = [{ hostId: 'local', directory: '/repo/p' }];
    await expect(call(Channels.projectsGetActive)).resolves.toEqual({ id: 'p' });
    expect(attach).not.toHaveBeenCalled();
    expect(sessionManager.listScopes()).toEqual(['p']);
    expect(h.built).toEqual(['p@home']);
  });

  it('a restore that failed attaches nothing: no project is active', async () => {
    h.persisted = 'p';
    h.down.add('home');
    terminals.p = [{ hostId: 'host-b', directory: '/work/a', closedAt: null }];
    await expect(call(Channels.projectsGetActive)).resolves.toEqual({ id: null });
    expect(attach).not.toHaveBeenCalled();
    expect(sessionManager.listScopes()).toEqual([]);
  });

  it('overlapping restores (a second read while the project folder’s host still connects) start ONE attach', async () => {
    h.persisted = 'p';
    h.slow.add('home');
    terminals.p = [{ hostId: 'host-b', directory: '/work/a', closedAt: null }];
    const first = call(Channels.projectsGetActive);
    await vi.waitFor(() => expect(h.release).toHaveLength(1));
    // The second read is answered with the session that is still connecting.
    await expect(call(Channels.projectsGetActive)).resolves.toEqual({ id: 'p' });
    h.release.splice(0).forEach((go) => go());
    await expect(first).resolves.toEqual({ id: 'p' });
    expect(attach.mock.calls).toEqual([['p', 'host-b', '/work/a']]);
    await vi.waitFor(() => expect(sessionManager.statusOf('p\0host-b')?.state).toBe('connected'));
    expect(h.built).toEqual(['p@home', 'p@host-b']);
  });
});

describe('a user switch still attaches once', () => {
  it('nav:set attaches the recorded hosts once, and the read of the active project that follows attaches nothing again', async () => {
    h.persisted = 'p';
    terminals.p = [{ hostId: 'host-b', directory: '/work/a', closedAt: null }];
    await expect(call(Channels.navSet, { projectId: 'p' })).resolves.toEqual({ ok: true });
    expect(attach.mock.calls).toEqual([['p', 'host-b', '/work/a']]);
    // The renderer's refresh after the switch.
    await expect(call(Channels.projectsGetActive)).resolves.toEqual({ id: 'p' });
    await expect(call(Channels.projectsGetActive)).resolves.toEqual({ id: 'p' });
    await vi.waitFor(() => expect(sessionManager.statusOf('p\0host-b')?.state).toBe('connected'));
    expect(attach).toHaveBeenCalledTimes(1);
    expect(h.built).toEqual(['p@home', 'p@host-b']);
  });

  it('nav:set whose records cannot be read is still refused (its own rule, unchanged): only the routes that already made the project active swallow it', async () => {
    recorder.records.mockImplementation(() => {
      throw new Error('the store is busy');
    });
    await expect(call(Channels.navSet, { projectId: 'p' })).rejects.toThrow('the store is busy');
    expect(attach).not.toHaveBeenCalled();
    expect(warned()).toEqual([]);
  });

  it('a host that does not answer on nav:set is a WARN under the nav route, never the restore’s', async () => {
    h.down.add('host-b');
    terminals.p = [{ hostId: 'host-b', directory: '/work/a', closedAt: null }];
    await expect(call(Channels.navSet, { projectId: 'p' })).resolves.toEqual({ ok: true });
    await vi.waitFor(() => expect(warned()).toEqual(['nav: p on host host-b did not connect: host-b does not answer']));
    expect(sessionManager.get('p\0host-b')).toBeUndefined();
  });

  it('projects:activate that failed attaches nothing: the project was not made active', async () => {
    h.down.add('home');
    terminals.p = [{ hostId: 'host-b', directory: '/work/a', closedAt: null }];
    await expect(call(Channels.projectsActivate, { id: 'p' })).rejects.toThrow('home does not answer');
    expect(sessionManager.activeProjectId()).toBeNull();
    expect(attach).not.toHaveBeenCalled();
    expect(sessionManager.listScopes()).toEqual([]);
  });

  it('a later read of the active project after a restore attaches nothing again', async () => {
    h.persisted = 'p';
    terminals.p = [{ hostId: 'host-b', directory: '/work/a', closedAt: null }];
    await call(Channels.projectsGetActive);
    await call(Channels.projectsGetActive);
    await vi.waitFor(() => expect(sessionManager.statusOf('p\0host-b')?.state).toBe('connected'));
    expect(attach).toHaveBeenCalledTimes(1);
    expect(h.built).toEqual(['p@home', 'p@host-b']);
  });

  it('projects:activate (a jump from a notification or the Logs window) attaches them too, once, without waiting', async () => {
    h.slow.add('host-b');
    terminals.p = [{ hostId: 'host-b', directory: '/work/a', closedAt: null }];
    await expect(call(Channels.projectsActivate, { id: 'p' })).resolves.toEqual({ ok: true });
    expect(attach.mock.calls).toEqual([['p', 'host-b', '/work/a']]);
    expect(sessionManager.statusOf('p\0host-b')?.state).not.toBe('connected');
    h.release.splice(0).forEach((go) => go());
    await vi.waitFor(() => expect(sessionManager.statusOf('p\0host-b')?.state).toBe('connected'));
    // Records that cannot be read never fail the switch itself.
    recorder.records.mockImplementation(() => {
      throw new Error('the store is busy');
    });
    await expect(call(Channels.projectsActivate, { id: 'p' })).resolves.toEqual({ ok: true });
    expect(warned()).toEqual(['activate: the hosts of p\'s windows were not attached: the store is busy']);
  });
});
