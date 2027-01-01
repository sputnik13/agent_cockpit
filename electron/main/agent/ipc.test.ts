/**
 * Consent is enforced in MAIN (docs/design/unified-tabs.md "Launch and consent"):
 * agent:start and agent:restart refuse an unapproved directory with a typed error before any
 * host exists, and start the host in the realpath-resolved directory.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Channels } from '@shared/ipc/channels';
import { AGENT_TEXT_LIMIT, isConsentRequired, type AgentAvailability } from '@shared/agent/types';
import type { ClaudeSdkState } from '@shared/agent/claudeSdk';
import { DEFAULT_SETTINGS, normalizeSettings, type AppSettings } from '@shared/settings';
import { DEFAULT_AGENT_PERMISSIONS, type AgentPermissions } from '@shared/agent/permissions';
import type { AgentStartChoices } from '@shared/agent/startOptions';

const handlers = vi.hoisted(() => new Map<string, (e: unknown, req: unknown) => unknown>());
/** Main's native delete dialog, and the window an IPC request came from. */
const native = vi.hoisted(() => ({
  showMessageBox: vi.fn(async (..._args: unknown[]): Promise<{ response: number; checkboxChecked: boolean }> => ({ response: 0, checkboxChecked: false })),
  fromWebContents: vi.fn((_sender: unknown): unknown => null),
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (ch: string, fn: (e: unknown, req: unknown) => unknown) => handlers.set(ch, fn) },
  dialog: { showMessageBox: native.showMessageBox },
  BrowserWindow: { fromWebContents: native.fromWebContents },
}));

import { HOST_MUX_STOPPED_CAVEAT, MUX_STOPPED_CAVEAT, registerAgentIpc, TERMINAL_STANDING_CAVEAT } from './ipc';
import { ForkFailed } from './fork';
import { checkFolder } from '../windows/folderCheck';
import { localFolderReads } from '../windows/hostFolders';
import { LOCAL_SCOPE, recordConsent, type ConsentScope, type ConsentStore } from './consent';

let base: string;
let settings: AppSettings;
const store: ConsentStore = {
  load: () => settings,
  save: (patch) => (settings = normalizeSettings({ ...settings, ...patch })),
};
const starts: Array<{ root: string; harness: string; permissions?: unknown; model?: string; effort?: string }> = [];
let startUnapplied: string[] = [];
let startAttached = false;
let startChoices: AgentStartChoices = { models: [], efforts: [] };
/** The per-harness Preferences default a start's approval is compared with. */
let permissionDefaults: AgentPermissions = DEFAULT_AGENT_PERMISSIONS;
/** The host of each project's own folder. */
const homeHosts = new Map<string, string>([
  ['p1', 'local'],
  ['r1', 'host-1'],
]);
/** The folders main reported as used to start something. */
const foldersUsed: Array<{ projectId: string; root: string }> = [];
let folderUsedFails = false;
const restarts: Array<{ harness: string; root: string }> = [];
let sessionListener: ((ref: { projectId: string; agentId: string }, sessionId: string) => void) | null = null;
const listed: Array<{ harness: string; cwd: string }> = [];
const manager = {
  setListener: () => undefined,
  setStatusListener: () => undefined,
  setSessionListener: (l: typeof sessionListener) => {
    sessionListener = l;
  },
  attach: vi.fn(),
  listed: vi.fn(async (_projectId: string): Promise<Array<{ agentId: string }>> => [{ agentId: 'a1' }]),
  send: vi.fn(async () => ({ ok: true })),
  watchProject: vi.fn(async (projectId: string) => [{ agentId: 'a1', projectId }]),
  harnessStatus: vi.fn(async (_projectId: string) => ({ config: null as unknown, notices: ['claude: unknown item "x" ignored'] })),
  hostSessions: vi.fn(async (_projectId: string, _harness: string, _cwd: string) => [{ id: 'host-1', title: 'on the host', updatedAt: 5 }]),
  hostSessionAction: vi.fn(async (_projectId: string, _req: unknown) => undefined),
  /** Every broker the project's helper lists, of any project. */
  brokerSessions: vi.fn(async (_projectId: string): Promise<Array<{ harness: string; sessionId: string | null }>> => []),
  resumeStarting: vi.fn((_harness: string, _sessionId: string) => false),
  markCockpit: vi.fn(async (_projectId: string, _harness: string, sessions: Array<{ id: string }>) =>
    sessions.map((s) => ({ ...s, fromCockpit: true })),
  ),
  start: vi.fn(async (req: { root: string; harness: string }) => {
    starts.push(req);
    return 'agent-1';
  }),
  /** The start main calls: the same start, answering with what could not be applied. */
  startWith: vi.fn(async (req: { root: string; harness: string }): Promise<{ agentId: string; unapplied: string[]; attached?: true }> => ({
    agentId: await manager.start(req),
    unapplied: startUnapplied,
    ...(startAttached ? { attached: true as const } : {}),
  })),
  /** What a harness reported on the project's host in this run. */
  startChoices: vi.fn((_projectId: string, _harness: string) => startChoices),
  setSetting: vi.fn(async () => ({ ok: true })),
  shell: vi.fn(async (_ref: unknown, command: string): Promise<{ ok: boolean; error?: string }> =>
    command === 'busy' ? { ok: false, error: 'A turn is running: run the command when it has ended' } : { ok: true },
  ),
  /** A rewind's dry run answers what would change; an apply what it did. */
  rewind: vi.fn(async (_ref: unknown, _point: string, mode: string) => ({
    ok: true,
    rewind: { kind: 'files', files: [`${snapshotCwd}/a.ts`], ...(mode === 'apply' ? { skippedLinks: 0 } : {}) },
  })),
  pinRewindConnection: vi.fn((): (() => void) => () => undefined),
  otherHolders: vi.fn(async () => 0),
  stopSubagent: vi.fn(async (_ref: unknown, itemId: string) => (itemId === 'a' ? { ok: true } : { ok: false, error: 'Could not stop the subagent: gone' })),
  stopBackgroundTask: vi.fn(async (_ref: unknown, itemId: string) => (itemId === 'a' ? { ok: true } : { ok: false, error: 'Could not stop the background command: gone' })),
  stopBackground: vi.fn(async (_ref: unknown) => ({ ok: true })),
  withdrawSendNow: vi.fn(async (_ref: unknown, sendId: string) => (sendId === 's' ? { ok: true } : { ok: false, error: 'Could not withdraw the message: read' })),
  searchFiles: vi.fn(async (_ref: unknown, query: string) =>
    query === 'no'
      ? { ok: false, error: 'This session cannot search its files for a mention' }
      : { ok: true, files: [{ path: 'src/a.ts', dir: false }, { path: '../out', dir: false }, { path: '.env', dir: false }], truncated: true },
  ),
  mcpAction: vi.fn(async () => ({ ok: true })),
  fork: vi.fn(async (_ref: unknown, title: string, authorize: (h: string, r: string) => Promise<string>) => {
    forks.push({ title, root: await authorize(forkHarness, snapshotCwd) });
    if (forkFails) throw new ForkFailed('agent-fork', 'Could not fork the session: no rollout found');
    forkDone?.();
    return { agentId: 'agent-fork', harness: forkHarness, root: forks.at(-1)!.root };
  }),
  compact: vi.fn(async () => ({ ok: false, error: 'A turn is running: compact when it has ended' })),
  goal: vi.fn(async (_ref: unknown, action: string) => ({ ok: true, note: `goal ${action}` })),
  setToolAccess: vi.fn(async (_ref: unknown, _value: string, authorize: (h: string, r: string) => Promise<string>) => {
    toolAccessRoots.push(await authorize('pi', snapshotCwd));
    return { ok: true };
  }),
  setAgyLevel: vi.fn(async (_ref: unknown, _value: string, authorize: (h: string, r: string) => Promise<string>) => {
    toolAccessRoots.push(await authorize('agy', snapshotCwd));
    return { ok: true };
  }),
  /** A `/cd`: the manager authorizes the directory main resolved, as the real one does inside its start lock. */
  changeDirectory: vi.fn(async (_ref: unknown, target: string, authorize: (h: string, r: string) => Promise<string>) => {
    cdBeforeAuthorize?.();
    const root = await authorize(cdHarness, target);
    return { root, changed: root !== snapshotCwd };
  }),
  snapshot: vi.fn((): { harness: string; cwd: string } | null => ({ harness: 'claude', cwd: snapshotCwd })),
  cancelQueued: vi.fn(async (_ref: unknown, queueId: string) =>
    queueId === 'q1' ? { ok: true, text: 'the full text' } : { ok: false, error: 'That message was already sent' },
  ),
  sendAllQueuedNow: vi.fn(async (ref: { agentId: string }) =>
    ref.agentId === 'a1' ? { ok: true, sent: 3 } : ref.agentId === 'old' ? { ok: false, error: 'invalid command' } : { ok: true },
  ),
  restart: vi.fn(async (_ref: unknown, authorize?: (h: string, r: string) => Promise<string>) => {
    restarts.push({ harness: restartMetaHarness, root: await authorize!(restartMetaHarness, restartMetaRoot) });
  }),
  /** A typed `/restart`: the manager authorizes the session's own directory, as the real one does inside its start lock. */
  reload: vi.fn(async (_ref: unknown, authorize: (h: string, r: string) => Promise<string>) => {
    restarts.push({ harness: restartMetaHarness, root: await authorize(restartMetaHarness, restartMetaRoot) });
    return { resumed: true };
  }),
};
const panes = {
  bind: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  noteSession: vi.fn(),
  noteTurn: vi.fn(),
  reconcile: vi.fn(async (projectId: string) => ({ projectId, supported: true, canCreate: false, panes: [], created: [] })),
};
/** The order main asked things in: the restore is asked for first, and nothing waits for it. */
const order: string[] = [];
const restorer = {
  restore: vi.fn(async (_projectId: string): Promise<void> => {
    order.push('restore');
  }),
  tabs: vi.fn((_projectId: string, hosts: Array<{ agentId: string }>) => [...hosts, { agentId: 'remembered' }]),
};
/** Archive / unarchive / delete on this machine (main's gate runs first). */
const localActions = vi.fn(async (_h: string, _cwd: string, _id: string, _action: string, _archived: boolean) => undefined);
/** Every remembered session of the profile (any project), and main's delete dialog. */
const heldSessions = vi.fn((): Array<{ harness: string; sessionId: string; agentId?: string }> => []);
const confirmSessionDelete = vi.fn(async (_h: string, _s: { id: string; title: string }) => true);
/** Every cockpit-mux harness window of the profile (any project), and what the delete dialog must say. */
const terminalSessions = vi.fn(async (): Promise<Array<{ harness: string; sessionId: string }>> => []);
const terminalCaveats = vi.fn(async () => ({ muxStopped: true }));
/** The same of a remote session's host. */
const hostTerminalSessions = vi.fn(async (_p: string, _h?: string): Promise<Array<{ harness: string; sessionId: string }>> => []);
const hostMuxStopped = vi.fn(async (_p: string, _h?: string) => false);
/** Whether grok is on a remote presence's host (main asks that host; never this machine's probe). */
const hostGrok = vi.fn(async (_p: string, _h?: string): Promise<{ available: boolean; reason?: string }> => ({ available: false, reason: 'grok was not found on the host' }));
const connected = new Set<string>(['p1']);
const live = new Set<string>(['p1', 'r1']);
/** A host's directories: only these exist there. */
const hostDirs = new Set<string>(['/srv/app', '/srv/other']);
const hostScope: ConsentScope = {
  prefix: 'remote:me@host:22:',
  resolve: async (dir) => (hostDirs.has(dir) ? dir : null),
};
const notifier = { show: vi.fn(() => true), dispose: vi.fn() };
let restartMetaRoot = '';
let snapshotCwd = '';
const toolAccessRoots: string[] = [];
const forks: Array<{ title: string; root: string }> = [];
let forkHarness = 'claude';
let forkFails = false;
let forkDone: (() => void) | null = null;
let restartMetaHarness = 'claude';
let cdHarness = 'claude';
/** What changes on disk between main's first look and the manager's check in its lock. */
let cdBeforeAuthorize: (() => void) | null = null;

const call = (ch: string, req: unknown): Promise<unknown> =>
  Promise.resolve().then(() => handlers.get(ch)!(null, req));

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'agent-ipc-')));
  settings = DEFAULT_SETTINGS;
  starts.length = 0;
  startUnapplied = [];
  startAttached = false;
  startChoices = { models: [], efforts: [] };
  permissionDefaults = DEFAULT_AGENT_PERMISSIONS;
  foldersUsed.length = 0;
  folderUsedFails = false;
  manager.startWith.mockClear();
  manager.startChoices.mockClear();
  manager.reload.mockClear();
  restarts.length = 0;
  restartMetaHarness = 'claude';
  manager.start.mockClear();
  panes.bind.mockClear();
  panes.close.mockClear();
  panes.reconcile.mockClear();
  manager.hostSessions.mockClear();
  manager.hostSessionAction.mockClear();
  localActions.mockClear();
  heldSessions.mockClear();
  confirmSessionDelete.mockClear();
  terminalSessions.mockClear();
  terminalCaveats.mockClear();
  hostTerminalSessions.mockReset();
  hostTerminalSessions.mockResolvedValue([]);
  hostMuxStopped.mockReset();
  hostMuxStopped.mockResolvedValue(false);
  manager.brokerSessions.mockClear();
  manager.markCockpit.mockClear();
  listed.length = 0;
  order.length = 0;
  restorer.restore.mockClear();
  restorer.tabs.mockClear();
  manager.listed.mockClear();
  handlers.clear();
  registerAgentIpc(ipcDeps());
});

it('previews a launch profile only through an authorized project presence', async () => {
  const binding = { key: 'CONTENT', generation: 'generation', namespace: 'scoped-namespace' };
  const previewLaunchProfile = vi.fn().mockResolvedValue(binding);
  const assertLiveProject = vi.fn();
  registerAgentIpc({
    ...ipcDeps(),
    previewLaunchProfile,
    assertLiveProject,
    namedHost: (_project, host) => host === 'remote' ? host : null,
  });
  await expect(call(Channels.agentLaunchProfilePreview, {
    projectId: 'project', hostId: 'unknown', override: 'CONTENT',
  })).rejects.toThrow(/not connected/u);
  expect(previewLaunchProfile).not.toHaveBeenCalled();
  await expect(call(Channels.agentLaunchProfilePreview, {
    projectId: 'project', hostId: 'remote', override: 'CONTENT',
  })).resolves.toEqual(binding);
  expect(assertLiveProject).toHaveBeenCalledWith('project', 'remote');
  expect(previewLaunchProfile).toHaveBeenCalledWith('project', 'remote', 'CONTENT');
});

it('uses the selected namespace for listing and passes the checked launch to the manager', async () => {
  const cwd = join(base, 'named');
  mkdirSync(cwd);
  await recordConsent(store, 'codex', cwd);
  const selection = { override: 'CONTENT', expected: { hostId: 'local', key: 'CONTENT', generation: '8dd97543-7204-4a55-a25f-04d6de1467aa', namespace: 'a'.repeat(64) } };
  const scoped = {
    namespace: selection.expected.namespace,
    threads: vi.fn().mockResolvedValue([{ id: 'thread-1234', title: 'Content', updatedAt: 2 }]),
    list: vi.fn().mockResolvedValue([{ sessionId: 'thread-1234', harness: 'codex', live: true }]),
  };
  const launch = { revalidate: vi.fn(), named: { client: scoped, reserve: vi.fn() } };
  const resolveLaunch = vi.fn().mockResolvedValue(launch);
  registerAgentIpc({ ...ipcDeps(), resolveLaunch });
  const req = { projectId: 'p1', cwd, harness: 'codex', launchProfile: selection };
  await expect(call(Channels.agentListSessions, req)).resolves.toMatchObject({ sessions: [{ id: 'thread-1234', fromCockpit: true, actions: [] }] });
  expect(listed).toEqual([]);
  expect(resolveLaunch).toHaveBeenCalledWith('p1', undefined, 'codex', selection);
  await expect(call(Channels.agentStart, req)).resolves.toMatchObject({ agentId: 'agent-1' });
  expect(manager.startWith).toHaveBeenCalledWith(expect.objectContaining({ launchSelection: launch }));
  launch.revalidate.mockImplementation(() => { throw new Error('The launch profile or host changed'); });
  await expect(call(Channels.agentStart, req)).rejects.toThrow('launch profile or host changed');
  expect(manager.startWith).toHaveBeenCalledTimes(1);
});

it('requires consent before listing named Pi sessions and marks only a holder in the same folder', async () => {
  const cwd = join(base, 'named-pi');
  mkdirSync(cwd);
  const selection = { expected: { hostId: 'local', key: 'CONTENT', generation: '8dd97543-7204-4a55-a25f-04d6de1467aa', namespace: 'a'.repeat(64) } };
  const threads = vi.fn().mockResolvedValue([{ id: 'pi-session-matching' }, { id: 'pi-session-other-dir' }]);
  const list = vi.fn().mockResolvedValue([
    { sessionId: 'pi-session-matching', harness: 'pi', root: realpathSync(cwd), live: true },
    { sessionId: 'pi-session-other-dir', harness: 'pi', root: '/another/project', live: true },
  ]);
  const resolveLaunch = vi.fn().mockResolvedValue({ revalidate: vi.fn(), named: { client: { threads, list } } });
  registerAgentIpc({ ...ipcDeps(), resolveLaunch });
  const req = { projectId: 'p1', cwd, harness: 'pi', launchProfile: selection };
  await expect(call(Channels.agentListSessions, req)).rejects.toThrow(/consent/i);
  expect(threads).not.toHaveBeenCalled();
  await recordConsent(store, 'pi', cwd);
  await expect(call(Channels.agentListSessions, req)).resolves.toEqual({ sessions: [
    { id: 'pi-session-matching', fromCockpit: true, actions: [] },
    { id: 'pi-session-other-dir', actions: [] },
  ] });
});

it('refuses a terminal switch before closing a named window', async () => {
  registerAgentIpc({ ...ipcDeps(), assertTerminalSwitch: (_projectId, agentId) => {
    if (agentId === 'agent-named') throw new Error('This launch profile is available in its native agent window.');
  } });
  await expect(call(Channels.agentClose, { projectId: 'p1', agentId: 'agent-named', switchToTerminal: true })).rejects.toThrow(/native agent window/u);
  expect(panes.close).not.toHaveBeenCalled();
  await expect(call(Channels.agentClose, { projectId: 'p1', agentId: 'agent-named' })).resolves.toEqual({ ok: true });
});

