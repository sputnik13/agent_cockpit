/**
 * The renderer's `settings:set` can never write consent records: the handler strips
 * `agentConsent` (consent is owned by the agent consent IPC, which resolves real paths in
 * main), so a stale renderer copy of the settings cannot revert or forge an approval.
 * Driven through the real `registerIpc`, asserting what reaches `saveSettings`.
 */
import { homedir } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';
import { DEFAULT_AGENT_PERMISSIONS } from '@shared/agent/permissions';

const h = vi.hoisted(() => {
  const state = {
    handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
    settings: {},
    saved: [] as unknown[],
    sessions: new Map<string, unknown>(),
  };
  return state;
});

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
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
    get: (id: string) => h.sessions.get(id),
    listOpen: () => [...h.sessions.keys()],
    callbackReady: () => Promise.resolve(),
    touch: () => undefined,
  },
  // registerIpc forwards the broker's classified opens to the renderer; this suite
  // never emits one.
  callbackBroker: { onOpen: () => () => undefined },
  // A distinct source per call, tagged with the project it was built for.
  localCallbackEnvironment: (projectId: string) => Object.assign(() => undefined, { projectId }),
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
vi.mock('../store/notes', () => ({
  createNote: () => undefined,
  deleteNote: () => undefined,
  exportNotesMarkdown: () => '',
  listNotes: () => [],
  updateNote: () => undefined,
}));
vi.mock('../config', () => ({
  onSettingsSaved: () => () => undefined,
  loadSettings: () => h.settings,
  saveSettings: (patch: unknown) => {
    h.saved.push(patch);
    return { ...h.settings, ...(patch as object) };
  },
}));
vi.mock('../fonts', () => ({ listSystemFonts: async () => [] }));
import { registerIpc } from './index';

const call = (channel: string, req?: unknown): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return handler({}, req);
};

beforeEach(() => {
  h.handlers.clear();
  h.saved.length = 0;
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  registerIpc(
    () => null,
    { open: () => undefined, take: () => null },
  );
});

describe('settings:set and consent records', () => {
  it('strips agentConsent from a renderer patch and saves the rest', async () => {
    await call(Channels.settingsSet, {
      patch: { theme: 'solarized-light', agentConsent: { claude: ['/forged'], codex: [] } },
    });
    expect(h.saved).toEqual([{ theme: 'solarized-light' }]);
  });

  it('lets the notification preference through (a plain preference, unlike consent)', async () => {
    await call(Channels.settingsSet, { patch: { agentNotify: true, agentConsent: { claude: ['/forged'], codex: [] } } });
    expect(h.saved).toEqual([{ agentNotify: true }]);
  });

  it('saves valid safe agent permission defaults and refuses an unknown or dangerous value, saving nothing', async () => {
    const ok = { claude: { permissionMode: 'auto' }, codex: { approvalPolicy: 'untrusted', sandbox: 'read-only' }, agy: { agyLevel: 'plan' } };
    await call(Channels.settingsSet, { patch: { agentPermissions: ok } });
    expect(h.saved).toEqual([{ agentPermissions: ok }]);
    const refused = (agentPermissions: unknown) =>
      expect(Promise.resolve().then(() => call(Channels.settingsSet, { patch: { agentPermissions } }))).rejects;
    await refused({ ...ok, claude: { permissionMode: 'yolo' } }).toThrow(/invalid agent permission/);
    await refused({ ...ok, claude: { permissionMode: 'bypassPermissions' } }).toThrow(/explicit confirmation/);
    await refused({ ...ok, codex: { approvalPolicy: 'never', sandbox: 'read-only' } }).toThrow(/explicit confirmation/);
    await refused({ ...ok, codex: { approvalPolicy: 'untrusted', sandbox: 'danger-full-access' } }).toThrow(/explicit confirmation/);
    // The Codex Auto-review reviewer is dangerous on its own (nobody asks the user), and only a known reviewer is valid.
    await refused({ ...ok, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' } }).toThrow(
      /explicit confirmation/,
    );
    await refused({ ...ok, codex: { ...ok.codex, approvalsReviewer: 'guardian_subagent' } }).toThrow(/invalid agent permission/);
    // agy (AT28): Skip permissions only through agent:set-permission-defaults with its confirm; an unknown level never.
    await refused({ ...ok, agy: { agyLevel: 'skip-permissions' } }).toThrow(/explicit confirmation/);
    await refused({ ...ok, agy: { agyLevel: 'yolo' } }).toThrow(/invalid agent permission/);
    // The shipped default itself holds Codex Auto-review: settings:set refuses it too, whatever the profile holds.
    await refused(DEFAULT_AGENT_PERMISSIONS).toThrow(/explicit confirmation/);
    expect(h.saved).toHaveLength(1);
    // agy Auto is not dangerous: a level like Plan.
    await call(Channels.settingsSet, { patch: { agentPermissions: { ...ok, agy: { agyLevel: 'auto' } } } });
    expect(h.saved).toHaveLength(2);
  });

  it('a patch naming a terminal backend is only saved: nothing is asked of any session', async () => {
    const asked: string[] = [];
    const remote = new Proxy({}, { get: (_target, name) => (asked.push(String(name)), undefined) });
    h.sessions.set('r1', remote);
    try {
      for (const terminalBackend of ['cockpit-mux', 'a-value-of-an-older-build']) {
        await call(Channels.settingsSet, { patch: { terminalBackend } });
      }
      expect(h.saved).toEqual([{ terminalBackend: 'cockpit-mux' }, { terminalBackend: 'a-value-of-an-older-build' }]);
      expect(asked).toEqual([]);
    } finally {
      h.sessions.delete('r1');
    }
  });

  it('an empty or consent-only patch saves nothing consent-shaped', async () => {
    await call(Channels.settingsSet, { patch: { agentConsent: { claude: [], codex: [] } } });
    await call(Channels.settingsSet, {});
    expect(h.saved).toEqual([{}, {}]);
  });
});

// The renderer shows this machine's home (Maintenance, the log viewer); it comes from main, the one place that can read it.
describe('app:home-dir', () => {
  it("answers this machine's home directory", async () => {
    expect(await call(Channels.appHomeDir)).toEqual({ home: homedir() });
  });
});
