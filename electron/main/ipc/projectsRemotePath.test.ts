/**
 * `projects:add` and `projects:update` through the real `registerIpc`: a remote project's directory must be an
 * absolute path on its host. A relative one (`~/repo`, `repo`) is refused before anything is stored, and an update is
 * refused before the project's session or attachments are closed. Window records and locations are keyed from that
 * directory: a relative one made a later delete with "Keep windows" lose the project's windows.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
  calls: [] as string[],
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
  for (const kind of ['local', 'remote'] as const) registry.register(kind, ({ projectId }) => new FakeProvider(projectId, kind));
  const sessionManager = new SessionManager(registry, {
    loadSpec: (id) => ({ kind: 'local', rootPath: `/repo/${id}` }),
    persistActive: () => undefined,
  });
  return {
    sessionManager,
    callbackBroker: { onOpen: () => () => undefined },
    localCallbackEnvironment: () => () => undefined,
  };
});
vi.mock('../store/projects', () => ({
  addProject: (p: { label: string; connection: unknown }) => {
    h.calls.push(`add ${JSON.stringify(p.connection)}`);
    return { id: 'p-new', label: p.label, connection: p.connection };
  },
  getProject: (id: string) => ({ id, connection: { kind: 'local', rootPath: `/repo/${id}` } }),
  listProjects: () => [],
  removeProject: () => undefined,
  reorderProjects: () => undefined,
  setActiveProjectId: () => undefined,
  setProjectRunCommand: () => undefined,
  getActiveProjectId: () => null,
  touchProject: () => undefined,
  relabelRemoteProjects: () => undefined,
  updateProject: (id: string, patch: { connection?: unknown }) => {
    h.calls.push(`update ${id} ${JSON.stringify(patch.connection)}`);
    return { id, connection: patch.connection };
  },
}));
vi.mock('../config', () => ({
  onSettingsSaved: () => () => undefined,
  loadSettings: () => ({}),
  saveSettings: () => ({}),
}));
vi.mock('../fonts', () => ({ listSystemFonts: async () => [] }));
import { sessionManager } from '../providers';
import { registerIpc } from './index';

const call = (channel: string, req?: unknown): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return Promise.resolve().then(() => handler({}, req));
};

registerIpc(
  () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: () => undefined } }) as never,
  { close: () => undefined } as never,
);

const remote = (remotePath: unknown) => ({ kind: 'remote', user: 'me', host: 'box', port: 22, remotePath });
const RELATIVE = ['~/repo', 'repo', ' /srv/repo', '', 7, undefined];

beforeEach(async () => {
  await sessionManager.closeAll();
  h.calls = [];
});

describe('a remote project directory must be absolute (add and update)', () => {
  it('projects:add refuses a relative remote path and stores nothing', async () => {
    for (const path of RELATIVE) {
      await expect(call(Channels.projectsAdd, { label: 'r', connection: remote(path) }), String(path)).rejects.toThrow(
        /must be an absolute path on the host/,
      );
    }
    expect(h.calls).toEqual([]);
  });

  it('projects:add stores an absolute remote path and a local project as before', async () => {
    await call(Channels.projectsAdd, { label: 'r', connection: remote('/srv/repo') });
    await call(Channels.projectsAdd, { label: 'l', connection: { kind: 'local', rootPath: '/repo/l' } });
    expect(h.calls).toEqual([`add ${JSON.stringify(remote('/srv/repo'))}`, 'add {"kind":"local","rootPath":"/repo/l"}']);
  });

  it('projects:update refuses a relative remote path before closing the session; a label edit is unaffected', async () => {
    await sessionManager.activate('p');
    for (const path of RELATIVE) {
      await expect(call(Channels.projectsUpdate, { id: 'p', patch: { connection: remote(path) } }), String(path)).rejects.toThrow(
        /must be an absolute path on the host/,
      );
    }
    expect(sessionManager.get('p')?.status().state).toBe('connected');
    expect(h.calls).toEqual([]);
    await call(Channels.projectsUpdate, { id: 'p', patch: { label: 'renamed' } });
    await call(Channels.projectsUpdate, { id: 'p', patch: { connection: remote('/srv/p') } });
    expect(h.calls).toEqual(['update p undefined', `update p ${JSON.stringify(remote('/srv/p'))}`]);
  });
});