function ipcDeps(): Parameters<typeof registerAgentIpc>[0] {
  return {
    manager: manager as never,
    panes: panes as never,
    restorer,
    getWindow: () => null,
    send: () => undefined,
    sendStatus: () => undefined,
    probe: async () => ({}) as never,
    listSessions: async (harness, cwd) => {
      listed.push({ harness, cwd });
      return [{ id: 'local-1', title: 'on this machine', updatedAt: 1 }];
    },
    sessionAction: localActions,
    heldSessions,
    terminalSessions,
    terminalCaveats,
    hostTerminalSessions,
    hostMuxStopped,
    hostGrok,
    confirmSessionDelete,
    assertLiveProject: (id: string) => {
      if (!live.has(id)) throw new Error(`no live session for project ${id}`);
    },
    isRemote: (id: string) => id === 'r1',
    consentScope: (id: string) => (id === 'r1' ? hostScope : LOCAL_SCOPE),
    isConnected: (id) => connected.has(id),
    notifier,
    consentStore: store,
    permissionDefaults: () => permissionDefaults,
    homeHostOf: (id: string) => homeHosts.get(id) ?? null,
    // The project folder's own host is the only presence here (the block on another host wires more).
    namedHost: (id: string, hostId: string) => (hostId === homeHosts.get(id) ? undefined : null),
    folderUsed: (projectId: string, root: string) => {
      if (folderUsedFails) throw new Error('database is locked');
      foldersUsed.push({ projectId, root });
    },
  };
}
afterEach(() => rmSync(base, { recursive: true, force: true }));

const start = (cwd: string, harness = 'claude'): Promise<unknown> =>
  call(Channels.agentStart, { projectId: 'p1', cwd, harness, title: 't' });

