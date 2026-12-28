/**
 * `projects:update` and a project's sessions, through the real `registerIpc` over a REAL SessionManager of fake
 * providers:
 * - the edit dialog sends the connection with every save, so a save whose connection equals the stored one (a
 *   rename) closes nothing: neither the home session nor an attachment to another host;
 * - a changed connection closes both, and each gets a final `disconnected` (the attachment on `evt:scope-status`,
 *   the home on `evt:status`). The renderer tears an attachment down only on its own status edge, so the event main
 *   sent is fed to the real `scopeStatusStore` feed, which must retire the attachment's terminals and lists.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';
import type { ScopeStatusEvent } from '@shared/windows';
import type { ConnectionStatus } from '../providers/types';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
  sent: [] as Array<[string, unknown]>,
  stored: new Map<string, unknown>(),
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
    loadSpec: (id) => (h.stored.get(id) as never) ?? null,
    persistActive: () => undefined,
    homeLocation: () => ({ hostId: 'h-home', root: '/srv/p' }),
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
  getProject: (id: string) => (h.stored.has(id) ? { id, label: id, connection: h.stored.get(id) } : null),
  listProjects: () => [],
  removeProject: () => undefined,
  reorderProjects: () => undefined,
  setActiveProjectId: () => undefined,
  setProjectRunCommand: () => undefined,
  getActiveProjectId: () => null,
  touchProject: () => undefined,
  relabelRemoteProjects: () => undefined,
  updateProject: (id: string, patch: { label?: string; connection?: unknown }) => {
    if (!h.stored.has(id)) throw new Error(`project not found: ${id}`);
    // As the real store: the kind is immutable.
    const kind = (h.stored.get(id) as { kind: string }).kind;
    const next = patch.connection as { kind: string } | undefined;
    if (next && next.kind !== kind) throw new Error(`cannot change project kind (existing=${kind}, new=${next.kind})`);
    if (patch.connection != null) h.stored.set(id, patch.connection);
    return { id, label: patch.label ?? id, connection: h.stored.get(id) };
  },
}));
vi.mock('../config', () => ({
  onSettingsSaved: () => () => undefined,
  loadSettings: () => ({}),
  saveSettings: () => ({}),
}));
vi.mock('../fonts', () => ({ listSystemFonts: async () => [] }));
import { sessionManager } from '../providers';
import { CONNECTION_EDITED_DETAIL } from '../providers/sessionManager';
import { registerIpc } from './index';

const call = (channel: string, req?: unknown): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return Promise.resolve().then(() => handler({}, req));
};

registerIpc(
  () => ({ isDestroyed: () => false, webContents: { isDestroyed: () => false, send: (c: string, p: unknown) => h.sent.push([c, p]) } }) as never,
  { close: () => undefined } as never,
);

const SCOPE = 'p\0h-other';
// Stored with no identity file; the dialog sends `identityPath: undefined` and its fields in another order.
const STORED = { kind: 'remote', host: 'home', user: 'me', port: 22, remotePath: '/srv/p' };
const AS_SENT = { remotePath: '/srv/p', port: 22, identityPath: undefined, user: 'me', host: 'home', kind: 'remote' };
const sentOn = (channel: string) => h.sent.filter(([c]) => c === channel).map(([, payload]) => payload);

beforeEach(async () => {
  await sessionManager.closeAll();
  h.stored = new Map([['p', { ...STORED }]]);
  h.sent.length = 0;
});

async function openBoth(): Promise<void> {
  await sessionManager.activate('p');
  await sessionManager.attach('p', 'h-other', '/work/p');
  h.sent.length = 0;
}

describe('projects:update and the project\'s sessions (REL-006)', () => {
  it('a save whose connection equals the stored one (a rename) closes nothing and sends no status', async () => {
    await openBoth();
    await call(Channels.projectsUpdate, { id: 'p', patch: { label: 'renamed', connection: AS_SENT } });
    await call(Channels.projectsUpdate, { id: 'p', patch: { label: 'renamed again' } });
    expect(sessionManager.get('p')?.status().state).toBe('connected');
    expect(sessionManager.get(SCOPE)?.status().state).toBe('connected');
    expect(sessionManager.activeProjectId()).toBe('p');
    expect(sentOn(Channels.evtStatus)).toEqual([]);
    expect(sentOn(Channels.evtScopeStatus)).toEqual([]);
  });

  it('a patch with `connection: null` patches nothing (the store keeps the connection) and closes nothing', async () => {
    await openBoth();
    await call(Channels.projectsUpdate, { id: 'p', patch: { label: 'renamed', connection: null } });
    expect(h.stored.get('p')).toEqual(STORED);
    expect(sessionManager.listScopes()).toEqual(['p', SCOPE]);
    expect(sentOn(Channels.evtStatus)).toEqual([]);
    expect(sentOn(Channels.evtScopeStatus)).toEqual([]);
  });

  it('a patch the store refuses (another kind) closes nothing', async () => {
    await openBoth();
    await expect(
      call(Channels.projectsUpdate, { id: 'p', patch: { connection: { kind: 'local', rootPath: '/repo/p' } } }),
    ).rejects.toThrow(/cannot change project kind/);
    expect(sessionManager.listScopes()).toEqual(['p', SCOPE]);
    expect(sentOn(Channels.evtStatus)).toEqual([]);
    expect(sentOn(Channels.evtScopeStatus)).toEqual([]);
  });

  it('a changed connection closes the home and the attachment, each with a final `disconnected`', async () => {
    await openBoth();
    await call(Channels.projectsUpdate, { id: 'p', patch: { connection: { ...STORED, remotePath: '/srv/elsewhere' } } });
    expect(sessionManager.listScopes()).toEqual([]);
    expect(sentOn(Channels.evtScopeStatus)).toEqual([
      {
        scopeId: SCOPE,
        projectId: 'p',
        hostId: 'h-other',
        status: { state: 'disconnected', detail: CONNECTION_EDITED_DETAIL, since: expect.any(String) },
      },
    ]);
    // The home's own channel, never the scope's: its project's status is the session store's.
    expect(sentOn(Channels.evtStatus)).toEqual([
      { projectId: 'p', status: { state: 'disconnected', detail: CONNECTION_EDITED_DETAIL, since: expect.any(String) } },
    ]);
  });

  it('the final `disconnected` main sends tears the renderer attachment down (the real scopeStatusStore)', async () => {
    let push: ((e: ScopeStatusEvent) => void) | null = null;
    vi.stubGlobal('window', {
      api: {
        scopes: {
          onStatus: (fn: (e: ScopeStatusEvent) => void) => {
            push = fn;
            return () => (push = null);
          },
          statuses: async () => [],
        },
      },
    });
    try {
      const { initScopeStatusSync } = await import('@renderer/windows/scopeStatusStore');
      const { usePresenceStore } = await import('@renderer/providerClient');
      const offHomeScopeStatus = (id: string): ConnectionStatus | null => usePresenceStore.getState().statuses[id] ?? null;
      const { useTerminalEpochStore } = await import('@renderer/terminal/terminalEpochStore');
      const { useTerminalsStore } = await import('@renderer/terminal/terminalsStore');
      const { useMuxTopologyStore } = await import('@renderer/terminal/muxTopologyStore');
      const termClear = vi.spyOn(useTerminalsStore.getState(), 'clearForDisconnect');
      const muxClear = vi.spyOn(useMuxTopologyStore.getState(), 'clearForDisconnect');
      const off = initScopeStatusSync();
      // Main's own events are what reaches the renderer: the attachment connecting, then the edit.
      const forward = (): void => {
        for (const e of sentOn(Channels.evtScopeStatus)) push!(e as ScopeStatusEvent);
        h.sent.length = 0;
      };
      await sessionManager.activate('p');
      await sessionManager.attach('p', 'h-other', '/work/p');
      forward();
      expect(offHomeScopeStatus(SCOPE)?.state).toBe('connected');
      expect(useTerminalEpochStore.getState().retired[SCOPE]).toBeUndefined();

      await call(Channels.projectsUpdate, { id: 'p', patch: { connection: { ...STORED, remotePath: '/srv/elsewhere' } } });
      forward();
      expect(offHomeScopeStatus(SCOPE)?.state).toBe('disconnected');
      expect(useTerminalEpochStore.getState().retired[SCOPE]).toBe(true);
      expect(termClear).toHaveBeenCalledWith(SCOPE);
      expect(muxClear).toHaveBeenCalledWith(SCOPE);
      off();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });
});
