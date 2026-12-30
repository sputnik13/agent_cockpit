// @vitest-environment node
/**
 * A grok terminal opened through the real terminal handlers: the folder kept and remembered is the one the gate
 * resolved, never the renderer's (T28), and the gate's claim on the session ends with the create.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
  provider: null as unknown,
  guard: vi.fn(),
  release: vi.fn(),
  recent: vi.fn(),
  homeHost: null as string | null,
}));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
  ipcMain: { handle: (channel: string, fn: (e: unknown, req?: unknown) => Promise<unknown>) => h.handlers.set(channel, fn) },
}));
vi.mock('../providers', () => ({
  sessionManager: {
    setStatusListener: () => undefined,
    setWatchListener: () => undefined,
    onEviction: () => () => undefined,
    get: () => h.provider,
    listOpen: () => ['p1'],
    callbackReady: async () => undefined,
    touch: () => undefined,
    homeLocationOf: () => (h.homeHost === null ? null : { hostId: h.homeHost, root: '/srv' }),
    statusOf: () => ({ state: 'connected' }),
  },
  callbackBroker: { onOpen: () => () => undefined },
  localCallbackEnvironment: () => () => undefined,
}));
vi.mock('./harnessTerminal', () => ({
  guardHarnessSpec: h.guard,
  releaseHarnessSpec: h.release,
  resumeHarnessGuarded: vi.fn(),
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
vi.mock('../store/folders', () => ({ noteRecentFolderOn: h.recent }));
vi.mock('../store/sqlite', () => ({ getDb: () => 'db' }));
vi.mock('../config', () => ({ onSettingsSaved: () => () => undefined, loadSettings: () => ({}), saveSettings: () => ({}) }));
vi.mock('../fonts', () => ({ listSystemFonts: async () => [] }));

import { registerIpc } from './index';

const SPEC = { harness: 'grok', cwd: '/real/proj', exe: '/x/grok', resume: 'id' };
const created = vi.fn();
let provider: { [k: string]: unknown; openTerminal: ReturnType<typeof vi.fn>; newMuxWindow: ReturnType<typeof vi.fn> };

beforeEach(() => {
  h.handlers.clear();
  h.guard.mockReset().mockResolvedValue(SPEC);
  h.release.mockReset();
  h.recent.mockReset();
  h.homeHost = null;
  created.mockReset();
  provider = {
    kind: 'local',
    projectId: 'p1',
    openTerminal: vi.fn(async (opts: { key: string }) => ({ id: opts.key })),
    newMuxWindow: vi.fn(async (_s: string, id: string) => ({ id })),
    onTerminalData: () => () => undefined,
    onTerminalExit: () => () => undefined,
  };
  h.provider = provider;
  registerIpc(() => null, { open: () => undefined, take: () => null }, undefined, null, { created } as never);
});

const requests = {
  'terminal:open': [Channels.terminalOpen, { projectId: 'p1', opts: { key: 't1', cwd: '/link', harness: { harness: 'grok' } } }, 'openTerminal'],
  'terminal:new-window': [Channels.terminalNewWindow, { projectId: 'p1', sourceId: 's', terminalId: 't1', cwd: '/link', harness: { harness: 'grok' } }, 'newMuxWindow'],
} as const;

describe.each(Object.entries(requests))('%s of a grok pane', (_name, [channel, request, method]) => {
  it('keeps the resolved folder, notes it as recent, and releases the claim after the create', async () => {
    provider[method].mockImplementationOnce(async () => {
      expect(h.release).not.toHaveBeenCalled();
      return { id: 't1' };
    });
    await h.handlers.get(channel)!({}, request);
    expect(h.release).toHaveBeenCalledExactlyOnceWith(SPEC);
    expect(created).toHaveBeenCalledExactlyOnceWith(expect.anything(), 't1', '/real/proj');
    expect(h.recent).toHaveBeenCalledExactlyOnceWith('db', 'local', '/real/proj');
  });

  it("notes it as a recent folder of a remote project folder's host, and of none when that host is unknown", async () => {
    provider['kind'] = 'remote';
    await h.handlers.get(channel)!({}, request);
    expect(h.recent).not.toHaveBeenCalled();
    h.homeHost = 'h-home';
    await h.handlers.get(channel)!({}, request);
    expect(h.recent).toHaveBeenCalledExactlyOnceWith('db', 'h-home', '/real/proj');
  });

  it('keeps and notes nothing for a create that fails, and releases the claim', async () => {
    provider[method].mockRejectedValueOnce(new Error('no'));
    await expect(h.handlers.get(channel)!({}, request)).rejects.toThrow('no');
    expect(h.release).toHaveBeenCalledExactlyOnceWith(SPEC);
    expect(created).not.toHaveBeenCalled();
    expect(h.recent).not.toHaveBeenCalled();
  });

  it('notes no recent folder for another harness', async () => {
    h.guard.mockResolvedValue({ harness: 'claude', cwd: '/real/proj', resume: 'id' });
    await h.handlers.get(channel)!({}, request);
    expect(created).toHaveBeenCalledExactlyOnceWith(expect.anything(), 't1', '/link');
    expect(h.recent).not.toHaveBeenCalled();
  });
});