describe('agent:start consent enforcement in main', () => {
  it('refuses an unconsented directory with the typed error and starts no host', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    const err = await start(dir).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('refuses a directory consented for the OTHER harness (Codex path)', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await recordConsent(store, 'claude', dir);
    expect(isConsentRequired(await start(dir, 'codex').catch((e: unknown) => e))).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
    await recordConsent(store, 'codex', dir);
    await expect(start(dir, 'codex')).resolves.toEqual({ agentId: 'agent-1' });
  });

  it('refuses a resume of an unconsented directory too', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    const err = await call(Channels.agentStart, {
      projectId: 'p1',
      cwd: dir,
      harness: 'claude',
      resume: 'abcdefgh12',
      title: 't',
    }).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('starts the host in the RESOLVED path when the request names a symlink to a consented directory', async () => {
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    await recordConsent(store, 'claude', real);
    await start(link);
    expect(starts).toEqual([expect.objectContaining({ root: real, harness: 'claude' })]);
  });

  it('a symlink to an UNconsented directory is refused (consent is per real path)', async () => {
    const real = join(base, 'real');
    const other = join(base, 'other');
    mkdirSync(real);
    mkdirSync(other);
    const link = join(base, 'link');
    symlinkSync(other, link);
    await recordConsent(store, 'claude', real);
    expect(isConsentRequired(await start(link).catch((e: unknown) => e))).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('a missing directory is a plain not-a-directory error, not consent', async () => {
    const err = await start(join(base, 'gone')).catch((e: unknown) => e);
    expect(String(err)).toMatch(/not a directory/);
    expect(isConsentRequired(err)).toBe(false);
  });
});

/**
 * T-CH15: a folder that passed `folders:check` (and was approved) and is then removed or swapped is refused by main
 * at the start, from its own real-path check: nothing spawns, no approval is written, no recent folder is noted.
 */
describe('T-CH15: a folder changed after the check is refused by main at the start', () => {
  const checked = async (dir: string) => {
    const deps = {
      homeOf: () => ({ hostId: 'local', root: base }),
      hostKnown: () => true,
      hostName: () => 'this computer',
      reads: () => localFolderReads(),
    };
    await expect(checkFolder(deps, { projectId: 'p1', hostId: 'local', path: dir })).resolves.toMatchObject({ ok: true });
  };
  const nothingHappened = (consentBefore: AppSettings['agentConsent']) => {
    expect(manager.start).not.toHaveBeenCalled();
    expect(manager.startWith).not.toHaveBeenCalled();
    expect(panes.bind).not.toHaveBeenCalled();
    expect(foldersUsed).toEqual([]);
    expect(settings.agentConsent).toEqual(consentBefore);
  };

  it('a folder removed after the check and the approval is refused as not a directory, not as consent', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await checked(dir);
    await recordConsent(store, 'claude', dir);
    const consentBefore = settings.agentConsent;
    rmSync(dir, { recursive: true });
    const err = await start(dir).catch((e: unknown) => e);
    expect(String(err)).toMatch(/not a directory/);
    expect(isConsentRequired(err)).toBe(false);
    nothingHappened(consentBefore);
  });

  it('a folder replaced by a link to another directory after the check is refused: consent is per real path, nothing is written', async () => {
    const dir = join(base, 'proj');
    const elsewhere = join(base, 'elsewhere');
    mkdirSync(dir);
    mkdirSync(elsewhere);
    await checked(dir);
    await recordConsent(store, 'claude', dir);
    const consentBefore = settings.agentConsent;
    rmSync(dir, { recursive: true });
    symlinkSync(elsewhere, dir);
    const err = await start(dir).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(String(err)).toContain(elsewhere);
    nothingHappened(consentBefore);
  });
});

/**
 * An agent on a host OTHER than the project folder's (docs/ARCHITECTURE.md "Agents on Any Host"): a request with no
 * agent names its host and main checks it against the project's live presences; a request that names an agent never
 * chooses a host, main reads it from its own record of that agent. Everything after (liveness, the choices, the
 * consent record, the manager) is that presence's. Project `p1` (folder on this computer) has a live presence on
 * `h-b` and none on `h-c` (listed, not connected); agent `a-away` is recorded on `h-b`, `a1` on the home.
 */
describe('agent calls on a host other than the project folder’s', () => {
  const presences = new Set<string>();
  const agentHosts = new Map<string, string>([['a-away', 'h-b']]);
  const hostBDirs = new Set<string>(['/srv/b', '/srv/b2']);
  const scopeB: ConsentScope = { prefix: 'remote:me@host-b:22:', resolve: async (dir) => (hostBDirs.has(dir) ? dir : null) };
  /** Which presence each step asked about, in order. */
  let asked: string[] = [];
  let usedOn: string[] = [];
  const consentKeys = (): string[] => Object.values(settings.agentConsent).flat();
  beforeEach(() => {
    presences.clear();
    presences.add('p1 h-b');
    asked = [];
    usedOn = [];
    handlers.clear();
    manager.restart.mockClear();
    manager.send.mockClear();
    manager.attach.mockClear();
    manager.listed.mockClear();
    manager.watchProject.mockClear();
    registerAgentIpc({
      ...ipcDeps(),
      namedHost: (id, hostId) => (hostId === homeHosts.get(id) ? undefined : presences.has(`${id} ${hostId}`) ? hostId : null),
      agentHost: (ref) => agentHosts.get(ref.agentId),
      assertLiveProject: (id, hostId) => {
        asked.push(`live ${id} ${hostId ?? 'home'}`);
        if (hostId ? !presences.has(`${id} ${hostId}`) : !live.has(id)) throw new Error(`no live session for project ${id}`);
      },
      isRemote: (id, hostId) => (hostId ? hostId !== 'local' : id === 'r1'),
      consentScope: (id, hostId) => {
        asked.push(`consent ${id} ${hostId ?? 'home'}`);
        return hostId === 'h-b' ? scopeB : id === 'r1' ? hostScope : LOCAL_SCOPE;
      },
      isConnected: (id, hostId) => (hostId ? presences.has(`${id} ${hostId}`) : connected.has(id)),
      folderUsed: (id, root, hostId) => usedOn.push(`${id} ${root} ${hostId ?? 'home'}`),
    });
  });
  const startOn = (over: Record<string, unknown> = {}): Promise<unknown> =>
    call(Channels.agentStart, { projectId: 'p1', hostId: 'h-b', cwd: '/srv/b', harness: 'claude', title: 't', ...over });

  it("a session on another host is checked against THAT host's harness windows", async () => {
    hostTerminalSessions.mockResolvedValue([{ harness: 'codex', sessionId: 'thread-0001' }]);
    await expect(
      call(Channels.agentSessionAction, { projectId: 'p1', hostId: 'h-b', harness: 'codex', cwd: '/srv/b', sessionId: 'thread-0001', action: 'archive', archived: false }),
    ).rejects.toThrow(/open in a tab/);
    expect(hostTerminalSessions).toHaveBeenCalledWith('p1', 'h-b');
  });

  it('T-CH3: a start there is refused without that host’s approval and spawns nothing; the approval is recorded under that host’s prefix only', async () => {
    const err = await startOn().catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(manager.startWith).not.toHaveBeenCalled();
    expect(panes.bind).not.toHaveBeenCalled();
    expect(consentKeys()).toEqual([]);
    // The check and the record name the host: the record is that host's, never this computer's.
    await expect(call(Channels.agentConsentCheck, { harness: 'claude', dir: '/srv/b', projectId: 'p1', hostId: 'h-b' })).resolves.toMatchObject({ consented: false });
    await call(Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/b', projectId: 'p1', hostId: 'h-b' });
    expect(consentKeys()).toEqual(['remote:me@host-b:22:/srv/b']);
    await expect(call(Channels.agentConsentCheck, { harness: 'claude', dir: '/srv/b', projectId: 'p1', hostId: 'h-b' })).resolves.toMatchObject({ consented: true });
    // The same path asked for the project folder's host is not approved by it.
    await expect(call(Channels.agentConsentCheck, { harness: 'claude', dir: '/srv/b', projectId: 'p1' })).resolves.toMatchObject({ consented: false });
    // Another harness on that host is not approved by it either.
    expect(isConsentRequired(await startOn({ harness: 'codex' }).catch((e: unknown) => e))).toBe(true);
    expect(manager.startWith).not.toHaveBeenCalled();
    // Now it starts, on that host, in the path that host resolved.
    await expect(startOn()).resolves.toEqual({ agentId: 'agent-1' });
    expect(manager.startWith.mock.calls[0]![0]).toEqual({ projectId: 'p1', hostId: 'h-b', harness: 'claude', root: '/srv/b', title: 't' });
    // The tab is on that host: a pane is asked for with the host named (it places none there).
    expect(panes.bind).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1', hostId: 'h-b' }, undefined, expect.objectContaining({ harness: 'claude', cwd: '/srv/b' }));
    // The folder is a recent folder of THAT host.
    expect(usedOn).toEqual(['p1 /srv/b h-b']);
    // Every step asked that presence, never the project folder's.
    expect(asked.filter((a) => a.endsWith(' home'))).toEqual(['live p1 home', 'consent p1 home']);
    // A folder that does not exist on that host is refused by its own resolve, before anything starts.
    manager.startWith.mockClear();
    await expect(startOn({ cwd: '/srv/missing' })).rejects.toThrow();
    expect(manager.startWith).not.toHaveBeenCalled();
  });

  // GT25 (docs/proposals/_active_grok-harness.md): a grok agent on another host is that presence's in every step.
  it('GT25: a grok start there needs THAT host’s grok approval and goes to that presence; no other host or harness approves it', async () => {
    const grokOn = (over: Record<string, unknown> = {}): Promise<unknown> => startOn({ harness: 'grok', ...over });
    // This computer's grok approval of the same path, and that host's approval for another harness, count for nothing.
    await call(Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/b', projectId: 'p1', hostId: 'h-b' });
    expect(isConsentRequired(await grokOn().catch((e: unknown) => e))).toBe(true);
    expect(manager.startWith).not.toHaveBeenCalled();
    await call(Channels.agentConsentRecord, { harness: 'grok', dir: '/srv/b', projectId: 'p1', hostId: 'h-b' });
    expect(settings.agentConsent.grok).toEqual(['remote:me@host-b:22:/srv/b']);
    await expect(grokOn()).resolves.toEqual({ agentId: 'agent-1' });
    expect(manager.startWith.mock.calls[0]![0]).toEqual({ projectId: 'p1', hostId: 'h-b', harness: 'grok', root: '/srv/b', title: 't' });
    expect(panes.bind).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1', hostId: 'h-b' }, undefined, expect.objectContaining({ harness: 'grok', cwd: '/srv/b' }));
    // Every step after the first liveness check asked that presence, never the project folder's.
    expect(asked.filter((a) => a.startsWith('consent ') && a.endsWith(' home'))).toEqual([]);
    // A host with no live presence is refused before consent is read.
    manager.startWith.mockClear();
    await expect(grokOn({ hostId: 'h-c' })).rejects.toThrow(/agent-host-not-available|not available|no live/);
    expect(manager.startWith).not.toHaveBeenCalled();
  });

  it('T-CH10: a host the project has no live presence on (unlisted, or listed and not connected) is refused with nothing read or changed', async () => {
    await call(Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/b', projectId: 'p1', hostId: 'h-b' });
    const before = JSON.stringify(settings.agentConsent);
    asked = [];
    restorer.restore.mockClear();
    for (const hostId of ['h-nope', 'h-c']) {
      for (const [channel, req] of [
        [Channels.agentStart, { projectId: 'p1', hostId, cwd: '/srv/b', harness: 'claude' }],
        [Channels.agentConsentCheck, { harness: 'claude', dir: '/srv/b', projectId: 'p1', hostId }],
        [Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/b', projectId: 'p1', hostId }],
        [Channels.agentList, { projectId: 'p1', hostId }],
        [Channels.agentStatusWatch, { projectId: 'p1', hostId }],
        [Channels.agentStartChoices, { projectId: 'p1', hostId, harness: 'claude' }],
        [Channels.agentAvailability, { projectId: 'p1', hostId }],
        [Channels.agentListSessions, { projectId: 'p1', harness: 'claude', cwd: '/srv/b', hostId }],
      ] as const) {
        const err = await call(channel, req).catch((e: unknown) => e);
        expect(String(err), `${channel} ${hostId}`).toMatch(/agent-host-not-available/);
        expect(isConsentRequired(err)).toBe(false);
      }
    }
    // Nothing was asked of any presence, nothing started, listed, restored or recorded.
    expect(asked).toEqual([]);
    expect(manager.startWith).not.toHaveBeenCalled();
    expect(manager.listed).not.toHaveBeenCalled();
    expect(manager.watchProject).not.toHaveBeenCalled();
    expect(manager.startChoices).not.toHaveBeenCalled();
    expect(manager.hostSessions).not.toHaveBeenCalled();
    expect(restorer.restore).not.toHaveBeenCalled();
    expect(JSON.stringify(settings.agentConsent)).toBe(before);
    // A presence that went down since: the same refusal for the host that was accepted a moment ago.
    presences.delete('p1 h-b');
    await expect(startOn()).rejects.toThrow(/agent-host-not-available/);
    // A host id that is not a plain short string is refused by its shape.
    for (const hostId of [7, '', 'a\nb', 'x'.repeat(201), {}]) await expect(startOn({ hostId })).rejects.toThrow(/invalid hostId/);
    expect(manager.startWith).not.toHaveBeenCalled();
  });

  it('T-CH10: a request that names an agent never chooses its host: main reads it from its own record, and a host that differs is refused', async () => {
    restartMetaRoot = '/srv/b';
    await call(Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/b', projectId: 'p1', hostId: 'h-b' });
    asked = [];
    // No host named: the record's host is used for every step.
    await call(Channels.agentRestart, { projectId: 'p1', agentId: 'a-away' });
    expect(manager.restart.mock.calls[0]![0]).toEqual({ projectId: 'p1', agentId: 'a-away', hostId: 'h-b' });
    expect(restarts).toEqual([{ harness: 'claude', root: '/srv/b' }]);
    expect(asked).toEqual(['live p1 h-b', 'consent p1 h-b']);
    await call(Channels.agentAttach, { projectId: 'p1', agentId: 'a-away' });
    expect(manager.attach).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a-away', hostId: 'h-b' });
    // A typed /restart goes the same way: the record's host, that host's approval.
    asked = [];
    await call(Channels.agentReload, { projectId: 'p1', agentId: 'a-away' });
    expect(manager.reload.mock.calls[0]![0]).toEqual({ projectId: 'p1', agentId: 'a-away', hostId: 'h-b' });
    expect(asked).toEqual(['live p1 h-b', 'consent p1 h-b', 'live p1 h-b']);
    restarts.length = 0;
    // Naming the record's own host changes nothing.
    manager.restart.mockClear();
    await call(Channels.agentRestart, { projectId: 'p1', agentId: 'a-away', hostId: 'h-b' });
    expect(manager.restart.mock.calls[0]![0]).toEqual({ projectId: 'p1', agentId: 'a-away', hostId: 'h-b' });
    // Naming another host (the project folder's, an unlisted one) for it, or another host for a home agent, is
    // refused before anything is read or changed.
    manager.restart.mockClear();
    manager.attach.mockClear();
    asked = [];
    for (const req of [
      { projectId: 'p1', agentId: 'a-away', hostId: 'local' },
      { projectId: 'p1', agentId: 'a-away', hostId: 'h-nope' },
      { projectId: 'p1', agentId: 'a1', hostId: 'h-b' },
    ]) {
      await expect(call(Channels.agentRestart, req)).rejects.toThrow(/agent-host-not-available/);
      await expect(call(Channels.agentReload, req)).rejects.toThrow(/agent-host-not-available/);
      await expect(call(Channels.agentAttach, req)).rejects.toThrow(/agent-host-not-available/);
      await expect(call(Channels.agentSend, { ...req, text: 'hi' })).rejects.toThrow(/agent-host-not-available/);
      await expect(call(Channels.agentClose, req)).rejects.toThrow(/agent-host-not-available/);
    }
    expect(manager.restart).not.toHaveBeenCalled();
    expect(manager.reload).toHaveBeenCalledTimes(1);
    expect(manager.attach).not.toHaveBeenCalled();
    expect(manager.send).not.toHaveBeenCalled();
    expect(panes.close).not.toHaveBeenCalled();
    expect(asked).toEqual([]);
    // A home agent keeps the ref it always had (no host on it), and its consent is the project folder's.
    restartMetaRoot = join(base, 'home');
    mkdirSync(restartMetaRoot);
    await recordConsent(store, 'claude', restartMetaRoot);
    await call(Channels.agentRestart, { projectId: 'p1', agentId: 'a1' });
    expect(manager.restart.mock.calls[0]![0]).toEqual({ projectId: 'p1', agentId: 'a1' });
    expect(asked).toEqual(['live p1 home', 'consent p1 home']);
  });

  it('a restart there whose directory lost that host’s approval is refused and restarts nothing', async () => {
    restartMetaRoot = '/srv/b2';
    const err = await call(Channels.agentRestart, { projectId: 'p1', agentId: 'a-away' }).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(restarts).toEqual([]);
    // An approval of the same path on this computer does not count for it.
    expect(consentKeys()).toEqual([]);
  });

  it('T-CH14: the start carries the host with its options; the model and effort accepted are the ones the harness reported on THAT host', async () => {
    await call(Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/b', projectId: 'p1', hostId: 'h-b' });
    manager.startChoices.mockImplementation((_p: string, _h: string, hostId?: string) =>
      hostId === 'h-b' ? { models: [{ id: 'm-b', label: 'B' }], efforts: [{ id: 'high', label: 'High' }] } : { models: [{ id: 'm-home', label: 'Home' }], efforts: [] },
    );
    try {
      await expect(call(Channels.agentStartChoices, { projectId: 'p1', hostId: 'h-b', harness: 'claude' })).resolves.toEqual({
        choices: { models: [{ id: 'm-b', label: 'B' }], efforts: [{ id: 'high', label: 'High' }] },
      });
      // A model only the project folder's host reported is not offered there, and is refused before consent.
      asked = [];
      await expect(startOn({ model: 'm-home' })).rejects.toThrow();
      expect(asked.some((a) => a.startsWith('consent'))).toBe(false);
      expect(manager.startWith).not.toHaveBeenCalled();
      await startOn({ model: 'm-b', effort: 'high', approval: 'plan', resume: 'sess-0001-aaaa' });
      expect(manager.startWith.mock.calls[0]![0]).toEqual({
        projectId: 'p1',
        hostId: 'h-b',
        harness: 'claude',
        root: '/srv/b',
        title: 't',
        resume: 'sess-0001-aaaa',
        permissions: { permissionMode: 'plan' },
        model: 'm-b',
        effort: 'high',
      });
      // A start naming no model or effort hands the manager none (the harness's own).
      manager.startWith.mockClear();
      await startOn();
      expect(manager.startWith.mock.calls[0]![0]).toEqual({ projectId: 'p1', hostId: 'h-b', harness: 'claude', root: '/srv/b', title: 't' });
      // The same checks as on the project folder's host: an approval the harness does not offer, an unconfirmed
      // dangerous one, a tool level from the renderer for Pi.
      manager.startWith.mockClear();
      await expect(startOn({ approval: 'nope' })).rejects.toThrow();
      await expect(startOn({ approval: 'bypassPermissions' })).rejects.toThrow(/explicit confirmation/);
      await expect(startOn({ harness: 'pi', approval: 'read-only' })).rejects.toThrow();
      expect(manager.startWith).not.toHaveBeenCalled();
    } finally {
      manager.startChoices.mockImplementation(() => startChoices);
    }
  });

  it('the session-hold gates ask THAT host’s helper: earlier sessions, archive and delete there go through it, and a session it holds is refused', async () => {
    await call(Channels.agentConsentRecord, { harness: 'codex', dir: '/srv/b', projectId: 'p1', hostId: 'h-b' });
    const thread = [{ id: 'thread-0001', title: 'the thread', updatedAt: 5 }];
    manager.hostSessions.mockResolvedValue(thread);
    try {
      // The list is that host's (its helper reads it), marked and gated with that host's brokers.
      await expect(call(Channels.agentListSessions, { projectId: 'p1', hostId: 'h-b', harness: 'codex', cwd: '/srv/b' })).resolves.toMatchObject({
        sessions: [{ id: 'thread-0001' }],
      });
      expect(manager.hostSessions).toHaveBeenLastCalledWith('p1', 'codex', '/srv/b', { archived: false }, 'h-b');
      expect(manager.markCockpit).toHaveBeenLastCalledWith('p1', 'codex', thread, 'h-b');
      // Nothing was read from this computer's files for a session of another host.
      expect(listed).toEqual([]);
      const req = { projectId: 'p1', hostId: 'h-b', harness: 'codex', cwd: '/srv/b', sessionId: 'thread-0001', archived: false };
      await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).resolves.toEqual({ ok: true });
      expect(manager.hostSessionAction).toHaveBeenLastCalledWith('p1', { harness: 'codex', cwd: '/srv/b', sessionId: 'thread-0001', action: 'archive', archived: false }, 'h-b');
      expect(localActions).not.toHaveBeenCalled();
      // The holders were read from that host's helper, never the project folder's.
      expect(manager.brokerSessions.mock.calls).toEqual([['p1', 'h-b']]);
      // Held by a broker THAT host's helper lists: refused, nothing done.
      manager.hostSessionAction.mockClear();
      manager.brokerSessions.mockImplementation(async (_p: string, hostId?: string) => (hostId === 'h-b' ? [{ harness: 'codex', sessionId: 'thread-0001' }] : []));
      await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).rejects.toThrow(/open in a tab/);
      await expect(call(Channels.agentSessionAction, { ...req, action: 'delete' })).rejects.toThrow(/open in a tab/);
      expect(manager.hostSessionAction).not.toHaveBeenCalled();
      expect(confirmSessionDelete).not.toHaveBeenCalled();
      // A broker only the project folder's helper lists is another host's session: it does not hold this one.
      manager.brokerSessions.mockImplementation(async (_p: string, hostId?: string) => (hostId === 'h-b' ? [] : [{ harness: 'codex', sessionId: 'thread-0001' }]));
      await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).resolves.toEqual({ ok: true });
      // That host's helper cannot be asked: everything is refused (fail closed).
      manager.hostSessionAction.mockClear();
      manager.brokerSessions.mockImplementation(async (_p: string, hostId?: string) => {
        if (hostId === 'h-b') throw new Error('helper unavailable');
        return [];
      });
      await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).rejects.toThrow();
      expect(manager.hostSessionAction).not.toHaveBeenCalled();
      // The host is not connected: refused before any gate is read.
      presences.delete('p1 h-b');
      manager.brokerSessions.mockClear();
      await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).rejects.toThrow(/agent-host-not-available/);
      expect(manager.brokerSessions).not.toHaveBeenCalled();
    } finally {
      manager.brokerSessions.mockImplementation(async () => []);
      manager.hostSessions.mockImplementation(async () => [{ id: 'host-1', title: 'on the host', updatedAt: 5 }]);
    }
  });

  it('a rewind of a session there is checked on THAT host: its approval, and the holders its helper and manager count', async () => {
    const awayRef = { projectId: 'p1', agentId: 'a-away', hostId: 'h-b' };
    manager.snapshot.mockReturnValue({
      state: 'idle',
      link: 'attached',
      harness: 'claude',
      cwd: '/srv/b',
      pending: [],
      queue: [],
      entries: [{ key: 'u:1', type: 'user', text: 'fix it', point: 'P1' }],
      session: { type: 'session', sessionId: 'S', harness: 'claude', capabilities: { rewind: 'files' }, setup: {} },
    } as never);
    manager.rewind.mockClear();
    try {
      // No approval on that host: refused before anything is sent; an approval on this computer does not count.
      expect(isConsentRequired(await call(Channels.agentRewind, { projectId: 'p1', agentId: 'a-away', point: 'P1' }).catch((e: unknown) => e))).toBe(true);
      expect(manager.rewind).not.toHaveBeenCalled();
      expect(asked).toEqual(['live p1 h-b', 'consent p1 h-b']);
      await call(Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/b', projectId: 'p1', hostId: 'h-b' });
      // A holder counted for the session on its host refuses; the manager is asked with the host main read from its record.
      manager.otherHolders.mockResolvedValue(1);
      await expect(call(Channels.agentRewind, { projectId: 'p1', agentId: 'a-away', point: 'P1' })).rejects.toThrow(/Another tab holds this session/);
      expect(manager.otherHolders).toHaveBeenCalledWith(awayRef, 'claude', 'S');
      expect(manager.rewind).not.toHaveBeenCalled();
    } finally {
      manager.otherHolders.mockReset();
      manager.otherHolders.mockResolvedValue(0);
      manager.snapshot.mockReset();
      manager.snapshot.mockImplementation(() => ({ harness: 'claude', cwd: snapshotCwd }));
    }
  });

  it('every later approval check of a session there is THAT host’s: a dangerous mode, a shell command, a Pi tool level, an agy level and /cd', async () => {
    const away = { projectId: 'p1', agentId: 'a-away' };
    const awayRef = { ...away, hostId: 'h-b' };
    const consentAsked = (): string[] => asked.filter((a) => a.startsWith('consent'));
    const refusedWithoutApproval = async (run: () => Promise<unknown>): Promise<void> => {
      asked = [];
      expect(isConsentRequired(await run().catch((e: unknown) => e))).toBe(true);
      // The approval asked for is that host's, never the project folder's host's.
      expect(consentAsked().length).toBeGreaterThan(0);
      expect(new Set(consentAsked())).toEqual(new Set(['consent p1 h-b']));
    };
    const cwdBefore = snapshotCwd;
    snapshotCwd = '/srv/b';
    manager.setSetting.mockClear();
    manager.shell.mockClear();
    manager.setToolAccess.mockClear();
    manager.setAgyLevel.mockClear();
    manager.changeDirectory.mockClear();
    toolAccessRoots.length = 0;
    try {
      // A dangerous permission mode (Claude).
      manager.snapshot.mockReturnValue({ harness: 'claude', cwd: '/srv/b' });
      const dangerous = (): Promise<unknown> => call(Channels.agentSetSetting, { ...away, setting: 'permissionMode', value: 'bypassPermissions', confirmed: true });
      await refusedWithoutApproval(dangerous);
      expect(manager.setSetting).not.toHaveBeenCalled();
      await recordConsent(store, 'claude', '/srv/b', scopeB);
      await dangerous();
      expect(manager.setSetting).toHaveBeenCalledWith(awayRef, 'permissionMode', 'bypassPermissions');

      // The user's own shell command and the tool level (Pi): a restart checks the directory again.
      manager.snapshot.mockReturnValue({ harness: 'pi', cwd: '/srv/b' });
      const shell = (): Promise<unknown> => call(Channels.agentShell, { ...away, command: 'ls', confirmed: true });
      const level = (): Promise<unknown> => call(Channels.agentSetSetting, { ...away, setting: 'toolAccess', value: 'tools-read-only' });
      await refusedWithoutApproval(shell);
      expect(manager.shell).not.toHaveBeenCalled();
      await refusedWithoutApproval(level);
      expect(toolAccessRoots).toEqual([]);
      await recordConsent(store, 'pi', '/srv/b', scopeB);
      await shell();
      expect(manager.shell).toHaveBeenCalledWith(awayRef, 'ls', false);
      await level();
      expect(manager.setToolAccess).toHaveBeenCalledWith(awayRef, 'tools-read-only', expect.any(Function));
      expect(toolAccessRoots).toEqual(['/srv/b']);

      // An agy level.
      manager.snapshot.mockReturnValue({ harness: 'agy', cwd: '/srv/b' });
      const agy = (): Promise<unknown> => call(Channels.agentSetSetting, { ...away, setting: 'agyLevel', value: 'plan' });
      await refusedWithoutApproval(agy);
      expect(toolAccessRoots).toEqual(['/srv/b']);
      await recordConsent(store, 'agy', '/srv/b', scopeB);
      await agy();
      expect(manager.setAgyLevel).toHaveBeenCalledWith(awayRef, 'plan', expect.any(Function));
      expect(toolAccessRoots).toEqual(['/srv/b', '/srv/b']);

      // `/cd`: the directory is resolved on that host and its approval is that host's.
      manager.snapshot.mockReturnValue({ harness: 'claude', cwd: '/srv/b' });
      asked = [];
      await expect(call(Channels.agentChangeDirectory, { ...away, path: '/srv/b2' })).resolves.toEqual({ consent: '/srv/b2' });
      expect(new Set(consentAsked())).toEqual(new Set(['consent p1 h-b']));
      expect(manager.changeDirectory).not.toHaveBeenCalled();
      // A directory that host does not have is no directory, whatever this computer has.
      await expect(call(Channels.agentChangeDirectory, { ...away, path: '/srv/missing' })).rejects.toThrow(/not a directory/);
      await recordConsent(store, 'claude', '/srv/b2', scopeB);
      await expect(call(Channels.agentChangeDirectory, { ...away, path: '/srv/b2' })).resolves.toEqual({ cwd: '/srv/b2', changed: true });
      expect(manager.changeDirectory).toHaveBeenCalledWith(awayRef, '/srv/b2', expect.any(Function));

      // Every approval is recorded under that host's prefix; none counts on this computer.
      expect(consentKeys().sort()).toEqual(['remote:me@host-b:22:/srv/b', 'remote:me@host-b:22:/srv/b', 'remote:me@host-b:22:/srv/b', 'remote:me@host-b:22:/srv/b2']);
      expect(asked.filter((a) => a.endsWith(' home'))).toEqual([]);
    } finally {
      snapshotCwd = cwdBefore;
      manager.snapshot.mockReset();
      manager.snapshot.mockImplementation(() => ({ harness: 'claude', cwd: snapshotCwd }));
    }
  });

  it('a listing and the status feed of that presence ask only its helper and restore only its tabs; no pane is reconciled for it', async () => {
    await call(Channels.agentList, { projectId: 'p1', hostId: 'h-b' });
    expect(restorer.restore).toHaveBeenCalledWith('p1', 'h-b');
    expect(manager.listed).toHaveBeenCalledWith('p1', undefined, 'h-b');
    expect(restorer.tabs).toHaveBeenCalledWith('p1', expect.anything(), 'h-b');
    await call(Channels.agentStatusWatch, { projectId: 'p1', hostId: 'h-b' });
    expect(manager.watchProject).toHaveBeenCalledWith('p1', 'h-b');
    expect(panes.reconcile).not.toHaveBeenCalled();
    // The project folder's own listing is the call it always was.
    manager.listed.mockClear();
    restorer.restore.mockClear();
    await call(Channels.agentList, { projectId: 'p1' });
    expect(restorer.restore).toHaveBeenCalledWith('p1');
    expect(manager.listed).toHaveBeenCalledWith('p1');
  });
});

/**
 * The New agent dialog's start: main checks the host, the approval and the model and effort BEFORE consent is read
 * and before anything spawns, hands the manager only what it accepted, and reports the folder as used.
 */
describe('agent:start with the dialog\'s options', () => {
  let dir: string;
  const startWith = (over: Record<string, unknown>, harness = 'claude'): Promise<unknown> =>
    call(Channels.agentStart, { projectId: 'p1', cwd: dir, harness, title: 't', ...over });
  beforeEach(async () => {
    dir = join(base, 'proj');
    mkdirSync(dir);
    for (const h of ['claude', 'codex', 'pi', 'agy'] as const) await recordConsent(store, h, dir);
  });

  it('a start that names nothing starts exactly as before: no permissions, model or effort reach the manager', async () => {
    await expect(startWith({})).resolves.toEqual({ agentId: 'agent-1' });
    expect(manager.startWith.mock.calls[0]![0]).toEqual({ projectId: 'p1', harness: 'claude', root: dir, title: 't' });
  });

  it("takes the project folder's host and refuses a host the project has no presence on, before consent is read and before anything spawns", async () => {
    await expect(startWith({ hostId: 'local' })).resolves.toEqual({ agentId: 'agent-1' });
    manager.startWith.mockClear();
    // An unapproved folder: the refusal is the host's, so consent was never read.
    const fresh = join(base, 'fresh');
    mkdirSync(fresh);
    const err = await startWith({ hostId: 'host-1', cwd: fresh }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/agent-host-not-available/);
    expect(isConsentRequired(err)).toBe(false);
    await expect(startWith({ hostId: 7 })).rejects.toThrow(/invalid hostId/);
    await expect(startWith({ hostId: '' })).rejects.toThrow(/invalid hostId/);
    expect(manager.startWith).not.toHaveBeenCalled();
    // A remote project's own host is its host id, never `local`.
    await expect(call(Channels.agentStart, { projectId: 'r1', hostId: 'local', cwd: '/srv/app', harness: 'claude' })).rejects.toThrow(/agent-host-not-available/);
  });

  it('hands the manager the start values of a chosen approval, and none for the Preferences default', async () => {
    await startWith({ approval: 'plan' });
    expect(manager.startWith.mock.calls[0]![0]).toEqual({ projectId: 'p1', harness: 'claude', root: dir, title: 't', permissions: { permissionMode: 'plan' } });
    manager.startWith.mockClear();
    await startWith({ approval: 'auto' });
    expect(manager.startWith.mock.calls[0]![0]).not.toHaveProperty('permissions');
    manager.startWith.mockClear();
    await startWith({ approval: 'read-only' }, 'codex');
    expect(manager.startWith.mock.calls[0]![0]).toMatchObject({ harness: 'codex', permissions: { approvalPolicy: 'on-request', sandbox: 'read-only' } });
  });

  it('refuses a dangerous approval that is not the default unless it was confirmed with `true`', async () => {
    await expect(startWith({ approval: 'bypassPermissions' })).rejects.toThrow(/explicit confirmation/);
    await expect(startWith({ approval: 'bypassPermissions', approvalConfirmed: 'true' })).rejects.toThrow(/explicit confirmation/);
    await expect(startWith({ approval: 'full-access', approvalConfirmed: 1 }, 'codex')).rejects.toThrow(/explicit confirmation/);
    expect(manager.startWith).not.toHaveBeenCalled();
    await startWith({ approval: 'bypassPermissions', approvalConfirmed: true });
    expect(manager.startWith.mock.calls[0]![0]).toMatchObject({ permissions: { permissionMode: 'bypassPermissions' } });
  });

  it('compares with the Preferences default of this profile, not the shipped one', async () => {
    permissionDefaults = { ...DEFAULT_AGENT_PERMISSIONS, claude: { permissionMode: 'bypassPermissions' } };
    await startWith({ approval: 'bypassPermissions' });
    expect(manager.startWith.mock.calls[0]![0]).not.toHaveProperty('permissions');
  });

  it("a Claude or Codex resume that names no approval hands the manager none: the level is main's record of the session, never the request's", async () => {
    await startWith({ resume: 'abcdefgh12' });
    expect(manager.startWith.mock.calls[0]![0]).toEqual({ projectId: 'p1', harness: 'claude', root: dir, title: 't', resume: 'abcdefgh12' });
    manager.startWith.mockClear();
    // Nothing the renderer could add names a level: unknown fields are not passed on, and a level sent as an object is refused.
    await startWith({ resume: 'abcdefgh12', permissions: { permissionMode: 'bypassPermissions' }, permissionMode: 'bypassPermissions' });
    expect(manager.startWith.mock.calls[0]![0]).toEqual({ projectId: 'p1', harness: 'claude', root: dir, title: 't', resume: 'abcdefgh12' });
    await expect(startWith({ resume: 'abcdefgh12', approval: { permissionMode: 'plan' } })).rejects.toThrow(/invalid approval/);
  });

  it('a resume that names the Preferences default hands its values over (chosen over the record); a dangerous other one still needs the confirm', async () => {
    await startWith({ resume: 'abcdefgh12', approval: 'auto' });
    expect(manager.startWith.mock.calls[0]![0]).toMatchObject({ resume: 'abcdefgh12', permissions: { permissionMode: 'auto' } });
    manager.startWith.mockClear();
    await startWith({ resume: 'abcdefgh12', approval: 'auto-review' }, 'codex');
    expect(manager.startWith.mock.calls[0]![0]).toMatchObject({
      permissions: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' },
    });
    manager.startWith.mockClear();
    await expect(startWith({ resume: 'abcdefgh12', approval: 'bypassPermissions' })).rejects.toThrow(/explicit confirmation/);
    await expect(startWith({ resume: 'abcdefgh12', approval: 'full-access' }, 'codex')).rejects.toThrow(/explicit confirmation/);
    expect(manager.startWith).not.toHaveBeenCalled();
  });

  it('refuses an approval the harness does not offer, any approval for Pi, and anything but Ask for an agy resume', async () => {
    await expect(startWith({ approval: 'full-access', approvalConfirmed: true })).rejects.toThrow(/not one this agent offers/);
    await expect(startWith({ approval: { permissionMode: 'plan' } })).rejects.toThrow(/invalid approval/);
    await expect(startWith({ approval: 'tools-read-only' }, 'pi')).rejects.toThrow(/Pi has no approval step/);
    await expect(startWith({ approval: 'auto', resume: 'abcdefgh12' }, 'agy')).rejects.toThrow(/resumed at Ask/);
    expect(manager.startWith).not.toHaveBeenCalled();
    await startWith({ approval: 'default', resume: 'abcdefgh12' }, 'agy');
    expect(manager.startWith.mock.calls[0]![0]).not.toHaveProperty('permissions');
  });

  it('checks the approval before consent: a refused approval in an unapproved folder is not a consent error', async () => {
    const fresh = join(base, 'fresh');
    mkdirSync(fresh);
    const err = await startWith({ cwd: fresh, approval: 'bypassPermissions' }).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(false);
    expect(String(err)).toMatch(/explicit confirmation/);
    // With an acceptable approval the same folder still needs its approval: the options never bypass consent.
    expect(isConsentRequired(await startWith({ cwd: fresh, approval: 'plan' }).catch((e: unknown) => e))).toBe(true);
    expect(manager.startWith).not.toHaveBeenCalled();
  });

  it('takes a model and an effort only from what the harness reported on this host in this run', async () => {
    await expect(startWith({ model: 'opus' })).rejects.toThrow(/model is not one/);
    await expect(startWith({ effort: 'high' })).rejects.toThrow(/effort is not one/);
    expect(manager.startWith).not.toHaveBeenCalled();
    startChoices = { models: [{ id: 'opus', label: 'Opus' }], efforts: [{ id: 'high', label: 'High' }] };
    await expect(startWith({ model: 'sonnet' })).rejects.toThrow(/model is not one/);
    await expect(startWith({ model: 'opus\n' })).rejects.toThrow(/invalid model/);
    await startWith({ model: 'opus', effort: 'high' });
    expect(manager.startChoices).toHaveBeenLastCalledWith('p1', 'claude');
    expect(manager.startWith.mock.calls[0]![0]).toEqual({ projectId: 'p1', harness: 'claude', root: dir, title: 't', model: 'opus', effort: 'high' });
  });

  it('answers with the options the started session did not take', async () => {
    startChoices = { models: [{ id: 'opus', label: 'Opus' }], efforts: [] };
    startUnapplied = ['model'];
    await expect(startWith({ model: 'opus' })).resolves.toEqual({ agentId: 'agent-1', unapplied: ['model'] });
  });

  it('answers that a resume only joined the session already running, with what that session did not take', async () => {
    startAttached = true;
    await expect(startWith({})).resolves.toEqual({ agentId: 'agent-1', attached: true });
    startUnapplied = ['approval'];
    await expect(startWith({})).resolves.toEqual({ agentId: 'agent-1', unapplied: ['approval'], attached: true });
  });

  it('reports the RESOLVED folder as used, only for a start that happened, and a failed report never fails the start', async () => {
    const link = join(base, 'link');
    symlinkSync(dir, link);
    await startWith({ cwd: link });
    expect(foldersUsed).toEqual([{ projectId: 'p1', root: dir }]);
    foldersUsed.length = 0;
    await expect(startWith({ approval: 'bypassPermissions' })).rejects.toThrow();
    const fresh = join(base, 'fresh');
    mkdirSync(fresh);
    await expect(startWith({ cwd: fresh })).rejects.toThrow();
    expect(foldersUsed).toEqual([]);
    folderUsedFails = true;
    await expect(startWith({})).resolves.toEqual({ agentId: 'agent-1' });
  });
});

describe('agent:start-choices', () => {
  it("answers what the harness reported on the project's host, for a live project only", async () => {
    startChoices = { models: [{ id: 'opus', label: 'Opus' }], efforts: [{ id: 'high', label: 'High' }] };
    await expect(call(Channels.agentStartChoices, { projectId: 'p1', harness: 'claude' })).resolves.toEqual({ choices: startChoices });
    expect(manager.startChoices).toHaveBeenCalledWith('p1', 'claude');
    await expect(call(Channels.agentStartChoices, { projectId: 'gone', harness: 'claude' })).rejects.toThrow(/no live session/);
    await expect(call(Channels.agentStartChoices, { harness: 'claude' })).rejects.toThrow();
    await expect(call(Channels.agentStartChoices, { projectId: 'p1', harness: 'nope' })).rejects.toThrow();
  });
});

describe('agent:start for Pi (PT16)', () => {
  it('is refused before anything starts without the Pi approval, and starts in the resolved path with no level from the request', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await recordConsent(store, 'claude', dir);
    expect(isConsentRequired(await start(dir, 'pi').catch((e: unknown) => e))).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
    await recordConsent(store, 'pi', dir);
    const link = join(base, 'link');
    symlinkSync(dir, link);
    await call(Channels.agentStart, { projectId: 'p1', cwd: link, harness: 'pi', title: 't', toolAccess: 'tools-read-only', permissions: { toolAccess: 'x' } });
    expect(manager.start).toHaveBeenCalledTimes(1);
    // Main names the level (full for a new session); nothing of the request reaches the manager but these fields.
    expect(manager.start.mock.calls[0]![0]).toEqual({ projectId: 'p1', harness: 'pi', root: dir, title: 't' });
  });
});

describe('agent:restart consent re-check in main', () => {
  it('refuses once the approval was removed, and starts in the resolved path while it stands', async () => {
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    restartMetaRoot = link;
    await recordConsent(store, 'claude', real);
    await call(Channels.agentRestart, { projectId: 'p1', agentId: 'a1' });
    expect(restarts).toEqual([{ harness: 'claude', root: real }]);
    settings = normalizeSettings({ ...settings, agentConsent: { claude: [], codex: [] } });
    const err = await call(Channels.agentRestart, { projectId: 'p1', agentId: 'a1' }).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(restarts).toHaveLength(1);
  });

  it('authorizes with the session\'s own harness: a Codex session with only Claude approved is refused', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    restartMetaRoot = dir;
    restartMetaHarness = 'codex';
    await recordConsent(store, 'claude', dir);
    const err = await call(Channels.agentRestart, { projectId: 'p1', agentId: 'a1' }).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(restarts).toHaveLength(0);
    await recordConsent(store, 'codex', dir);
    await call(Channels.agentRestart, { projectId: 'p1', agentId: 'a1' });
    expect(restarts).toEqual([{ harness: 'codex', root: dir }]);
  });
});

describe('agent:reload (a typed /restart): consent checked again in main, on the host main records', () => {
  it('refuses once the approval was removed, and restarts in the resolved path with the session\'s own harness', async () => {
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    restartMetaRoot = link;
    restartMetaHarness = 'codex';
    await recordConsent(store, 'claude', real);
    // Only another harness approved there: refused, nothing restarted.
    expect(isConsentRequired(await call(Channels.agentReload, { projectId: 'p1', agentId: 'a1' }).catch((e: unknown) => e))).toBe(true);
    expect(restarts).toEqual([]);
    await recordConsent(store, 'codex', real);
    await expect(call(Channels.agentReload, { projectId: 'p1', agentId: 'a1' })).resolves.toEqual({ resumed: true });
    expect(restarts).toEqual([{ harness: 'codex', root: real }]);
    expect(manager.reload.mock.calls[0]![0]).toEqual({ projectId: 'p1', agentId: 'a1' });
    settings = normalizeSettings({ ...settings, agentConsent: { claude: [], codex: [] } });
    expect(isConsentRequired(await call(Channels.agentReload, { projectId: 'p1', agentId: 'a1' }).catch((e: unknown) => e))).toBe(true);
    expect(restarts).toHaveLength(1);
  });
});

describe('agent:status-watch', () => {
  it('starts the feed for a local project and returns the snapshot', async () => {
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).resolves.toEqual({
      statuses: [{ agentId: 'a1', projectId: 'p1' }],
    });
    expect(manager.watchProject).toHaveBeenCalledWith('p1');
  });

  it('refuses a project with no live session before touching the manager, and a missing project id', async () => {
    manager.watchProject.mockClear();
    await expect(call(Channels.agentStatusWatch, { projectId: 'gone' })).rejects.toThrow(/no live session/);
    await expect(call(Channels.agentStatusWatch, {})).rejects.toThrow(/invalid projectId/);
    expect(manager.watchProject).not.toHaveBeenCalled();
  });
});

describe('a remote project (its host)', () => {
  const startRemote = (cwd: string): Promise<unknown> =>
    call(Channels.agentStart, { projectId: 'r1', cwd, harness: 'claude', title: 't' });

  it('is refused without a record for that host, and starts in the host path once approved', async () => {
    expect(isConsentRequired(await startRemote('/srv/app').catch((e: unknown) => e))).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
    await call(Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/app', projectId: 'r1' });
    expect(settings.agentConsent.claude).toEqual(['remote:me@host:22:/srv/app']);
    await expect(startRemote('/srv/app')).resolves.toEqual({ agentId: 'agent-1' });
    expect(starts.at(-1)).toMatchObject({ root: '/srv/app', harness: 'claude' });
  });

  it('never lets a host record approve the same path on this machine, or another host', async () => {
    await call(Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/app', projectId: 'r1' });
    // The same absolute path on this machine is a different directory.
    await expect(call(Channels.agentConsentCheck, { harness: 'claude', dir: '/srv/app', projectId: 'p1' })).resolves.toMatchObject({
      consented: false,
    });
    await expect(call(Channels.agentConsentCheck, { harness: 'claude', dir: '/srv/app', projectId: 'r1' })).resolves.toMatchObject({
      consented: true,
      path: '/srv/app',
    });
    // Another directory on the host asks on its own.
    await expect(call(Channels.agentConsentCheck, { harness: 'claude', dir: '/srv/other', projectId: 'r1' })).resolves.toMatchObject({
      consented: false,
    });
    // A directory the host does not have never consents.
    await expect(call(Channels.agentConsentCheck, { harness: 'claude', dir: '/srv/none', projectId: 'r1' })).resolves.toEqual({
      consented: false,
      path: null,
    });
  });

  it('lists host records as existing, and a restart is authorized in the host scope', async () => {
    await call(Channels.agentConsentRecord, { harness: 'claude', dir: '/srv/app', projectId: 'r1' });
    await expect(call(Channels.agentConsentList, {})).resolves.toEqual({
      entries: [{ harness: 'claude', path: 'remote:me@host:22:/srv/app', exists: true }],
    });
    restartMetaRoot = '/srv/app';
    await call(Channels.agentRestart, { projectId: 'r1', agentId: 'a1' });
    expect(restarts.at(-1)).toEqual({ harness: 'claude', root: '/srv/app' });
  });

  it('does not probe this machine for a host, and never waits for grok there unless asked for it', async () => {
    hostGrok.mockClear();
    const others = { claude: { available: true }, codex: { available: true }, pi: { available: true }, agy: { available: true } };
    await expect(call(Channels.agentAvailability, { projectId: 'r1' })).resolves.toEqual({
      availability: { ...others, grok: { available: false, reason: 'checking…', pending: true } },
    });
    expect(hostGrok).not.toHaveBeenCalled();
    await expect(call(Channels.agentAvailability, { projectId: 'r1', grok: true })).resolves.toEqual({
      availability: { ...others, grok: { available: false, reason: 'grok was not found on the host' } },
    });
    expect(hostGrok).toHaveBeenCalledWith('r1', undefined);
    hostGrok.mockResolvedValueOnce({ available: true });
    await expect(call(Channels.agentAvailability, { projectId: 'r1', grok: true })).resolves.toMatchObject({ availability: { grok: { available: true } } });
  });

  it('answers the harness status config for a live project and logs a notice once', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(call(Channels.agentHarnessStatus, { projectId: 'r1' })).resolves.toEqual({ config: null, notices: ['claude: unknown item "x" ignored'] });
    await call(Channels.agentHarnessStatus, { projectId: 'r1' });
    expect(manager.harnessStatus).toHaveBeenCalledWith('r1');
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
    await expect(call(Channels.agentHarnessStatus, {})).rejects.toThrow();
  });

  it("lists a host's earlier sessions through its helper, never from this machine's files, and consents to nothing", async () => {
    await expect(call(Channels.agentListSessions, { projectId: 'r1', harness: 'codex', cwd: '/srv/app' })).resolves.toEqual({
      sessions: [{ id: 'host-1', title: 'on the host', updatedAt: 5, fromCockpit: true }],
    });
    expect(manager.hostSessions).toHaveBeenCalledWith('r1', 'codex', '/srv/app', { archived: false });
    expect(manager.markCockpit).toHaveBeenCalledWith('r1', 'codex', [{ id: 'host-1', title: 'on the host', updatedAt: 5 }]);
    // A listing is a read: nothing local was read or probed, no harness started, no record written.
    expect(listed).toEqual([]);
    expect(manager.start).not.toHaveBeenCalled();
    expect(settings.agentConsent.codex ?? []).toEqual([]);
  });

  it("archives and deletes a host's session through its helper; main confirms a delete itself and refuses a held session", async () => {
    const req = { projectId: 'r1', harness: 'codex', cwd: '/srv/app', sessionId: 'thread-0001', archived: false };
    const listedThread = [{ id: 'thread-0001', title: 'the thread', updatedAt: 5 }];
    await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).resolves.toEqual({ ok: true });
    expect(manager.hostSessionAction).toHaveBeenCalledWith('r1', { harness: 'codex', cwd: '/srv/app', sessionId: 'thread-0001', action: 'archive', archived: false });
    expect(confirmSessionDelete).not.toHaveBeenCalled();
    // The delete is asked of the user by main, naming the session the host lists; a `confirmed` from the renderer counts for nothing.
    manager.hostSessions.mockResolvedValueOnce(listedThread);
    confirmSessionDelete.mockResolvedValueOnce(false);
    await expect(call(Channels.agentSessionAction, { ...req, action: 'delete', confirmed: true })).resolves.toEqual({ ok: true, cancelled: true });
    expect(confirmSessionDelete).toHaveBeenCalledWith('codex', listedThread[0], '/srv/app');
    expect(manager.hostSessionAction).toHaveBeenCalledTimes(1);
    manager.hostSessions.mockResolvedValueOnce(listedThread);
    await expect(call(Channels.agentSessionAction, { ...req, action: 'delete' })).resolves.toEqual({ ok: true });
    expect(manager.hostSessionAction).toHaveBeenCalledTimes(2);
    // Held by a broker of ANY project on the host, by a remembered agent of any project, or by a resume starting.
    manager.brokerSessions.mockResolvedValueOnce([{ harness: 'codex', sessionId: 'thread-0001' }]);
    await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).rejects.toThrow(/open in a tab/);
    heldSessions.mockReturnValueOnce([{ harness: 'codex', sessionId: 'thread-0001' }]);
    await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).rejects.toThrow(/open in a tab/);
    manager.resumeStarting.mockReturnValue(true);
    await expect(call(Channels.agentSessionAction, { ...req, action: 'archive' })).rejects.toThrow(/being resumed/);
    manager.resumeStarting.mockReturnValue(false);
    expect(manager.brokerSessions).toHaveBeenCalledWith('r1');
    expect(manager.hostSessionAction).toHaveBeenCalledTimes(2);
    expect(localActions).not.toHaveBeenCalled();
  });

  it("asks a delete with main's own native dialog: only its Delete button deletes, Cancel is the default and the dismiss", async () => {
    native.showMessageBox.mockClear();
    native.fromWebContents.mockClear();
    handlers.clear();
    const { confirmSessionDelete: _injected, ...production } = ipcDeps();
    const fallback = { id: 'main-window' };
    const sender = { id: 'sender-window' };
    registerAgentIpc({ ...production, getWindow: () => fallback as never });
    const thread = { id: 'thread-0001', title: 'Fix\u202e it\u061c\u2060\u2063\u00ad\n\u0007 now', updatedAt: 5 };
    const req = { projectId: 'r1', harness: 'codex', cwd: '/srv/app', sessionId: 'thread-0001', archived: false, action: 'delete' };
    const ask = (response: number, e: unknown = null) => {
      manager.hostSessions.mockResolvedValueOnce([thread]);
      native.showMessageBox.mockResolvedValueOnce({ response, checkboxChecked: false });
      return Promise.resolve().then(() => handlers.get(Channels.agentSessionAction)!(e, req));
    };
    // Cancel (response 0, also what a dismissed dialog answers: cancelId) and anything but the Delete button delete nothing.
    for (const response of [0, -1, 2]) await expect(ask(response)).resolves.toEqual({ ok: true, cancelled: true });
    expect(manager.hostSessionAction).not.toHaveBeenCalled();
    expect(localActions).not.toHaveBeenCalled();
    // A request with no window of its own: the dialog is the main window's.
    expect(native.showMessageBox.mock.calls[0]![0]).toBe(fallback);
    const options = native.showMessageBox.mock.calls[0]![1] as Electron.MessageBoxOptions;
    expect(options.buttons).toEqual(['Cancel', 'Delete permanently']);
    expect(options.defaultId).toBe(0);
    expect(options.cancelId).toBe(0);
    expect(options.buttons![options.cancelId!]).toBe('Cancel');
    // The title, with every control, bidi and invisible format character removed; the id and the directory named.
    expect(options.message).toBe('Delete "Fix it now" permanently?');
    expect(options.detail).toContain('Codex session thread-0001 in /srv/app.');
    expect(options.detail).toContain(MUX_STOPPED_CAVEAT);
    // Only the Delete button deletes, and the dialog is attached to the window the request came from.
    native.fromWebContents.mockReturnValueOnce(sender);
    await expect(ask(1, { sender: { id: 7 } })).resolves.toEqual({ ok: true });
    expect(native.fromWebContents).toHaveBeenLastCalledWith({ id: 7 });
    expect(native.showMessageBox.mock.calls.at(-1)![0]).toBe(sender);
    expect(manager.hostSessionAction).toHaveBeenCalledTimes(1);
    expect(manager.hostSessionAction).toHaveBeenCalledWith('r1', { harness: 'codex', cwd: '/srv/app', sessionId: 'thread-0001', action: 'delete', archived: false });
  });

  it('carries the stopped-daemon caveat only for tabs main did not read, and when that cannot be told', async () => {
    native.showMessageBox.mockClear();
    handlers.clear();
    const { confirmSessionDelete: _injected, ...production } = ipcDeps();
    registerAgentIpc(production);
    const thread = { id: 'thread-0001', title: 'T', updatedAt: 5 };
    const req = { projectId: 'r1', harness: 'codex', cwd: '/srv/app', sessionId: 'thread-0001', archived: false, action: 'delete' };
    const detail = async (): Promise<string> => {
      manager.hostSessions.mockResolvedValueOnce([thread]);
      native.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      await expect(call(Channels.agentSessionAction, req)).resolves.toEqual({ ok: true, cancelled: true });
      return (native.showMessageBox.mock.calls.at(-1)![0] as Electron.MessageBoxOptions).detail ?? '';
    };
    // Every terminal tab main reads (the daemon runs): only the standing line, for what main cannot see of a tab.
    terminalCaveats.mockResolvedValueOnce({ muxStopped: false });
    const none = await detail();
    expect(none).toContain(TERMINAL_STANDING_CAVEAT);
    expect(none).toMatch(/shell prompt.*new Codex window.*\/resume or \/clear/);
    expect(none).not.toContain(MUX_STOPPED_CAVEAT);
    terminalCaveats.mockResolvedValueOnce({ muxStopped: true });
    const stopped = await detail();
    expect(stopped).toContain(MUX_STOPPED_CAVEAT);
    expect(stopped).toMatch(/may still be running/);
    expect(stopped).toContain(TERMINAL_STANDING_CAVEAT);
    terminalCaveats.mockRejectedValueOnce(new Error('the daemon did not answer'));
    const unknown = await detail();
    expect(unknown).toContain(TERMINAL_STANDING_CAVEAT);
    expect(unknown).toContain(MUX_STOPPED_CAVEAT);
    expect(manager.hostSessionAction).not.toHaveBeenCalled();
  });

  describe("the harness windows of the session's host", () => {
    const thread = { id: 'thread-0001', title: 'T', updatedAt: 5, actions: ['archive', 'delete'] as Array<'archive' | 'delete'> };
    const req = { projectId: 'r1', harness: 'codex', cwd: '/srv/app', sessionId: 'thread-0001', archived: false, action: 'archive' };
    const held = [{ harness: 'codex', sessionId: 'thread-0001' }];
    const listed = async (): Promise<{ actions?: string[]; actionsUnavailable?: string }> => {
      manager.hostSessions.mockResolvedValueOnce([thread]);
      const res = (await call(Channels.agentListSessions, { projectId: 'r1', harness: 'codex', cwd: '/srv/app' })) as {
        sessions: Array<{ actions?: string[]; actionsUnavailable?: string }>;
      };
      return res.sessions[0]!;
    };

    it('a session one of them runs offers no action and every action on it is refused', async () => {
      hostTerminalSessions.mockResolvedValue(held);
      expect((await listed()).actions).toBeUndefined();
      for (const action of ['archive', 'unarchive', 'delete']) {
        await expect(call(Channels.agentSessionAction, { ...req, action })).rejects.toThrow(/open in a tab/);
      }
      expect(manager.hostSessionAction).not.toHaveBeenCalled();
      expect(hostTerminalSessions).toHaveBeenCalledWith('r1', undefined);
    });

    it('a grok window there neither holds a Codex session of the same id nor hides the Codex window beside it', async () => {
      const grok = { harness: 'grok', sessionId: 'thread-0001' };
      hostTerminalSessions.mockResolvedValue([grok]);
      expect((await listed()).actions).toEqual(['archive', 'delete']);
      await expect(call(Channels.agentSessionAction, req)).resolves.toEqual({ ok: true });
      hostTerminalSessions.mockResolvedValue([grok, ...held]);
      await expect(call(Channels.agentSessionAction, req)).rejects.toThrow(/open in a tab/);
      expect(manager.hostSessionAction).toHaveBeenCalledTimes(1);
    });

    it("this computer's daemon still counts for it too", async () => {
      terminalSessions.mockResolvedValueOnce(held);
      await expect(call(Channels.agentSessionAction, req)).rejects.toThrow(/open in a tab/);
      expect(manager.hostSessionAction).not.toHaveBeenCalled();
    });

    it('a host that cannot be read refuses every action, and the list says why', async () => {
      hostTerminalSessions.mockRejectedValue(new Error('the terminal tabs on me@host:22 could not be read: timed out'));
      const row = await listed();
      expect(row.actions).toBeUndefined();
      expect(row.actionsUnavailable).toMatch(/me@host:22 could not be read/);
      await expect(call(Channels.agentSessionAction, req)).rejects.toThrow(/me@host:22 could not be read.*nothing was changed/);
      expect(manager.hostSessionAction).not.toHaveBeenCalled();
    });

    it('a free session is acted on', async () => {
      expect((await listed()).actions).toEqual(['archive', 'delete']);
      await expect(call(Channels.agentSessionAction, req)).resolves.toEqual({ ok: true });
      expect(manager.hostSessionAction).toHaveBeenCalledTimes(1);
    });

    it('a session on this computer never asks a host', async () => {
      hostTerminalSessions.mockRejectedValue(new Error('no host'));
      await expect(
        call(Channels.agentSessionAction, { projectId: 'p1', harness: 'claude', cwd: base, sessionId: 'sess-00000009', action: 'archive', archived: false }),
      ).resolves.toEqual({ ok: true });
      expect(hostTerminalSessions).not.toHaveBeenCalled();
      expect(hostMuxStopped).not.toHaveBeenCalled();
    });

    it("the delete dialog says when the host's daemon is stopped or cannot be asked", async () => {
      native.showMessageBox.mockClear();
      handlers.clear();
      const { confirmSessionDelete: _injected, ...production } = ipcDeps();
      registerAgentIpc(production);
      const detail = async (): Promise<string> => {
        manager.hostSessions.mockResolvedValueOnce([thread]);
        native.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
        await expect(call(Channels.agentSessionAction, { ...req, action: 'delete' })).resolves.toEqual({ ok: true, cancelled: true });
        return (native.showMessageBox.mock.calls.at(-1)![0] as Electron.MessageBoxOptions).detail ?? '';
      };
      terminalCaveats.mockResolvedValue({ muxStopped: false });
      try {
        expect(await detail()).not.toContain(HOST_MUX_STOPPED_CAVEAT);
        hostMuxStopped.mockResolvedValueOnce(true);
        expect(await detail()).toContain(HOST_MUX_STOPPED_CAVEAT);
        hostMuxStopped.mockRejectedValueOnce(new Error('timed out'));
        expect(await detail()).toContain(HOST_MUX_STOPPED_CAVEAT);
        expect(hostMuxStopped).toHaveBeenCalledWith('r1', undefined);
      } finally {
        terminalCaveats.mockResolvedValue({ muxStopped: true });
      }
    });
  });

  it('refuses every action when the terminal windows cannot be read, and counts one of any project', async () => {
    const req = { projectId: 'p1', harness: 'claude', cwd: base, sessionId: 'sess-00000009', action: 'archive', archived: false };
    terminalSessions.mockRejectedValueOnce(new Error('mux daemon timed out'));
    await expect(call(Channels.agentSessionAction, req)).rejects.toThrow(/nothing was changed/);
    terminalSessions.mockResolvedValueOnce([{ harness: 'claude', sessionId: 'sess-00000009' }]);
    await expect(call(Channels.agentSessionAction, req)).rejects.toThrow(/open in a tab/);
    expect(localActions).not.toHaveBeenCalled();
    await expect(call(Channels.agentSessionAction, req)).resolves.toEqual({ ok: true });
    expect(terminalSessions).toHaveBeenCalledTimes(3);
  });

  it('lists this machine\'s sessions for a local project exactly as before', async () => {
    await expect(call(Channels.agentListSessions, { projectId: 'p1', harness: 'claude', cwd: base })).resolves.toEqual({
      sessions: [{ id: 'local-1', title: 'on this machine', updatedAt: 1, fromCockpit: true }],
    });
    expect(listed).toEqual([{ harness: 'claude', cwd: base }]);
    expect(manager.hostSessions).not.toHaveBeenCalled();
  });

  it("acts on this machine's session for a local project, never through a helper", async () => {
    await expect(
      call(Channels.agentSessionAction, { projectId: 'p1', harness: 'claude', cwd: base, sessionId: 'sess-0001', action: 'unarchive', archived: true }),
    ).resolves.toEqual({ ok: true });
    expect(localActions).toHaveBeenCalledWith('claude', base, 'sess-0001', 'unarchive', true);
    expect(manager.hostSessionAction).not.toHaveBeenCalled();
    await expect(
      call(Channels.agentSessionAction, { projectId: 'gone', harness: 'claude', cwd: base, sessionId: 'sess-0001', action: 'archive' }),
    ).rejects.toThrow(/no live session/);
  });
});

