// @vitest-environment node
/**
 * The production wiring of the Claude Agent SDK download (electron/main/agent/index.ts, electron/main/ipc/index.ts):
 * which source the loader uses (the profile's install in the packaged app or with `COCKPIT_CLAUDE_SDK_FROM_PROFILE=1`,
 * `node_modules` otherwise), the agent manager's `claudeSdk` dependency, and the `agent:claude-sdk-install` handler
 * reaching the real installer. Driven through the real `registerIpc` and the real agent module; Electron's `app` and
 * `net` are stand-ins (a throwaway userData, a fetch that must never be called: the dialog answers Cancel).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';
import { isClaudeSdkRequired, type ClaudeSdkState } from '@shared/agent/claudeSdk';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
  isPackaged: false,
  userData: '',
  fetch: vi.fn(async () => {
    throw new Error('no network in this test');
  }),
  showMessageBox: vi.fn(async (..._a: unknown[]) => ({ response: 0, checkboxChecked: false })),
}));

vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return h.isPackaged;
    },
    getPath: () => h.userData,
  },
  net: { fetch: (...a: unknown[]) => (h.fetch as (...b: unknown[]) => Promise<Response>)(...a) },
  BrowserWindow: { getAllWindows: () => [], getFocusedWindow: () => null, fromWebContents: () => null },
  dialog: { showMessageBox: (...a: unknown[]) => h.showMessageBox(...a) },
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
    get: () => undefined,
    callbackReady: () => Promise.resolve(),
    touch: () => undefined,
  },
  callbackBroker: { onOpen: () => () => undefined },
  localCallbackEnvironment: () => () => undefined,
}));
vi.mock('../providers/remote', () => ({ RemoteProvider: class {} }));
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
  updateNote: () => undefined,
}));
vi.mock('../config', () => ({
  onSettingsSaved: () => () => undefined,
  loadSettings: () => ({}),
  saveSettings: () => ({}),
}));
vi.mock('../fonts', () => ({ listSystemFonts: async () => [] }));

import { registerIpc } from './index';
import { agentManager } from '../agent';
import { claudeSdkReady, claudeSdkState, loadClaudeSdk, loadsSdkFromProfile } from '../agent/claudeSdk/loader';

const install = async (): Promise<ClaudeSdkState> => {
  const handler = h.handlers.get(Channels.agentClaudeSdkInstall);
  if (!handler) throw new Error('no handler registered for the SDK install');
  return ((await handler({}, {})) as { state: ClaudeSdkState }).state;
};
type ManagerSdk = { ready(): boolean; ensure(how: 'start' | 'background'): Promise<unknown> } | undefined;
const managerSdk = (): ManagerSdk => (agentManager as unknown as { deps: { claudeSdk?: ManagerSdk } }).deps.claudeSdk;

const priorEnv = process.env['COCKPIT_CLAUDE_SDK_FROM_PROFILE'];
beforeEach(() => {
  h.userData = mkdtempSync(join(tmpdir(), 'sdk-wiring-'));
  h.isPackaged = false;
  delete process.env['COCKPIT_CLAUDE_SDK_FROM_PROFILE'];
  h.fetch.mockClear();
  h.showMessageBox.mockClear();
  h.handlers.clear();
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  registerIpc(() => null, { open: () => undefined, take: () => null });
});
afterEach(() => {
  if (priorEnv === undefined) delete process.env['COCKPIT_CLAUDE_SDK_FROM_PROFILE'];
  else process.env['COCKPIT_CLAUDE_SDK_FROM_PROFILE'] = priorEnv;
  rmSync(h.userData, { recursive: true, force: true });
});

describe('which SDK a run loads', () => {
  it('the profile only in the packaged app, or a development run that asks for it', () => {
    expect(loadsSdkFromProfile(true, {})).toBe(true);
    expect(loadsSdkFromProfile(false, { COCKPIT_CLAUDE_SDK_FROM_PROFILE: '1' })).toBe(true);
    expect(loadsSdkFromProfile(false, {})).toBe(false);
    expect(loadsSdkFromProfile(false, { COCKPIT_CLAUDE_SDK_FROM_PROFILE: 'true' })).toBe(false);
  });
});

describe('the production wiring', () => {
  it('a development run: node_modules, the manager and the install handler report installed, nothing is asked', async () => {
    expect(claudeSdkState()).toEqual({ status: 'installed' });
    expect(claudeSdkReady()).toBe(true);
    expect(managerSdk()?.ready()).toBe(true);
    await expect(managerSdk()?.ensure('background')).resolves.toBeUndefined();
    await expect(install()).resolves.toEqual({ status: 'installed' });
    expect(h.showMessageBox).not.toHaveBeenCalled();
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("the packaged app: only the profile's install, which is missing; Install asks in main's dialog and a Cancel downloads nothing", async () => {
    h.isPackaged = true;
    expect(claudeSdkState()).toEqual({ status: 'missing' });
    expect(claudeSdkReady()).toBe(false);
    await expect(loadClaudeSdk()).rejects.toSatisfy(isClaudeSdkRequired);
    expect(managerSdk()?.ready()).toBe(false);
    // A restore or a view never asks.
    await expect(managerSdk()?.ensure('background')).rejects.toSatisfy(isClaudeSdkRequired);
    expect(h.showMessageBox).not.toHaveBeenCalled();
    await expect(install()).resolves.toEqual({ status: 'declined' });
    expect(h.showMessageBox).toHaveBeenCalledTimes(1);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it('a development run with COCKPIT_CLAUDE_SDK_FROM_PROFILE=1 behaves as the packaged app', async () => {
    process.env['COCKPIT_CLAUDE_SDK_FROM_PROFILE'] = '1';
    expect(claudeSdkState()).toEqual({ status: 'missing' });
    expect(managerSdk()?.ready()).toBe(false);
    await expect(install()).resolves.toEqual({ status: 'declined' });
  });
});
