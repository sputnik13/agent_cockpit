// @vitest-environment node
/**
 * The production wiring of the earlier-session gate (electron/main/ipc/index.ts): `registerAgentIpc` gets the
 * profile's remembered sessions from `agentHeldSessions` (the real tab memory) and its cockpit-mux harness windows
 * from `agentTerminalSessions` (the real reader, over a real Unix socket: a fake daemon at a throwaway
 * `COCKPIT_MUX_HOME`), so a session another project's tab or terminal tab holds is never archived or deleted from
 * this one; and the delete dialog's terminal caveats from the real `agentTerminalCaveats` (the same mux home).
 * Driven through the real `registerIpc`, with only the agent module's helper-facing parts replaced (no helper is
 * started, nothing is listed from this machine's files).
 */
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';
import { SESSION_HELD_MESSAGE } from '@shared/agent/sessionActions';
import { HOST_MUX_STOPPED_CAVEAT, MUX_STOPPED_CAVEAT, TERMINAL_STANDING_CAVEAT } from '../agent/ipc';

const h = vi.hoisted(() => {
  const state = {
    handlers: new Map<string, (e: unknown, req?: unknown) => Promise<unknown>>(),
    settings: {},
    saved: [] as unknown[],
    sessions: new Map<string, unknown>([['p1', { kind: 'local' }]]),
    /** What the real tab memory would answer: p3's remembered agent holds sess-0001. */
    held: vi.fn(() => [{ harness: 'claude', sessionId: 'sess-00000001' }]),
    localAction: vi.fn(async () => undefined),
    hostAction: vi.fn(async () => undefined),
    showMessageBox: vi.fn(async (..._a: unknown[]) => ({ response: 0, checkboxChecked: false })),
  };
  class RemoteProvider {}
  return { ...state, RemoteProvider };
});

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [], fromWebContents: () => null },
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
    get: (id: string) => h.sessions.get(id),
    callbackReady: () => Promise.resolve(),
    touch: () => undefined,
  },
  // registerIpc forwards the broker's classified opens to the renderer; this suite
  // never emits one.
  callbackBroker: { onOpen: () => () => undefined },
  // A distinct source per call, tagged with the project it was built for.
  localCallbackEnvironment: (projectId: string) => Object.assign(() => undefined, { projectId }),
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
    return h.settings;
  },
}));
vi.mock('../fonts', () => ({ listSystemFonts: async () => [] }));