describe('connection gate and notification request', () => {
  it('status-watch and attach refuse a project that is no longer connected (a late call after detach)', async () => {
    manager.watchProject.mockClear();
    manager.attach.mockClear();
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).resolves.toMatchObject({ statuses: expect.any(Array) });
    await expect(call(Channels.agentAttach, { projectId: 'p1', agentId: 'a1' })).resolves.toEqual({ ok: true });
    connected.delete('p1');
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).rejects.toThrow(/not connected/);
    await expect(call(Channels.agentAttach, { projectId: 'p1', agentId: 'a1' })).rejects.toThrow(/not connected/);
    expect(manager.watchProject).toHaveBeenCalledTimes(1);
    expect(manager.attach).toHaveBeenCalledTimes(1);
    connected.add('p1');
  });

  it('notify-need validates explicit ids and forwards the text to the main notifier', async () => {
    notifier.show.mockClear();
    await expect(
      call(Channels.agentNotifyNeed, { projectId: 'p1', agentId: 'a1', title: 'Claude needs you', body: 'api · Alpha' }),
    ).resolves.toEqual({ shown: true });
    expect(notifier.show).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, { title: 'Claude needs you', body: 'api · Alpha' });
    await expect(call(Channels.agentNotifyNeed, { agentId: 'a1', title: 't' })).rejects.toThrow(/invalid projectId/);
    await expect(call(Channels.agentNotifyNeed, { projectId: 'p1', title: 't' })).rejects.toThrow(/invalid agentId/);
    await expect(call(Channels.agentNotifyNeed, { projectId: 'p1', agentId: 'a1' })).rejects.toThrow(/invalid title/);
    expect(notifier.show).toHaveBeenCalledTimes(1);
  });
});

describe('agent panes on the mux (main half of the pane binding)', () => {
  it('binds a pane after a consented start, with the caller\'s split target', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await recordConsent(store, 'claude', dir);
    await call(Channels.agentStart, { projectId: 'p1', cwd: dir, harness: 'claude', place: { paneId: 'pane-7', direction: 'vertical' } });
    expect(panes.bind).toHaveBeenCalledWith(
      { projectId: 'p1', agentId: 'agent-1' },
      { paneId: 'pane-7', direction: 'vertical' },
      // The resume facts main keeps for the pane: the RESOLVED directory, never the renderer's string.
      { harness: 'claude', cwd: dir, sessionId: null },
    );
  });

  it('keeps the resumed session id as the pane\'s resume fact, and forwards a later harness session id', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await recordConsent(store, 'codex', dir);
    await call(Channels.agentStart, { projectId: 'p1', cwd: dir, harness: 'codex', resume: 'thread-12345678' });
    expect(panes.bind).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1' }, undefined, {
      harness: 'codex',
      cwd: dir,
      sessionId: 'thread-12345678',
      // No conversation is claimed from the resume id alone (the pane layer carries it from the resumed facts).
    });
    sessionListener!({ projectId: 'p1', agentId: 'agent-1' }, 'thread-abcdefgh');
    expect(panes.noteSession).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1' }, 'thread-abcdefgh');
  });

  it('records a turn for the pane\'s resume path only once the session took it', async () => {
    panes.noteTurn.mockClear();
    await call(Channels.agentSend, { projectId: 'p1', agentId: 'agent-1', text: 'hi' });
    expect(panes.noteTurn).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1' });
    panes.noteTurn.mockClear();
    manager.send.mockResolvedValueOnce({ ok: false, error: 'busy' } as never);
    await expect(call(Channels.agentSend, { projectId: 'p1', agentId: 'agent-1', text: 'hi' })).rejects.toThrow('busy');
    expect(panes.noteTurn).not.toHaveBeenCalled();
  });

  it('a refused (pre-consent) start has no host and so no pane', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    expect(isConsentRequired(await start(dir).catch((e: unknown) => e))).toBe(true);
    expect(panes.bind).not.toHaveBeenCalled();
  });

  it('rejects a malformed place before starting anything', async () => {
    const dir = join(base, 'proj');
    mkdirSync(dir);
    await recordConsent(store, 'claude', dir);
    for (const place of [
      { paneId: '' },
      [],
      { paneId: 'pane 7' },
      { paneId: 'pane-7\n' },
      { paneId: 'p'.repeat(129) },
      { paneId: 'pane-7', direction: 'diagonal' },
      { paneId: 'pane-7', sessionId: 'other' },
    ]) {
      await expect(call(Channels.agentStart, { projectId: 'p1', cwd: dir, harness: 'claude', place })).rejects.toThrow(/invalid place/);
    }
    expect(manager.start).not.toHaveBeenCalled();
  });

  it('closes through the panes seam, so the session stops before its pane goes', async () => {
    await call(Channels.agentClose, { projectId: 'p1', agentId: 'agent-1' });
    expect(panes.close).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1' });
  });

  it('reconciles after the status watch and on request', async () => {
    await call(Channels.agentStatusWatch, { projectId: 'p1' });
    expect(panes.reconcile).toHaveBeenCalledWith('p1');
    await expect(call(Channels.agentPanesReconcile, { projectId: 'p1' })).resolves.toMatchObject({ supported: true });
  });

  it('a failing reconcile after the status watch is handled (never an unhandled rejection) and rejects on request', async () => {
    const failed = Promise.reject(new Error('daemon busy'));
    const handled = vi.spyOn(failed, 'catch');
    panes.reconcile.mockReturnValueOnce(failed as never);
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).resolves.toMatchObject({ statuses: expect.any(Array) });
    expect(handled).toHaveBeenCalled();
    await failed.catch(() => undefined);
    panes.reconcile.mockRejectedValueOnce(new Error('daemon busy'));
    await expect(call(Channels.agentPanesReconcile, { projectId: 'p1' })).rejects.toThrow('daemon busy');
  });
});