vi.mock('../agent', async (importOriginal) => {
  const real = await importOriginal<typeof import('../agent')>();
  const manager = real.agentManager as unknown as Record<string | symbol, unknown>;
  // The real manager, except that no helper is asked: no broker of any project holds a session, no resume starts.
  const agentManager = new Proxy(manager, {
    get(target, key) {
      if (key === 'brokerSessions') return async () => [];
      if (key === 'resumeStarting') return () => false;
      if (key === 'markCockpit') return async (_p: string, _h: string, sessions: unknown[]) => sessions;
      // A remote project's host: its earlier sessions and the action on one.
      if (key === 'hostSessions') return async () => [{ id: 'sess-00000004', title: 'on the host', updatedAt: 1, actions: ['archive', 'delete'] }];
      if (key === 'hostSessionAction') return h.hostAction;
      const v = Reflect.get(target, key);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return {
    ...real,
    agentManager,
    agentHeldSessions: h.held,
    resolveAgentLaunch: async () => ({ revalidate: () => undefined }),
    listHarnessSessions: async () => [
      { id: 'sess-00000001', title: 'held by p3', updatedAt: 1, actions: ['archive', 'delete'] },
      { id: 'sess-00000002', title: 'free', updatedAt: 1, actions: ['archive', 'delete'] },
      { id: 'sess-00000003', title: 'in a terminal tab', updatedAt: 1, actions: ['archive', 'delete'] },
    ],
    localSessionAction: h.localAction,
  };
});
import { registerIpc } from './index';
import { fakeMuxSocketDaemon } from '../providers/local/fakeMuxSocketDaemon';

const call = (channel: string, req?: unknown): Promise<unknown> => {
  const handler = h.handlers.get(channel);
  if (!handler) throw new Error(`no handler registered for ${channel}`);
  return Promise.resolve().then(() => handler({}, req));
};

let cwd: string;
let muxHome: string;
let daemon: ReturnType<typeof fakeMuxSocketDaemon>;
const priorMuxHome = process.env['COCKPIT_MUX_HOME'];
beforeEach(async () => {
  cwd = realpathSync(mkdtempSync(join(tmpdir(), 'agent-hold-wiring-')));
  // Short: the daemon's socket lives in it.
  muxHome = mkdtempSync(join(tmpdir(), 'ahw-'));
  process.env['COCKPIT_MUX_HOME'] = muxHome;
  h.showMessageBox.mockClear();
  daemon = fakeMuxSocketDaemon();
  await daemon.listen(muxHome);
  // A terminal tab of another project runs sess-0003 (the spec it was started with).
  daemon.put({
    projectId: 'p2',
    key: 'h1',
    spec: new TextEncoder().encode(JSON.stringify({ v: 1, harness: 'claude', sessionId: 'sess-00000003', cwd: '/repo/p2' })),
    exited: false,
    kind: 'terminal',
  });
  h.handlers.clear();
  h.held.mockClear();
  h.localAction.mockClear();
  h.hostAction.mockClear();
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
  registerIpc(() => null, { open: () => undefined, take: () => null });
});
afterEach(async () => {
  await daemon.close();
  if (priorMuxHome === undefined) delete process.env['COCKPIT_MUX_HOME'];
  else process.env['COCKPIT_MUX_HOME'] = priorMuxHome;
  rmSync(muxHome, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

describe('earlier-session actions are gated on the real remembered sessions of the profile', () => {
  const req = (sessionId: string) => ({ projectId: 'p1', harness: 'claude', cwd, sessionId, action: 'archive', archived: false });

  it("refuses an action on a session another project's tab remembers, and offers none for it", async () => {
    await expect(call(Channels.agentSessionAction, req('sess-00000001'))).rejects.toThrow(SESSION_HELD_MESSAGE);
    expect(h.localAction).not.toHaveBeenCalled();
    expect(h.held).toHaveBeenCalled();
    const { sessions } = (await call(Channels.agentListSessions, { projectId: 'p1', harness: 'claude', cwd })) as {
      sessions: Array<{ id: string; actions?: string[] }>;
    };
    expect(sessions.map((s) => [s.id, s.actions ?? null])).toEqual([
      ['sess-00000001', null],
      ['sess-00000002', ['archive', 'delete']],
      ['sess-00000003', null],
    ]);
    await expect(call(Channels.agentSessionAction, req('sess-00000002'))).resolves.toEqual({ ok: true });
    expect(h.localAction).toHaveBeenCalledWith('claude', cwd, 'sess-00000002', 'archive', false);
  });

  it("refuses an action on a session another project's cockpit-mux terminal tab runs, and every action when they cannot be read", async () => {
    await expect(call(Channels.agentSessionAction, req('sess-00000003'))).rejects.toThrow(SESSION_HELD_MESSAGE);
    // The daemon at this profile's mux home was read: every project it serves, in its own namespace.
    expect(daemon.requests).toContainEqual({ method: 'session.topology', projectId: 'p2' });
    daemon.fail = { method: 'session.topology', error: 'mux daemon busy' };
    await expect(call(Channels.agentSessionAction, req('sess-00000002'))).rejects.toThrow(/mux daemon busy.*nothing was changed/);
    // A daemon older than the resume spec says nothing about its windows.
    daemon.fail = null;
    daemon.respawn = 'old';
    await expect(call(Channels.agentSessionAction, req('sess-00000002'))).rejects.toThrow(/older than this app.*nothing was changed/);
    expect(h.localAction).not.toHaveBeenCalled();
    // No daemon runs: no terminal window holds it.
    await daemon.close();
    await expect(call(Channels.agentSessionAction, req('sess-00000003'))).resolves.toEqual({ ok: true });
  });

  it('refuses every action when the tab memory cannot be read', async () => {
    h.held.mockImplementationOnce(() => {
      throw new Error('the agent tab memory is not readable now');
    });
    await expect(call(Channels.agentSessionAction, req('sess-00000002'))).rejects.toThrow(/nothing was changed/);
    expect(h.localAction).not.toHaveBeenCalled();
  });

  it("the delete dialog carries the real caveats: none for a running daemon, the stopped-daemon one when it holds", async () => {
    const del = { ...req('sess-00000002'), action: 'delete' };
    const detail = async (): Promise<string> => {
      await expect(call(Channels.agentSessionAction, del)).resolves.toEqual({ ok: true, cancelled: true });
      const options = h.showMessageBox.mock.calls.at(-1)!.at(-1) as { detail?: string };
      return options.detail ?? '';
    };
    const running = await detail();
    expect(running).toContain(TERMINAL_STANDING_CAVEAT);
    expect(running).not.toContain(MUX_STOPPED_CAVEAT);
    // The daemon stopped, its store kept: its windows were not checked.
    await daemon.close();
    writeFileSync(join(muxHome, 'state.db'), '');
    const stopped = await detail();
    expect(stopped).toContain(MUX_STOPPED_CAVEAT);
    expect(h.localAction).not.toHaveBeenCalled();
  });

  it("refuses every action while a window from before an unproven live upgrade remains (the mux home's marker)", async () => {
    daemon.put({ projectId: 'p2', key: 'h0', exited: false, kind: 'terminal' });
    writeFileSync(join(muxHome, 'spec-unproven-panes.json'), JSON.stringify({ v: 1, panes: null }));
    await expect(call(Channels.agentSessionAction, req('sess-00000002'))).rejects.toThrow(/open when the terminal multiplexer was updated/);
    const { sessions } = (await call(Channels.agentListSessions, { projectId: 'p1', harness: 'claude', cwd })) as {
      sessions: Array<{ id: string; actionsUnavailable?: string }>;
    };
    expect(sessions.find((s) => s.id === 'sess-00000002')?.actionsUnavailable).toMatch(/open when the terminal multiplexer was updated/);
    expect(h.localAction).not.toHaveBeenCalled();
  });
});

describe("a remote project's session is also gated on its host's harness windows", () => {
  const req = { projectId: 'r9', harness: 'codex', cwd: '/srv/app', sessionId: 'sess-00000004', action: 'archive', archived: false };
  const remote = (held: () => Promise<Array<{ harness: string; sessionId: string }>>): void => {
    h.sessions.set('r9', Object.assign(new h.RemoteProvider(), { kind: 'remote', harnessWindowSessions: held, harnessWindowsStopped: async () => true }));
  };
  afterEach(() => {
    h.sessions.delete('r9');
  });

  it('refuses what a window on the host runs, and everything when the host cannot be read', async () => {
    remote(async () => [{ harness: 'codex', sessionId: 'sess-00000004' }]);
    await expect(call(Channels.agentSessionAction, req)).rejects.toThrow(SESSION_HELD_MESSAGE);
    remote(async () => {
      throw new Error('the terminal tabs on me@host:22 could not be read: timed out');
    });
    await expect(call(Channels.agentSessionAction, req)).rejects.toThrow(/me@host:22 could not be read.*nothing was changed/);
    const { sessions } = (await call(Channels.agentListSessions, { projectId: 'r9', harness: 'codex', cwd: '/srv/app' })) as {
      sessions: Array<{ actions?: string[]; actionsUnavailable?: string }>;
    };
    expect(sessions[0]!.actions).toBeUndefined();
    expect(sessions[0]!.actionsUnavailable).toMatch(/me@host:22 could not be read/);
    expect(h.hostAction).not.toHaveBeenCalled();
    remote(async () => []);
    await expect(call(Channels.agentSessionAction, req)).resolves.toEqual({ ok: true });
    expect(h.hostAction).toHaveBeenCalledTimes(1);
  });

  it('never answers for a host it cannot read with this computer alone', async () => {
    h.sessions.set('r9', { kind: 'remote' });
    await expect(call(Channels.agentSessionAction, req)).rejects.toThrow(/not connected to that host.*nothing was changed/);
    expect(h.hostAction).not.toHaveBeenCalled();
  });

  it("the delete dialog names the host's stopped daemon", async () => {
    remote(async () => []);
    await expect(call(Channels.agentSessionAction, { ...req, action: 'delete' })).resolves.toEqual({ ok: true, cancelled: true });
    const options = h.showMessageBox.mock.calls.at(-1)!.at(-1) as { detail?: string };
    expect(options.detail).toContain(HOST_MUX_STOPPED_CAVEAT);
  });
});