describe('remembered sessions are started again in the background: nothing waits for the pass', () => {
  /** A pass that never settles on its own: what is answered meanwhile is what the user sees at once. */
  const hold = (): (() => void) => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    restorer.restore.mockImplementation(async () => {
      order.push('restore');
      await gate;
    });
    return release;
  };
  afterEach(() => {
    restorer.restore.mockImplementation(async () => {
      order.push('restore');
    });
  });

  it("agent:list answers at once with the helper's sessions and the remembered tabs, the restore started first", async () => {
    const release = hold();
    manager.listed.mockImplementationOnce(async () => {
      order.push('list');
      return [{ agentId: 'a1' }];
    });
    await expect(call(Channels.agentList, { projectId: 'p1' })).resolves.toEqual({
      hosts: [{ agentId: 'a1' }, { agentId: 'remembered' }],
    });
    // Answered while the pass is still running: it was asked for (so its sessions are restoring), not awaited.
    expect(order).toEqual(['restore', 'list']);
    expect(restorer.restore).toHaveBeenCalledWith('p1');
    expect(restorer.tabs).toHaveBeenCalledWith('p1', [{ agentId: 'a1' }]);
    release();
  });

  it('agent:list rejects only when the helper cannot list, never for a failed pass, and never for a project that is not live', async () => {
    restorer.restore.mockRejectedValueOnce(new Error('helper unavailable'));
    await expect(call(Channels.agentList, { projectId: 'p1' })).resolves.toMatchObject({ hosts: expect.any(Array) });
    manager.listed.mockRejectedValueOnce(new Error('the project is not connected'));
    await expect(call(Channels.agentList, { projectId: 'p1' })).rejects.toThrow('not connected');
    restorer.restore.mockClear();
    await expect(call(Channels.agentList, { projectId: 'gone' })).rejects.toThrow(/no live session/);
    expect(restorer.restore).not.toHaveBeenCalled();
  });

  it('the status watch and the pane reconcile start the restore and answer without waiting for it', async () => {
    const release = hold();
    manager.watchProject.mockImplementationOnce(async (projectId: string) => {
      order.push('watch');
      return [{ agentId: 'a1', projectId }];
    });
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).resolves.toMatchObject({ statuses: expect.any(Array) });
    expect(order).toEqual(['restore', 'watch']);

    order.length = 0;
    panes.reconcile.mockImplementationOnce(async (projectId: string) => {
      order.push('reconcile');
      return { projectId, supported: true, canCreate: false, panes: [], created: [] };
    });
    await expect(call(Channels.agentPanesReconcile, { projectId: 'p1' })).resolves.toMatchObject({ supported: true });
    expect(order).toEqual(['restore', 'reconcile']);
    release();

    restorer.restore.mockRejectedValue(new Error('helper unavailable'));
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).resolves.toMatchObject({ statuses: expect.any(Array) });
    await expect(call(Channels.agentPanesReconcile, { projectId: 'p1' })).resolves.toMatchObject({ supported: true });
  });

  it('a project that is not connected is restored by neither', async () => {
    connected.delete('p1');
    await expect(call(Channels.agentStatusWatch, { projectId: 'p1' })).rejects.toThrow(/not connected/);
    await expect(call(Channels.agentPanesReconcile, { projectId: 'p1' })).rejects.toThrow(/not connected/);
    expect(restorer.restore).not.toHaveBeenCalled();
    connected.add('p1');
  });
});

describe('agent:set-setting for a dangerous permission mode', () => {
  const set = (setting: string, value: string, confirmed?: boolean): Promise<unknown> =>
    call(Channels.agentSetSetting, { projectId: 'p1', agentId: 'a1', setting, value, ...(confirmed === undefined ? {} : { confirmed }) });
  beforeEach(() => {
    manager.setSetting.mockClear();
    snapshotCwd = join(base, 'proj');
    mkdirSync(snapshotCwd);
  });

  it('passes a safe mode through without a confirm', async () => {
    await set('permissionMode', 'acceptEdits');
    await set('effort', 'high');
    // Codex presets and custom values with no dangerous part.
    await set('permissions', 'ask');
    await set('permissions', 'read-only');
    await set('permissions', 'custom:untrusted:read-only:user');
    expect(manager.setSetting).toHaveBeenCalledTimes(5);
  });

  it.each([
    ['permissionMode', 'bypassPermissions'],
    ['permissions', 'full-access'],
    ['permissions', 'auto-review'],
    // A custom value with any part that takes the user out of approvals or the sandbox away.
    ['permissions', 'custom:never:workspace-write:user'],
    ['permissions', 'custom:on-request:danger-full-access:user'],
    ['permissions', 'custom:untrusted:read-only:auto_review'],
    // A value that is neither a preset nor a valid custom value is held to the same gate.
    ['permissions', 'custom:on-request:workspace-write:guardian_subagent'],
    ['permissions', 'bogus'],
  ])('refuses %s=%s without an explicit confirm', async (setting, value) => {
    await expect(set(setting, value)).rejects.toThrow(/explicit confirmation/);
    await expect(set(setting, value, false)).rejects.toThrow(/explicit confirmation/);
    expect(manager.setSetting).not.toHaveBeenCalled();
  });

  it('refuses a confirmed one in a directory the user has not approved', async () => {
    const err = await set('permissionMode', 'bypassPermissions', true).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(manager.setSetting).not.toHaveBeenCalled();
  });

  it('applies a confirmed one in an approved directory', async () => {
    await recordConsent(store, 'claude', snapshotCwd, LOCAL_SCOPE);
    await set('permissionMode', 'bypassPermissions', true);
    expect(manager.setSetting).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'permissionMode', 'bypassPermissions');
  });

  it('the Codex Auto-review preset needs the confirm and the Codex consent for the directory', async () => {
    manager.snapshot.mockReturnValue({ harness: 'codex', cwd: snapshotCwd });
    try {
      expect(isConsentRequired(await set('permissions', 'auto-review', true).catch((e: unknown) => e))).toBe(true);
      expect(manager.setSetting).not.toHaveBeenCalled();
      await recordConsent(store, 'codex', snapshotCwd, LOCAL_SCOPE);
      await set('permissions', 'auto-review', true);
      expect(manager.setSetting).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'permissions', 'auto-review');
    } finally {
      manager.snapshot.mockReturnValue({ harness: 'claude', cwd: snapshotCwd });
    }
  });
});

describe("agent:shell (the user's own !command)", () => {
  const run = (req: Record<string, unknown>): Promise<unknown> => call(Channels.agentShell, { projectId: 'p1', agentId: 'a1', ...req });
  beforeEach(() => {
    manager.shell.mockClear();
    snapshotCwd = join(base, 'proj');
    mkdirSync(snapshotCwd);
    manager.snapshot.mockReturnValue({ harness: 'codex', cwd: snapshotCwd });
  });
  afterEach(() => {
    manager.snapshot.mockReturnValue({ harness: 'claude', cwd: snapshotCwd });
  });

  it('refuses a command without the explicit confirm', async () => {
    await recordConsent(store, 'codex', snapshotCwd, LOCAL_SCOPE);
    await expect(run({ command: 'ls' })).rejects.toThrow(/explicit confirmation/);
    await expect(run({ command: 'ls', confirmed: false })).rejects.toThrow(/explicit confirmation/);
    await expect(run({ command: 'ls', confirmed: 'true' })).rejects.toThrow(/explicit confirmation/);
    expect(manager.shell).not.toHaveBeenCalled();
  });

  it.each([
    ['no command', {}],
    ['an empty one', { command: '  ' }],
    ['two lines', { command: 'ls\nrm -rf x' }],
    ['a control character', { command: 'echo \u001b[2J' }],
    ['an invisible character', { command: 'rm\u200b -rf x' }],
    ['a long one', { command: 'x'.repeat(4097) }],
    ['a non-string', { command: ['ls'] }],
    ['a non-boolean exclude', { command: 'ls', excludeFromContext: 'yes' }],
  ])('refuses %s, confirmed or not', async (_name, req) => {
    await recordConsent(store, 'codex', snapshotCwd, LOCAL_SCOPE);
    await expect(run({ ...req, confirmed: true })).rejects.toThrow();
    expect(manager.shell).not.toHaveBeenCalled();
  });

  it('refuses a confirmed one in a directory the user has not approved for the harness', async () => {
    await recordConsent(store, 'claude', snapshotCwd, LOCAL_SCOPE);
    const err = await run({ command: 'ls', confirmed: true }).catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true);
    expect(manager.shell).not.toHaveBeenCalled();
  });

  it('refuses for a session that is not attached or a project that is gone', async () => {
    manager.snapshot.mockReturnValueOnce(null);
    await expect(run({ command: 'ls', confirmed: true })).rejects.toThrow(/not attached/);
    await expect(call(Channels.agentShell, { projectId: 'gone', agentId: 'a1', command: 'ls', confirmed: true })).rejects.toThrow(/no live session/);
    expect(manager.shell).not.toHaveBeenCalled();
  });

  it('runs a confirmed one in an approved directory, trimmed, and turns a refusal into a rejection', async () => {
    await recordConsent(store, 'codex', snapshotCwd, LOCAL_SCOPE);
    await expect(run({ command: '  git status ', confirmed: true })).resolves.toEqual({});
    expect(manager.shell).toHaveBeenLastCalledWith({ projectId: 'p1', agentId: 'a1' }, 'git status', false);
    await run({ command: 'ls', excludeFromContext: true, confirmed: true });
    expect(manager.shell).toHaveBeenLastCalledWith({ projectId: 'p1', agentId: 'a1' }, 'ls', true);
    await expect(run({ command: 'busy', confirmed: true })).rejects.toThrow(/turn is running/);
  });
});

describe("agent:set-setting for a Pi session's tool level", () => {
  const set = (value: string, confirmed?: boolean): Promise<unknown> =>
    call(Channels.agentSetSetting, { projectId: 'p1', agentId: 'a1', setting: 'toolAccess', value, ...(confirmed === undefined ? {} : { confirmed }) });
  beforeEach(() => {
    manager.setToolAccess.mockClear();
    manager.setSetting.mockClear();
    toolAccessRoots.length = 0;
    snapshotCwd = join(base, 'proj');
    mkdirSync(snapshotCwd);
    manager.snapshot.mockReturnValue({ harness: 'pi', cwd: snapshotCwd });
  });
  afterEach(() => manager.snapshot.mockReturnValue({ harness: 'claude', cwd: snapshotCwd }));

  it('full access needs the confirm and the Pi approval; it is a restart through the manager, never a plain setting', async () => {
    await expect(set('tools-configured')).rejects.toThrow(/explicit confirmation/);
    expect(isConsentRequired(await set('tools-configured', true).catch((e: unknown) => e))).toBe(true);
    expect(manager.setToolAccess).not.toHaveBeenCalled();
    await recordConsent(store, 'pi', snapshotCwd, LOCAL_SCOPE);
    await set('tools-configured', true);
    expect(manager.setToolAccess).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'tools-configured', expect.any(Function));
    expect(manager.setSetting).not.toHaveBeenCalled();
  });

  it('read-only needs no confirm, and the restart still checks the directory again', async () => {
    const err = await set('tools-read-only').catch((e: unknown) => e);
    expect(isConsentRequired(err)).toBe(true); // the authorizer refused: the approval was withdrawn
    await recordConsent(store, 'pi', snapshotCwd, LOCAL_SCOPE);
    await set('tools-read-only');
    expect(toolAccessRoots).toEqual([snapshotCwd]);
    expect(manager.setSetting).not.toHaveBeenCalled();
  });
});

describe("agent:set-setting for an agy session's level (AT13, AT28)", () => {
  const set = (value: string, confirmed?: boolean): Promise<unknown> =>
    call(Channels.agentSetSetting, { projectId: 'p1', agentId: 'a1', setting: 'agyLevel', value, ...(confirmed === undefined ? {} : { confirmed }) });
  beforeEach(() => {
    manager.setAgyLevel.mockClear();
    manager.setSetting.mockClear();
    toolAccessRoots.length = 0;
    snapshotCwd = join(base, 'proj');
    mkdirSync(snapshotCwd);
    manager.snapshot.mockReturnValue({ harness: 'agy', cwd: snapshotCwd });
  });
  afterEach(() => manager.snapshot.mockReturnValue({ harness: 'claude', cwd: snapshotCwd }));

  it('Skip permissions needs the confirm and the agy approval; it goes to the manager with the consent check, never a plain setting', async () => {
    await expect(set('skip-permissions')).rejects.toThrow(/explicit confirmation/);
    await expect(set('skip-permissions', false)).rejects.toThrow(/explicit confirmation/);
    await recordConsent(store, 'claude', snapshotCwd, LOCAL_SCOPE);
    expect(isConsentRequired(await set('skip-permissions', true).catch((e: unknown) => e))).toBe(true);
    expect(manager.setAgyLevel).not.toHaveBeenCalled();
    await recordConsent(store, 'agy', snapshotCwd, LOCAL_SCOPE);
    await set('skip-permissions', true);
    expect(manager.setAgyLevel).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'skip-permissions', expect.any(Function));
    expect(toolAccessRoots).toEqual([snapshotCwd]);
    expect(manager.setSetting).not.toHaveBeenCalled();
  });

  it('an unknown value is held to the dangerous gate; Auto is a mode like the others (no confirm)', async () => {
    for (const v of ['bypassPermissions', 'everything']) await expect(set(v)).rejects.toThrow(/explicit confirmation/);
    expect(manager.setAgyLevel).not.toHaveBeenCalled();
    await recordConsent(store, 'agy', snapshotCwd, LOCAL_SCOPE);
    await set('auto');
    expect(manager.setAgyLevel).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'auto', expect.any(Function));
  });

  it('a mode needs no confirm; the manager still gets the consent check for a restart out of Skip permissions', async () => {
    // The stand-in manager always restarts (as from Skip permissions): its authorizer refuses an unapproved directory.
    expect(isConsentRequired(await set('plan').catch((e: unknown) => e))).toBe(true);
    expect(manager.setAgyLevel).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'plan', expect.any(Function));
    await recordConsent(store, 'agy', snapshotCwd, LOCAL_SCOPE);
    await set('plan');
    expect(toolAccessRoots).toEqual([snapshotCwd]);
    expect(manager.setSetting).not.toHaveBeenCalled();
  });
});

describe('agent:start for agy consent (AT12)', () => {
  it('refuses an unconsented directory, and one approved only for another harness; starts in the resolved path once approved', async () => {
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    expect(isConsentRequired(await start(link, 'agy').catch((e: unknown) => e))).toBe(true);
    await recordConsent(store, 'claude', real);
    await recordConsent(store, 'pi', real);
    expect(isConsentRequired(await start(link, 'agy').catch((e: unknown) => e))).toBe(true);
    expect(manager.start).not.toHaveBeenCalled();
    await recordConsent(store, 'agy', real);
    await start(link, 'agy');
    expect(starts).toEqual([expect.objectContaining({ root: real, harness: 'agy' })]);
  });
});

describe('the one-time notice of the converted permission defaults', () => {
  it('hands out what main holds and forgets it on dismiss; with nothing wired there is no notice', async () => {
    await expect(call(Channels.agentPermissionDefaultsNotice, {})).resolves.toEqual({ notice: null });
    await expect(call(Channels.agentPermissionDefaultsNoticeDismiss, {})).resolves.toEqual({ ok: true });
    const notice = { converted: ['claude' as const], backup: 'config.json.pre-auto-default.bak', folder: '/profile' };
    let held: typeof notice | null = notice;
    handlers.clear();
    registerAgentIpc({ ...ipcDeps(), defaultsNotice: { take: () => held, dismiss: () => void (held = null) } });
    await expect(call(Channels.agentPermissionDefaultsNotice, {})).resolves.toEqual({ notice });
    await expect(call(Channels.agentPermissionDefaultsNoticeDismiss, {})).resolves.toEqual({ ok: true });
    await expect(call(Channels.agentPermissionDefaultsNotice, {})).resolves.toEqual({ notice: null });
  });
});

describe('agent:set-permission-defaults', () => {
  const safe = {
    claude: { permissionMode: 'auto' },
    codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
    agy: { agyLevel: 'default' },
  };
  const set = (permissions: unknown, confirmed?: boolean): Promise<unknown> =>
    call(Channels.agentSetPermissionDefaults, { permissions, ...(confirmed === undefined ? {} : { confirmed }) });

  it('saves a safe default without a confirm and refuses an invalid one', async () => {
    expect(await set(safe)).toMatchObject({ settings: { agentPermissions: safe } });
    await expect(set({ ...safe, codex: { approvalPolicy: 'on-failure', sandbox: 'workspace-write' } })).rejects.toThrow(/invalid/);
    expect(settings.agentPermissions).toEqual(safe);
  });

  it('refuses a new dangerous default without the confirm, saving nothing, and saves it with one', async () => {
    const danger = { ...safe, codex: { approvalPolicy: 'never', sandbox: 'danger-full-access' } };
    await expect(set(danger)).rejects.toThrow(/explicit confirmation/);
    await expect(set(danger, false)).rejects.toThrow(/explicit confirmation/);
    expect(settings.agentPermissions).toEqual(DEFAULT_SETTINGS.agentPermissions);
    await set(danger, true);
    expect(settings.agentPermissions).toEqual(danger);
    // A change to another field keeps the confirmed value without asking again.
    await set({ ...danger, claude: { permissionMode: 'plan' } });
    expect(settings.agentPermissions.claude.permissionMode).toBe('plan');
    // Back to safe and then dangerous again asks again.
    await set(safe);
    await expect(set(danger)).rejects.toThrow(/explicit confirmation/);
  });

  it('an Auto-review Codex default (reviewer auto_review) needs the confirm too, and is saved with its reviewer', async () => {
    await set(safe);
    const autoReview = { ...safe, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write', approvalsReviewer: 'auto_review' } };
    await expect(set(autoReview)).rejects.toThrow(/explicit confirmation/);
    expect(settings.agentPermissions).toEqual(safe);
    await set(autoReview, true);
    expect(settings.agentPermissions).toEqual(autoReview);
    await expect(set({ ...safe, codex: { ...safe.codex, approvalsReviewer: 'guardian_subagent' } }, true)).rejects.toThrow(/invalid/);
    expect(settings.agentPermissions).toEqual(autoReview);
  });

  it('the shipped default (Codex Auto-review) is in force with no confirm; other changes on a fresh profile ask for none; going back to it from Ask asks', async () => {
    const shipped = DEFAULT_SETTINGS.agentPermissions;
    expect(shipped.codex.approvalsReviewer).toBe('auto_review');
    settings = { ...settings, agentPermissions: shipped };
    // A fresh profile: a change that keeps the shipped Auto-review is not a new dangerous value.
    await set({ ...shipped, claude: { permissionMode: 'plan' } });
    expect(settings.agentPermissions).toEqual({ ...shipped, claude: { permissionMode: 'plan' } });
    await set(shipped);
    expect(settings.agentPermissions).toEqual(shipped);
    // The user moves to Ask (no confirm), then back to the shipped default (the row's Reset): a user-chosen change
    // to a dangerous value, which needs the confirm like any other.
    const ask = { claude: { permissionMode: 'default' }, codex: { approvalPolicy: 'on-request', sandbox: 'workspace-write' }, agy: { agyLevel: 'default' } };
    await set(ask);
    expect(settings.agentPermissions).toEqual(ask);
    await expect(set(shipped)).rejects.toThrow(/explicit confirmation/);
    expect(settings.agentPermissions).toEqual(ask);
    await set(shipped, true);
    expect(settings.agentPermissions).toEqual(shipped);
  });

  it('an agy Skip permissions default needs the confirm and is reported newly dangerous; Auto is a default with no confirm (AT28)', async () => {
    await set(safe);
    const skip = { ...safe, agy: { agyLevel: 'skip-permissions' } };
    await expect(set(skip)).rejects.toThrow(/explicit confirmation/);
    expect(settings.agentPermissions).toEqual(safe);
    await set(skip, true);
    expect(settings.agentPermissions).toEqual(skip);
    // Kept, without asking again, while another field changes; Accept edits or Plan need no confirm.
    await set({ ...skip, claude: { permissionMode: 'plan' } });
    expect(settings.agentPermissions.agy.agyLevel).toBe('skip-permissions');
    await set({ ...safe, agy: { agyLevel: 'accept-edits' } });
    expect(settings.agentPermissions.agy.agyLevel).toBe('accept-edits');
    await set({ ...safe, agy: { agyLevel: 'auto' } });
    expect(settings.agentPermissions.agy.agyLevel).toBe('auto');
    await expect(set({ ...safe, agy: { agyLevel: 'yolo' } }, true)).rejects.toThrow(/invalid/);
    expect(settings.agentPermissions.agy.agyLevel).toBe('auto');
  });
});

describe('agent:queue-send-all-now', () => {
  it('passes the explicit pane to the manager and resolves with how many went; an older host is refused, never a silent success', async () => {
    manager.sendAllQueuedNow.mockClear();
    await expect(call(Channels.agentQueueSendAllNow, { projectId: 'p1', agentId: 'a1' })).resolves.toEqual({ sent: 3 });
    expect(manager.sendAllQueuedNow).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' });
    await expect(call(Channels.agentQueueSendAllNow, { projectId: 'p1', agentId: 'old' })).rejects.toThrow('invalid command');
    // A reply without the count (it cannot come from this build's host) reads as none sent.
    await expect(call(Channels.agentQueueSendAllNow, { projectId: 'p1', agentId: 'other' })).resolves.toEqual({ sent: 0 });
  });
});

describe('agent:queue-cancel', () => {
  it('passes the explicit pane and queued id to the manager and resolves with the full text taken back', async () => {
    manager.cancelQueued.mockClear();
    await expect(call(Channels.agentQueueCancel, { projectId: 'p1', agentId: 'a1', queueId: 'q1' })).resolves.toEqual({
      text: 'the full text',
    });
    expect(manager.cancelQueued).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'q1');
  });

  it("rejects with the session's refusal, and refuses a request without a queued id", async () => {
    await expect(call(Channels.agentQueueCancel, { projectId: 'p1', agentId: 'a1', queueId: 'q2' })).rejects.toThrow(
      'That message was already sent',
    );
    manager.cancelQueued.mockClear();
    await expect(call(Channels.agentQueueCancel, { projectId: 'p1', agentId: 'a1' })).rejects.toThrow(/invalid queueId/);
    expect(manager.cancelQueued).not.toHaveBeenCalled();
  });
});

describe('agent:compact and agent:goal', () => {
  const ref = { projectId: 'p1', agentId: 'a1' };

  it('forwards a goal action with its objective only for set, and answers with the note', async () => {
    await expect(call(Channels.agentGoal, { ...ref, action: 'set', objective: 'ship it' })).resolves.toEqual({ note: 'goal set' });
    expect(manager.goal).toHaveBeenLastCalledWith(ref, 'set', 'ship it');
    await expect(call(Channels.agentGoal, { ...ref, action: 'clear', objective: 'ignored' })).resolves.toEqual({ note: 'goal clear' });
    expect(manager.goal).toHaveBeenLastCalledWith(ref, 'clear');
    await expect(call(Channels.agentGoal, { ...ref, action: 'resume', objective: 'ignored' })).resolves.toEqual({ note: 'goal resume' });
    expect(manager.goal).toHaveBeenLastCalledWith(ref, 'resume');
    await expect(call(Channels.agentGoal, { ...ref, action: 'pause' })).rejects.toThrow('invalid goal action');
    await expect(call(Channels.agentGoal, { ...ref, action: 'set' })).rejects.toThrow('invalid objective');
    expect(manager.goal).toHaveBeenCalledTimes(3);
  });

  it("turns the session's refusal of a compact into a rejection", async () => {
    await expect(call(Channels.agentCompact, ref)).rejects.toThrow('A turn is running: compact when it has ended');
    expect(manager.compact).toHaveBeenCalledWith(ref);
  });

  it('forwards compact instructions, trimmed, and refuses ones that are not text', async () => {
    await expect(call(Channels.agentCompact, { ...ref, instructions: '  keep the plan ' })).rejects.toThrow();
    expect(manager.compact).toHaveBeenLastCalledWith(ref, 'keep the plan');
    await expect(call(Channels.agentCompact, { ...ref, instructions: 3 })).rejects.toThrow('invalid instructions');
    await expect(call(Channels.agentCompact, { ...ref, instructions: 'x'.repeat(AGENT_TEXT_LIMIT + 1) })).rejects.toThrow('invalid instructions');
    expect(manager.compact).toHaveBeenCalledTimes(2);
  });
});

describe('images in a prompt (gap 24)', () => {
  const image = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', name: 'shot.png' };

  it('checks the images again in main and passes them to the session, never the renderer\'s thumbnail', async () => {
    manager.send.mockClear();
    await call(Channels.agentSend, { projectId: 'p1', agentId: 'agent-1', text: 'look', images: [{ ...image, thumbnail: 'data:image/png;base64,AAAA' }] });
    expect(manager.send).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1' }, 'look', [image]);
    manager.send.mockClear();
    await call(Channels.agentSend, { projectId: 'p1', agentId: 'agent-1', text: 'plain' });
    expect(manager.send).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-1' }, 'plain');
  });

  it('refuses images whose bytes are not an image before anything is sent', async () => {
    manager.send.mockClear();
    const key = Buffer.from('-----BEGIN OPENSSH PRIVATE KEY-----').toString('base64');
    await expect(
      call(Channels.agentSend, { projectId: 'p1', agentId: 'agent-1', text: 'look', images: [{ mimeType: 'image/png', data: key }] }),
    ).rejects.toThrow(/not the type it claims|not a PNG/);
    await expect(call(Channels.agentSend, { projectId: 'p1', agentId: 'agent-1', text: 'look', images: 'x' })).rejects.toThrow('invalid images');
    expect(manager.send).not.toHaveBeenCalled();
  });

  it('gives a queued message\'s images back with its text', async () => {
    manager.cancelQueued.mockResolvedValueOnce({ ok: true, text: 'with a picture', images: [image] } as never);
    await expect(call(Channels.agentQueueCancel, { projectId: 'p1', agentId: 'a1', queueId: 'q1' })).resolves.toEqual({ text: 'with a picture', images: [image] });
  });

  it('registers the picker channel', () => {
    expect(handlers.has(Channels.agentPickImages)).toBe(true);
  });
});

describe('agent:fork and agent:subagent-stop', () => {
  const ref = { projectId: 'p1', agentId: 'a1' };

  it('forks under the source directory\'s consent, resolved, and gives the new tab its own pane', async () => {
    forks.length = 0;
    forkHarness = 'claude';
    const real = join(base, 'real');
    mkdirSync(real);
    const link = join(base, 'link');
    symlinkSync(real, link);
    snapshotCwd = link;
    // No approval: refused before anything starts.
    expect(isConsentRequired(await call(Channels.agentFork, { ...ref, title: 'fix' }).catch((e: unknown) => e))).toBe(true);
    expect(panes.bind).not.toHaveBeenCalled();
    await recordConsent(store, 'claude', real);
    await expect(call(Channels.agentFork, { ...ref, title: '  fix   login ' })).resolves.toEqual({
      agentId: 'agent-fork',
      harness: 'claude',
      cwd: real,
      title: 'fix login (fork)',
    });
    expect(forks.at(-1)).toEqual({ title: 'fix login (fork)', root: real });
    expect(panes.bind).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-fork' }, undefined, { harness: 'claude', cwd: real, sessionId: null });
    // The consent is the source harness's own: Codex is refused with only Claude approved.
    forkHarness = 'codex';
    expect(isConsentRequired(await call(Channels.agentFork, ref).catch((e: unknown) => e))).toBe(true);
    // A project that is not live is refused before the manager is asked.
    await expect(call(Channels.agentFork, { projectId: 'gone', agentId: 'a1' })).rejects.toThrow(/no live session/);
    expect(manager.fork).toHaveBeenCalledTimes(3);
  });

  it('names a fork without a title after its harness', async () => {
    forkHarness = 'claude';
    const dir = join(base, 'p');
    mkdirSync(dir);
    snapshotCwd = dir;
    await recordConsent(store, 'claude', dir);
    await expect(call(Channels.agentFork, ref)).resolves.toMatchObject({ title: 'Claude (fork)' });
  });

  it('stops one subagent by its item id, and turns a refusal into a rejection', async () => {
    await expect(call(Channels.agentSubagentStop, { ...ref, itemId: 'a' })).resolves.toEqual({});
    expect(manager.stopSubagent).toHaveBeenLastCalledWith(ref, 'a');
    await expect(call(Channels.agentSubagentStop, { ...ref, itemId: 'b' })).rejects.toThrow('Could not stop the subagent: gone');
    await expect(call(Channels.agentSubagentStop, ref)).rejects.toThrow(/itemId/);
    expect(manager.stopSubagent).toHaveBeenCalledTimes(2);
  });

  it('stops background work and withdraws a Send now by the pane it names, and nothing without a pane or a row id (GT46)', async () => {
    await expect(call(Channels.agentTaskStop, { ...ref, itemId: 'a' })).resolves.toEqual({});
    await expect(call(Channels.agentBackgroundStop, ref)).resolves.toEqual({});
    await expect(call(Channels.agentSendNowWithdraw, { ...ref, sendId: 's' })).resolves.toEqual({});
    expect(manager.stopBackgroundTask).toHaveBeenLastCalledWith(ref, 'a');
    expect(manager.stopBackground).toHaveBeenLastCalledWith(ref);
    expect(manager.withdrawSendNow).toHaveBeenLastCalledWith(ref, 's');
    await expect(call(Channels.agentTaskStop, { ...ref, itemId: 'b' })).rejects.toThrow('Could not stop the background command: gone');
    await expect(call(Channels.agentSendNowWithdraw, { ...ref, sendId: 'z' })).rejects.toThrow('Could not withdraw the message: read');
    for (const [channel, extra] of [
      [Channels.agentTaskStop, { itemId: 'a' }],
      [Channels.agentBackgroundStop, {}],
      [Channels.agentSendNowWithdraw, { sendId: 's' }],
    ] as const) {
      await expect(call(channel, { agentId: 'a1', ...extra })).rejects.toThrow(/projectId/);
      await expect(call(channel, { projectId: 'p1', ...extra })).rejects.toThrow(/agentId/);
    }
    await expect(call(Channels.agentTaskStop, ref)).rejects.toThrow(/itemId/);
    await expect(call(Channels.agentSendNowWithdraw, ref)).rejects.toThrow(/sendId/);
    expect(manager.stopBackgroundTask).toHaveBeenCalledTimes(2);
    expect(manager.stopBackground).toHaveBeenCalledTimes(1);
    expect(manager.withdrawSendNow).toHaveBeenCalledTimes(2);
  });

  it('searches the session for an @ mention and passes on only paths inside it; a refusal rejects', async () => {
    await expect(call(Channels.agentFiles, { ...ref, query: 'a' })).resolves.toEqual({ files: [{ path: 'src/a.ts', dir: false }], truncated: true });
    expect(manager.searchFiles).toHaveBeenLastCalledWith(ref, 'a');
    await expect(call(Channels.agentFiles, { ...ref, query: 'no' })).rejects.toThrow('cannot search its files');
    await expect(call(Channels.agentFiles, { ...ref, query: 'a'.repeat(201) })).rejects.toThrow(/invalid query/);
    await expect(call(Channels.agentFiles, ref)).rejects.toThrow(/invalid query/);
    expect(manager.searchFiles).toHaveBeenCalledTimes(2);
  });

  it('logs nothing of a file search: neither the query nor a path', async () => {
    const { subscribe } = await import('../logger');
    const seen: unknown[] = [];
    const stop = subscribe((e) => seen.push(e));
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    try {
      await call(Channels.agentFiles, { ...ref, query: 'secretquery' });
      await call(Channels.agentFiles, { ...ref, query: 'no' }).catch(() => undefined);
    } finally {
      stop();
    }
    const logged = JSON.stringify([seen, ...spies.map((s) => s.mock.calls)]);
    spies.forEach((s) => s.mockRestore());
    expect(logged).not.toContain('secretquery');
    expect(logged).not.toContain('src/a.ts');
  });

  it('passes an MCP sign-in on to the session, and no unknown action', async () => {
    await expect(call(Channels.agentMcp, { ...ref, server: 'linear', action: 'sign-in' })).resolves.toEqual({});
    expect(manager.mcpAction).toHaveBeenLastCalledWith(ref, 'linear', 'sign-in');
    await expect(call(Channels.agentMcp, { ...ref, server: 'linear', action: 'login' })).rejects.toThrow(/invalid action/);
  });

  it('closes a fork whose session never ran, and one whose project went while it started; neither gets a pane', async () => {
    forkHarness = 'claude';
    const dir = join(base, 'f');
    mkdirSync(dir);
    snapshotCwd = dir;
    await recordConsent(store, 'claude', dir);
    forkFails = true;
    try {
      await expect(call(Channels.agentFork, ref)).rejects.toThrow('Could not fork the session: no rollout found');
    } finally {
      forkFails = false;
    }
    expect(panes.close).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-fork' });
    expect(panes.bind).not.toHaveBeenCalled();
    panes.close.mockClear();
    forkDone = () => live.delete('p1');
    try {
      await expect(call(Channels.agentFork, ref)).rejects.toThrow(/no live session/);
    } finally {
      forkDone = null;
      live.add('p1');
    }
    expect(panes.close).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'agent-fork' });
    expect(panes.bind).not.toHaveBeenCalled();
  });
});

describe('agent:rewind', () => {
  const ref = { projectId: 'p1', agentId: 'a1' };
  /** Main's own view of an idle Claude session with one rewind point. */
  const rewindable = () => ({
    state: 'idle',
    link: 'attached',
    harness: 'claude',
    cwd: snapshotCwd,
    pending: [],
    queue: [],
    entries: [{ key: 'u:1', type: 'user', text: 'fix it', point: 'P1' }],
    session: { type: 'session', sessionId: 'S', harness: 'claude', capabilities: { rewind: 'files' }, setup: {} },
  });

  it('checks a named rewind against the saved profile holds, without reading ordinary terminals or tabs', async () => {
    snapshotCwd = join(base, 'named-rewind');
    mkdirSync(snapshotCwd);
    await recordConsent(store, 'claude', snapshotCwd);
    const remembered = vi.fn((): ReturnType<typeof heldSessions> => []);
    const revalidate = vi.fn();
    registerAgentIpc({ ...ipcDeps(), namedRewindHolds: async () => ({ namespace: 'content', remembered, revalidate }) });
    manager.snapshot.mockReturnValue(rewindable() as never);
    manager.rewind.mockClear();
    manager.rewind.mockImplementation(async () => ({ ok: true, rewind: { kind: 'files', files: [`${snapshotCwd}/a.ts`] } }));
    const rewind = () => call(Channels.agentRewind, { ...ref, point: 'P1' });
    try {
      remembered.mockReturnValueOnce([{ harness: 'claude', sessionId: 'S', agentId: 'named-other' }]);
      await expect(rewind()).rejects.toThrow(/Another tab holds this session/u);
      expect(manager.rewind).not.toHaveBeenCalled();
      native.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      await expect(rewind()).resolves.toMatchObject({ status: 'cancelled' });
      expect(manager.resumeStarting).toHaveBeenCalledWith('claude', 'S', 'content');
      expect(terminalSessions).not.toHaveBeenCalled();
      expect(heldSessions).not.toHaveBeenCalled();
      expect(terminalCaveats).not.toHaveBeenCalled();
      expect((native.showMessageBox.mock.calls.at(-1)!.at(-1) as Electron.MessageBoxOptions).detail).toContain('same profile');
      manager.rewind.mockClear();
      registerAgentIpc({
        ...ipcDeps(),
        namedRewindHolds: async () => ({ namespace: 'content', remembered, revalidate }),
        confirmRewind: async () => {
          revalidate.mockImplementation(() => { throw new Error('The saved launch profile has been replaced'); });
          return true;
        },
      });
      await expect(rewind()).rejects.toThrow(/saved launch profile has been replaced/u);
      expect(manager.rewind.mock.calls.map(([, , mode]) => mode)).toEqual(['preview']);
    } finally {
      manager.snapshot.mockReset();
      manager.snapshot.mockImplementation(() => ({ harness: 'claude', cwd: snapshotCwd }));
    }
  });

  it("refuses a bad point or an unconsented directory before anything is sent, and asks with main's own dialog", async () => {
    snapshotCwd = join(base, 'proj');
    mkdirSync(snapshotCwd);
    manager.rewind.mockClear();
    await expect(call(Channels.agentRewind, { ...ref, point: '../x' })).rejects.toThrow('invalid point');
    await expect(call(Channels.agentRewind, { projectId: 'gone', agentId: 'a1', point: 'P1' })).rejects.toThrow(/no live session/);
    manager.snapshot.mockReturnValueOnce(rewindable() as never);
    expect(isConsentRequired(await call(Channels.agentRewind, { ...ref, point: 'P1' }).catch((e: unknown) => e))).toBe(true);
    expect(manager.rewind).not.toHaveBeenCalled();

    await recordConsent(store, 'claude', snapshotCwd);
    native.showMessageBox.mockClear();
    native.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
    manager.snapshot.mockReturnValue(rewindable() as never);
    try {
      // The dry run, then main's dialog: Cancel (the default and the dismiss) sends no apply.
      await expect(call(Channels.agentRewind, { ...ref, point: 'P1' })).resolves.toEqual({ status: 'cancelled', note: 'Rewind cancelled' });
      expect(manager.rewind.mock.calls.map((c) => c[2])).toEqual(['preview']);
      const options = native.showMessageBox.mock.calls[0]![0] as Electron.MessageBoxOptions;
      expect(options.buttons).toEqual(['Cancel', 'Rewind files']);
      expect([options.defaultId, options.cancelId]).toEqual([0, 0]);
      expect(options.message).toBe('Rewind 1 file to before "fix it"?');
      expect(options.detail).toContain('  a.ts');
      // Only its own button rewinds.
      native.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: false });
      await expect(call(Channels.agentRewind, { ...ref, point: 'P1' })).resolves.toEqual({ status: 'done', note: 'Claude rewound the 1 file it listed' });
      expect(manager.rewind.mock.calls.map((c) => c[2])).toEqual(['preview', 'preview', 'apply']);
      expect(manager.rewind.mock.calls[2]![3]).toEqual({ kind: 'files', files: [`${snapshotCwd}/a.ts`] });
    } finally {
      manager.snapshot.mockReset();
      manager.snapshot.mockImplementation(() => ({ harness: 'claude', cwd: snapshotCwd }));
    }
  });

  it("a remote session's rewind counts its host's harness windows, refuses when they cannot be read, and says a stopped daemon", async () => {
    const remote = { projectId: 'r1', agentId: 'a1' };
    await recordConsent(store, 'claude', '/srv/app', hostScope);
    manager.rewind.mockClear();
    native.showMessageBox.mockClear();
    manager.snapshot.mockReturnValue({ ...rewindable(), cwd: '/srv/app' } as never);
    manager.rewind.mockImplementation(async () => ({ ok: true, rewind: { kind: 'files', files: ['/srv/app/a.ts'] } }));
    try {
      const rewind = (): Promise<unknown> => call(Channels.agentRewind, { ...remote, point: 'P1' });
      hostTerminalSessions.mockResolvedValueOnce([{ harness: 'claude', sessionId: 'S' }]);
      await expect(rewind()).rejects.toThrow(/A terminal tab runs this session/);
      hostTerminalSessions.mockRejectedValueOnce(new Error('timed out'));
      await expect(rewind()).rejects.toThrow(/Could not check whether another tab holds this session/);
      expect(native.showMessageBox).not.toHaveBeenCalled();
      expect(manager.rewind).not.toHaveBeenCalled();
      // Free: it goes on to the dialog, which names the host's stopped daemon. A grok window is not this session.
      hostTerminalSessions.mockResolvedValueOnce([{ harness: 'grok', sessionId: 'S' }]);
      hostMuxStopped.mockResolvedValueOnce(true);
      native.showMessageBox.mockResolvedValueOnce({ response: 0, checkboxChecked: false });
      await expect(rewind()).resolves.toMatchObject({ status: 'cancelled' });
      expect((native.showMessageBox.mock.calls[0]!.at(-1) as Electron.MessageBoxOptions).detail).toContain(HOST_MUX_STOPPED_CAVEAT);
    } finally {
      manager.snapshot.mockReset();
      manager.snapshot.mockImplementation(() => ({ harness: 'claude', cwd: snapshotCwd }));
      manager.rewind.mockReset();
    }
  });

  /**
   * The production wiring of the holder and path checks: each case below must refuse before any dialog or apply,
   * through what `registerAgentIpc` passes `runRewind` (the tab memory, the manager, the project's host).
   */
  describe('refusals through the wiring', () => {
    const refused = async (what: RegExp): Promise<void> => {
      await expect(call(Channels.agentRewind, { ...ref, point: 'P1' })).rejects.toThrow(what);
      expect(native.showMessageBox).not.toHaveBeenCalled();
      expect(manager.rewind.mock.calls.map((c) => c[2])).not.toContain('apply');
    };
    beforeEach(async () => {
      snapshotCwd = join(base, 'proj');
      mkdirSync(snapshotCwd);
      await recordConsent(store, 'claude', snapshotCwd);
      manager.rewind.mockClear();
      native.showMessageBox.mockClear();
      native.showMessageBox.mockResolvedValue({ response: 1, checkboxChecked: false });
      manager.snapshot.mockReturnValue(rewindable() as never);
    });
    afterEach(() => {
      native.showMessageBox.mockReset();
      native.showMessageBox.mockResolvedValue({ response: 0, checkboxChecked: false });
      manager.snapshot.mockReset();
      manager.snapshot.mockImplementation(() => ({ harness: 'claude', cwd: snapshotCwd }));
      manager.otherHolders.mockReset();
      manager.otherHolders.mockResolvedValue(0);
      manager.resumeStarting.mockReset();
      manager.resumeStarting.mockReturnValue(false);
      heldSessions.mockReset();
      heldSessions.mockReturnValue([]);
      terminalSessions.mockReset();
      terminalSessions.mockResolvedValue([]);
      terminalCaveats.mockReset();
      terminalCaveats.mockResolvedValue({ muxStopped: true });
      manager.rewind.mockReset();
      manager.rewind.mockImplementation(async (_ref: unknown, _point: string, mode: string) => ({
        ok: true,
        rewind: { kind: 'files', files: [`${snapshotCwd}/a.ts`], ...(mode === 'apply' ? { skippedLinks: 0 } : {}) },
      }));
    });

    it("a remembered tab of the session under another agent id refuses; the pane's own does not", async () => {
      heldSessions.mockReturnValue([{ harness: 'claude', sessionId: 'S', agentId: 'a1' }]);
      await expect(call(Channels.agentRewind, { ...ref, point: 'P1' })).resolves.toMatchObject({ status: 'done' });
      manager.rewind.mockClear();
      native.showMessageBox.mockClear();
      heldSessions.mockReturnValue([
        { harness: 'claude', sessionId: 'S', agentId: 'a1' },
        { harness: 'claude', sessionId: 'S', agentId: 'other-tab' },
      ]);
      await refused(/Another tab holds this session/);
      expect(manager.rewind).not.toHaveBeenCalled();
    });

    it('a live broker or view the manager counts refuses', async () => {
      manager.otherHolders.mockResolvedValue(1);
      await refused(/Another tab holds this session/);
      expect(manager.otherHolders).toHaveBeenCalledWith(ref, 'claude', 'S');
      expect(manager.rewind).not.toHaveBeenCalled();
    });

    it('a resume of the session that is starting refuses', async () => {
      manager.resumeStarting.mockImplementation((harness: string, sessionId: string) => harness === 'claude' && sessionId === 'S');
      await refused(/Another tab holds this session/);
      expect(manager.rewind).not.toHaveBeenCalled();
    });

    it("a cockpit-mux terminal tab running the session refuses, and so does a daemon that cannot be read", async () => {
      terminalSessions.mockResolvedValue([{ harness: 'claude', sessionId: 'S' }]);
      await refused(/A terminal tab runs this session: close it first/);
      terminalSessions.mockReset();
      terminalSessions.mockRejectedValue(new Error('mux daemon timed out'));
      await refused(/Could not check whether another tab holds this session/);
      expect(manager.rewind).not.toHaveBeenCalled();
    });

    it("the dialog carries the terminal tabs' caveats that apply", async () => {
      await expect(call(Channels.agentRewind, { ...ref, point: 'P1' })).resolves.toMatchObject({ status: 'done' });
      const detail = (native.showMessageBox.mock.calls[0]!.at(-1) as Electron.MessageBoxOptions).detail!;
      expect(detail).toContain(`\n\n${TERMINAL_STANDING_CAVEAT}`);
      expect(detail).toContain(MUX_STOPPED_CAVEAT);
    });

    it("a file of a project on this machine behind a link out of the root refuses (its real path is checked, not only its name)", async () => {
      const elsewhere = join(base, 'elsewhere');
      mkdirSync(elsewhere);
      symlinkSync(elsewhere, join(snapshotCwd, 'out'));
      manager.rewind.mockImplementation(async () => ({ ok: true, rewind: { kind: 'files', files: [`${snapshotCwd}/out/x.ts`] } }));
      await refused(/outside the session's directory \(.*\/out\/x\.ts\)/);
      expect(manager.rewind.mock.calls.map((c) => c[2])).toEqual(['preview']);
    });
  });
});

describe('agent:change-directory (/cd)', () => {
  const cd = (path: unknown, projectId = 'p1'): Promise<unknown> => call(Channels.agentChangeDirectory, { projectId, agentId: 'a1', path });
  let other = '';
  beforeEach(() => {
    manager.changeDirectory.mockClear();
    snapshotCwd = join(base, 'proj');
    other = join(base, 'other');
    mkdirSync(snapshotCwd);
    mkdirSync(other);
    manager.snapshot.mockReturnValue({ harness: 'claude', cwd: snapshotCwd });
  });
  afterEach(() => manager.snapshot.mockReturnValue({ harness: 'claude', cwd: snapshotCwd }));

  it('answers with the resolved directory to approve, and moves nothing, when it is not approved for the harness', async () => {
    await recordConsent(store, 'codex', other, LOCAL_SCOPE);
    expect(await cd('../other')).toEqual({ consent: other });
    expect(manager.changeDirectory).not.toHaveBeenCalled();
  });

  it("moves to the real path of an approved directory, resolved from the session's own directory", async () => {
    await recordConsent(store, 'claude', other, LOCAL_SCOPE);
    symlinkSync(other, join(base, 'link'));
    expect(await cd('../link')).toEqual({ cwd: other, changed: true });
    expect(manager.changeDirectory).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, other, expect.any(Function));
    await recordConsent(store, 'claude', snapshotCwd, LOCAL_SCOPE);
    expect(await cd('.')).toEqual({ cwd: snapshotCwd, changed: false });
  });

  it('refuses a directory that is not there, a path that fails the check, and a session not attached', async () => {
    await expect(cd('../missing')).rejects.toThrow(/not a directory/);
    await expect(cd('../other\nrm')).rejects.toThrow(/one line/);
    await expect(cd('')).rejects.toThrow(/Give a directory/);
    manager.snapshot.mockReturnValue(null as never);
    await expect(cd('../other')).rejects.toThrow(/not attached/);
    expect(manager.changeDirectory).not.toHaveBeenCalled();
  });

  it('refuses a directory whose real path the host would refuse, before an approval is asked for or a move made', async () => {
    // A plain name that resolves to one holding a no-break space (the host's `cd` refuses it: "invalid command").
    const odd = join(base, 'odd\u00a0dir');
    mkdirSync(odd);
    symlinkSync(odd, join(base, 'plain'));
    await expect(cd('../plain')).rejects.toThrow(/real path cannot be used/);
    await recordConsent(store, 'claude', odd, LOCAL_SCOPE);
    await expect(cd('../plain')).rejects.toThrow(/real path cannot be used/);
    expect(manager.changeDirectory).not.toHaveBeenCalled();
  });

  it("the manager's own check refuses an approval removed after main's first look", async () => {
    await recordConsent(store, 'claude', other, LOCAL_SCOPE);
    cdHarness = 'codex'; // the session's harness as the manager sees it differs: its approval is not there
    try {
      expect(isConsentRequired(await cd('../other').catch((e: unknown) => e))).toBe(true);
    } finally {
      cdHarness = 'claude';
    }
  });

  it("the manager's check in its lock refuses a real path the host would refuse, when the directory changed after main's first look", async () => {
    // Both approved: the consent check alone passes after the swap.
    const odd = join(base, 'odd dir');
    mkdirSync(odd);
    await recordConsent(store, 'claude', other, LOCAL_SCOPE);
    await recordConsent(store, 'claude', odd, LOCAL_SCOPE);
    // Main resolved `other` (a plain name); before the manager's check it became a link to the odd name.
    cdBeforeAuthorize = () => {
      rmSync(other, { recursive: true });
      symlinkSync(odd, other);
    };
    try {
      await expect(cd('../other')).rejects.toThrow(/real path cannot be used/);
    } finally {
      cdBeforeAuthorize = null;
    }
    expect(manager.changeDirectory).toHaveBeenCalledTimes(1);
  });

  it("resolves a remote session's directory on its host, under the host's approvals; its ~ is never guessed", async () => {
    manager.snapshot.mockReturnValue({ harness: 'claude', cwd: '/srv/app' });
    expect(await cd('../other', 'r1')).toEqual({ consent: '/srv/other' });
    await recordConsent(store, 'claude', '/srv/other', hostScope);
    expect(await cd('../other', 'r1')).toEqual({ cwd: '/srv/other', changed: true });
    await expect(cd('~/other', 'r1')).rejects.toThrow(/remote host/);
    await expect(cd('/srv/missing', 'r1')).rejects.toThrow(/not a directory/);
  });
});

describe("Anthropic's Claude Agent SDK: availability and Install", () => {
  const all = { codex: { available: true }, pi: { available: true }, agy: { available: true }, grok: { available: false, reason: 'checking…', pending: true } };

  it('a presence on another host reports Claude unavailable with the SDK state while it is not installed', async () => {
    let state: ClaudeSdkState = { status: 'missing' };
    handlers.clear();
    registerAgentIpc({ ...ipcDeps(), claudeSdk: { state: () => state, install: async () => state } });
    await expect(call(Channels.agentAvailability, { projectId: 'r1' })).resolves.toEqual({
      availability: { claude: { available: false, reason: 'SDK not installed', sdk: { status: 'missing' } }, ...all },
    });
    state = { status: 'failed', kind: 'offline', detail: 'x' };
    const failed = (await call(Channels.agentAvailability, { projectId: 'r1' })) as { availability: AgentAvailability };
    expect(failed.availability.claude).toMatchObject({ available: false, sdk: state });
    expect(failed.availability.claude.reason).toContain('could not be reached');
    state = { status: 'installed' };
    await expect(call(Channels.agentAvailability, { projectId: 'r1' })).resolves.toEqual({ availability: { claude: { available: true }, ...all } });
  });

  it('Install runs main\'s own install (which asks itself) and answers the state; nothing from the request is passed on', async () => {
    const install = vi.fn(async (..._args: unknown[]) => ({ status: 'declined' }) as ClaudeSdkState);
    handlers.clear();
    registerAgentIpc({ ...ipcDeps(), claudeSdk: { state: () => ({ status: 'missing' }), install } });
    await expect(call(Channels.agentClaudeSdkInstall, { confirmed: true })).resolves.toEqual({ state: { status: 'declined' } });
    expect(install).toHaveBeenCalledTimes(1);
    expect(install.mock.calls[0]).toEqual([]);
  });

  it('development (no SDK dependency): Install answers installed and nothing is asked', async () => {
    await expect(call(Channels.agentClaudeSdkInstall, {})).resolves.toEqual({ state: { status: 'installed' } });
  });
});

describe('grok in the agent calls', () => {
  const thread = [{ id: '01a26c9d-ae60-71a3-9155-e81e6ededac8', title: 'a\u202e title', updatedAt: 5, actions: ['delete' as const] }];
  let dir: string;
  beforeEach(() => {
    dir = join(base, 'grok-proj');
    mkdirSync(dir);
  });

  // GT7 (docs/proposals/_active_grok-harness.md): a native grok start answers to the same gate as every harness.
  it('a native start is refused without the directory’s approval before anything spawns, and starts in the RESOLVED path with it (GT7)', async () => {
    const link = join(base, 'grok-link');
    symlinkSync(dir, link);
    const req = { projectId: 'p1', cwd: link, harness: 'grok', title: 't' };
    expect(isConsentRequired(await call(Channels.agentStart, req).catch((e: unknown) => e))).toBe(true);
    // Another harness's approval of the directory is not grok's.
    await recordConsent(store, 'claude', dir);
    expect(isConsentRequired(await call(Channels.agentStart, req).catch((e: unknown) => e))).toBe(true);
    expect(manager.startWith).not.toHaveBeenCalled();
    await recordConsent(store, 'grok', dir);
    await expect(call(Channels.agentStart, req)).resolves.toEqual({ agentId: 'agent-1' });
    // No level is taken from the request: grok's is the manager's (Ask).
    expect(manager.startWith.mock.calls[0]![0]).toEqual({ projectId: 'p1', harness: 'grok', root: dir, title: 't' });
  });

  it('a start that names an approval is refused before consent is read: grok offers none (GT7)', async () => {
    await recordConsent(store, 'grok', dir);
    for (const approval of ['claude:bypassPermissions', 'agy:auto', 'grok:always-approve']) {
      await expect(call(Channels.agentStart, { projectId: 'p1', cwd: dir, harness: 'grok', title: 't', approval, approvalConfirmed: true })).rejects.toThrow();
    }
    expect(manager.startWith).not.toHaveBeenCalled();
  });

  it('an earlier session is named only by a grok session id; the directory still needs the approval (GT7)', async () => {
    const resume = thread[0]!.id;
    expect(isConsentRequired(await call(Channels.agentStart, { projectId: 'p1', cwd: dir, harness: 'grok', title: 't', resume }).catch((e: unknown) => e))).toBe(true);
    expect(manager.startWith).not.toHaveBeenCalled();
    await recordConsent(store, 'grok', dir);
    await call(Channels.agentStart, { projectId: 'p1', cwd: dir, harness: 'grok', title: 't', resume });
    expect(manager.startWith.mock.calls[0]![0]).toEqual({ projectId: 'p1', harness: 'grok', root: dir, title: 't', resume });
  });

  it('lists only for an approved directory, with no action and plain titles; the list failing is an error (T9)', async () => {
    manager.hostSessions.mockResolvedValue(thread);
    try {
      const req = { projectId: 'p1', harness: 'grok', cwd: dir };
      await expect(call(Channels.agentListSessions, req)).resolves.toEqual({ sessions: [] });
      expect(manager.hostSessions).not.toHaveBeenCalled();
      await recordConsent(store, 'grok', dir);
      const found = (await call(Channels.agentListSessions, req)) as { sessions: Array<Record<string, unknown>> };
      expect(found.sessions).toMatchObject([{ id: thread[0]!.id, title: 'a title', updatedAt: 5 }]);
      expect(found.sessions[0]).not.toHaveProperty('actions');
      await expect(call(Channels.agentListSessions, { ...req, archived: true })).resolves.toEqual({ sessions: [] });
      await expect(call(Channels.agentSessionAction, { ...req, sessionId: thread[0]!.id, action: 'delete' })).rejects.toThrow(
        'cannot be archived or deleted',
      );
      manager.hostSessions.mockRejectedValue(new Error('agent-threads: timed out'));
      await expect(call(Channels.agentListSessions, req)).rejects.toThrow('timed out');
    } finally {
      manager.hostSessions.mockImplementation(async () => [{ id: 'host-1', title: 'on the host', updatedAt: 5 }]);
    }
  });
});
