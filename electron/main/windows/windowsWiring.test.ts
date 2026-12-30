/**
 * Production wiring of windows on other hosts: `createTerminalWindows` reads an attachment's connection from
 * the real session status and forgets what its listings said when its provider ends; `windows:forget-terminal`
 * answers the recorder's typed refusal at the IPC.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Channels } from '@shared/ipc/channels';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (e: unknown, req?: unknown) => unknown>(),
  statuses: new Map<string, string>(),
  evictions: [] as Array<(id: string) => void>,
  providers: new Map<string, unknown>(),
  /** The host connections main holds, by identity key (`peek` only ever looks one up). */
  hostConnections: new Map<string, { isUp: () => boolean; rpc: () => unknown }>(),
  peek: vi.fn(),
  /** Everything that would create or connect a host: a folder read must call none of it. */
  connects: { hostFor: vi.fn(), attach: vi.fn(async () => 'x'), open: vi.fn(), connect: vi.fn() },
  hostRecords: [] as Array<{ id: string; identityKey: string }>,
  /** The consent scope asked for (project, host) and the scope each approval check was given. */
  consentScopeOf: vi.fn((projectId: string, hostId?: string) => ({ prefix: `scope of ${projectId} on ${hostId ?? 'its own host'}:` })),
  consentedRoot: vi.fn(async (..._a: unknown[]) => '/x'),
  /** Who the host checks and grok's reads were built for: `[project, host, the provider's name]`. */
  harnessHostFor: vi.fn(),
  grokOpenDeps: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/nonexistent' },
  ipcMain: { handle: (channel: string, fn: (e: unknown, req?: unknown) => unknown) => h.handlers.set(channel, fn) },
}));
vi.mock('../providers', () => ({
  sessionManager: {
    setScopeSpec: () => undefined,
    attachmentSpec: () => undefined,
    statusOf: (id: string) => (h.statuses.has(id) ? { state: h.statuses.get(id), since: '' } : undefined),
    onEviction: (fn: (id: string) => void) => {
      h.evictions.push(fn);
      return () => undefined;
    },
    homeLocationOf: () => ({ hostId: 'h-home', root: '/srv' }),
    get: (id: string) => h.providers.get(id),
    attach: h.connects.attach,
    open: h.connects.open,
    connect: h.connects.connect,
  },
  hostConnections: {
    peek: (key: string) => {
      h.peek(key);
      return h.hostConnections.get(key);
    },
    hostFor: h.connects.hostFor,
  },
}));
vi.mock('../store/hosts', () => ({ listHostRecords: () => h.hostRecords }));
vi.mock('../providers/remote', () => ({ RemoteProvider: class {} }));
vi.mock('../store/sqlite', () => ({ getDb: () => ({}) }));
vi.mock('../config', () => ({ loadSettings: () => ({ terminalBackend: 'cockpit-mux' }), saveSettings: () => undefined }));
vi.mock('../agent', () => ({
  consentScopeOf: (projectId: string, hostId?: string) => h.consentScopeOf(projectId, hostId),
  grokOpenDeps: (projectId: string, hostId: string | undefined, provider: { name?: string }) => {
    h.grokOpenDeps(projectId, hostId, provider.name);
    return {
      findExe: async () => ({ exe: `/opt/${provider.name}/grok` }),
      newId: () => '01a26c9d-ae60-71a3-9155-e81e6ededac8',
      terminals: async () => [],
      brokers: async () => [],
      listSessions: async () => [],
    };
  },
  // A named stand-in provider is one on a remote host; its checks are its own.
  harnessHostFor: (projectId: string, hostId: string | undefined, provider: { name?: string }) => {
    h.harnessHostFor(projectId, hostId, provider.name);
    return provider.name === undefined
      ? undefined
      : {
          scope: { prefix: `remote:${provider.name}:`, resolve: async (d: string) => d },
          findExe: async (harness: string) => ({ exe: `/opt/${provider.name}/${harness}` }),
        };
  },
  piLevelFor: (projectId: string, hostId?: string) => () => (projectId === 'p1' && !hostId ? 'tools-read-only' : 'tools-configured'),
}));
vi.mock('../agent/consent', () => ({
  consentedRoot: (...a: unknown[]) => h.consentedRoot(...a),
  LOCAL_SCOPE: { resolve: async (d: string) => d },
}));
vi.mock('../logger', () => ({ logger: { warn: () => undefined, info: () => undefined, error: () => undefined } }));

import { checkFolder } from './folderCheck';
import { listFolders } from './folderList';
import { createTerminalWindows, registerWindowsCreateIpc } from './index';

const SCOPE = 'p1\0h-other';

beforeEach(() => {
  h.statuses.clear();
  h.evictions.length = 0;
  h.providers.clear();
  h.hostConnections.clear();
  h.hostRecords = [];
  h.peek.mockClear();
  for (const fn of Object.values(h.connects)) fn.mockClear();
});

describe('createTerminalWindows wiring', () => {
  it('reads an attachment\'s connection from its real session status', () => {
    const { recorder } = createTerminalWindows({ list: () => [] }, () => undefined);
    const deps = (recorder as unknown as { deps: { scopeConnected: (id: string) => boolean } }).deps;
    expect(deps.scopeConnected(SCOPE)).toBe(false);
    h.statuses.set(SCOPE, 'connected');
    expect(deps.scopeConnected(SCOPE)).toBe(true);
    h.statuses.set(SCOPE, 'connecting');
    expect(deps.scopeConnected(SCOPE)).toBe(false);
  });

  it('forgets an attachment\'s listings when its provider is evicted', () => {
    const { recorder } = createTerminalWindows({ list: () => [] }, () => undefined);
    const ended = vi.spyOn(recorder, 'scopeEnded');
    for (const fn of h.evictions) fn(SCOPE);
    expect(ended).toHaveBeenCalledWith(SCOPE);
  });
});

describe('the folder read wiring (never connects)', () => {
  const HOST = { hostId: 'h-build', name: 'build-box', addressFields: { host: 'build', port: 22, user: 'me' } };
  const wired = () => createTerminalWindows({ list: () => [HOST] } as never, () => undefined).folderCheck;
  const nothingConnected = (): void => {
    for (const fn of Object.values(h.connects)) expect(fn).not.toHaveBeenCalled();
  };

  it('a listed host nothing is connected to is only looked up: no connection is created, opened or attached', async () => {
    h.hostRecords = [{ id: 'h-build', identityKey: 'key-build' }];
    const deps = wired();
    expect(deps.hostKnown('h-build')).toBe(true);
    expect(deps.reads('h-build')).toBeNull();
    expect(h.peek).toHaveBeenCalledWith('key-build');
    await expect(listFolders(deps, { hostId: 'h-build', path: '/srv' })).resolves.toMatchObject({ ok: false, reason: 'not-connected' });
    await expect(checkFolder(deps, { projectId: 'p1', hostId: 'h-build', path: '/srv' })).resolves.toMatchObject({ ok: false, reason: 'not-connected' });
    nothingConnected();
  });

  it('a host whose connection exists but is not up (connecting, failed, its helper gone) is not asked', async () => {
    h.hostRecords = [{ id: 'h-build', identityKey: 'key-build' }];
    const rpc = vi.fn();
    h.hostConnections.set('key-build', { isUp: () => false, rpc });
    const deps = wired();
    expect(deps.reads('h-build')).toBeNull();
    await expect(listFolders(deps, { hostId: 'h-build', path: '/srv' })).resolves.toMatchObject({ ok: false, reason: 'not-connected' });
    expect(rpc).not.toHaveBeenCalled();
    nothingConnected();
  });

  it("a host that is up is read through its own helper, whichever project connected it, and the host's record decides which", async () => {
    h.hostRecords = [
      { id: 'h-other', identityKey: 'key-other' },
      { id: 'h-build', identityKey: 'key-build' },
    ];
    const folderList = vi.fn(async () => ({ status: 'ok', folders: [{ name: 'app' }] }));
    const folderCheck = vi.fn(async () => ({ status: 'ok', git: 'none' }));
    const otherRpc = vi.fn();
    h.hostConnections.set('key-build', { isUp: () => true, rpc: () => ({ folderList, folderCheck }) });
    h.hostConnections.set('key-other', { isUp: () => true, rpc: otherRpc });
    const deps = wired();
    await expect(listFolders(deps, { hostId: 'h-build', path: '/srv', prefix: 'a' })).resolves.toEqual({
      ok: true,
      folders: [{ name: 'app', link: false }],
      truncated: null,
    });
    expect(folderList).toHaveBeenCalledWith('/srv', 'a');
    // The project's own folder is on another host (`h-home`): the check still answers for this one.
    await expect(checkFolder(deps, { projectId: 'p1', hostId: 'h-build', path: '/srv/app' })).resolves.toEqual({ ok: true, git: null });
    expect(folderCheck).toHaveBeenCalledWith('/srv/app');
    expect(otherRpc).not.toHaveBeenCalled();
    nothingConnected();
  });

  it('a host id with no stored record is not connected, and a host main does not list is refused before any lookup', async () => {
    const deps = wired();
    expect(deps.reads('h-build')).toBeNull();
    await expect(listFolders(deps, { hostId: 'h-unlisted', path: '/srv' })).resolves.toMatchObject({ ok: false, reason: 'unknown-host' });
    expect(h.peek).not.toHaveBeenCalled();
    nothingConnected();
  });

  it('this computer is read here, with no host connection involved', () => {
    const deps = wired();
    expect(deps.reads('local')).not.toBeNull();
    expect(h.peek).not.toHaveBeenCalled();
    nothingConnected();
  });
});

describe('an agent window asked through windows:create', () => {
  it("is approved in the consent scope of the host it is asked on: the project's presence there, never the project folder's host's by default", async () => {
    h.consentScopeOf.mockClear();
    h.consentedRoot.mockClear();
    const { deps } = createTerminalWindows({ list: () => [] }, () => undefined);
    const consented = (deps as unknown as { consentedRoot: (scopeId: string, harness: string, directory: string) => Promise<string> }).consentedRoot;
    await consented(SCOPE, 'codex', '/srv/work');
    expect(h.consentScopeOf.mock.calls).toEqual([['p1', 'h-other']]);
    expect(h.consentedRoot.mock.calls[0]!.slice(1)).toEqual(['codex', '/srv/work', { prefix: 'scope of p1 on h-other:' }]);
    // The project's own session: the call it always was.
    await consented('p1', 'codex', '/srv');
    expect(h.consentScopeOf.mock.calls[1]).toEqual(['p1', undefined]);
    expect(h.consentedRoot.mock.calls[1]!.slice(1)).toEqual(['codex', '/srv', { prefix: 'scope of p1 on its own host:' }]);
  });
});

describe('a harness terminal asked through windows:create', () => {
  const provider = (open: boolean) => ({
    harnessTerminalSupport: vi.fn(async () => ({ open, resume: false })),
    createMuxWindow: vi.fn(),
  });
  const gate = () => createTerminalWindows({ list: () => [] }, () => undefined).deps.harnessSpec;

  it('answers the gate of every harness window: the approved real path, and the Pi level from main', async () => {
    h.providers.set('p1', provider(true));
    h.consentedRoot.mockClear();
    await expect(gate()('p1', { harness: 'pi', cwd: '/w' })).resolves.toEqual({ harness: 'pi', cwd: '/x', toolAccess: 'tools-read-only' });
    // The approval of this computer: a provider on it has no host checks.
    expect(h.consentedRoot.mock.calls[0]!.slice(1)).toEqual(['pi', '/w', { resolve: expect.any(Function) }]);
  });

  it('refuses before anything is created: an unapproved folder, a backend that cannot, agy, a named level, a gone session', async () => {
    const local = provider(true);
    const remote = provider(false);
    h.providers.set('p1', local);
    h.providers.set(SCOPE, remote);
    h.consentedRoot.mockRejectedValueOnce(new Error('agent-consent-required: not approved'));
    await expect(gate()('p1', { harness: 'claude', cwd: '/w' })).rejects.toThrow('agent-consent-required');
    await expect(gate()(SCOPE, { harness: 'claude', cwd: '/w' })).rejects.toThrow('cannot run a harness in a terminal window');
    await expect(gate()('p1', { harness: 'agy', cwd: '/w' })).rejects.toThrow(/Antigravity/);
    await expect(gate()('p1', { harness: 'pi', cwd: '/w', toolAccess: 'tools-configured' })).rejects.toThrow(/set by main/);
    await expect(gate()('gone', { harness: 'claude', cwd: '/w' })).rejects.toThrow('no longer connected');
    expect(local.createMuxWindow).not.toHaveBeenCalled();
    expect(remote.createMuxWindow).not.toHaveBeenCalled();
  });
});

describe('a harness terminal asked through windows:create on a remote host', () => {
  const provider = (name: string) => ({
    name,
    kind: 'remote' as const,
    harnessTerminalSupport: vi.fn(async () => ({ open: true, resume: true })),
  });
  const gate = () => createTerminalWindows({ list: () => [] }, () => undefined).deps.harnessSpec;

  it.each([
    ["the remote project folder's host", 'p1', undefined, 'folder-host', 'tools-read-only'],
    ['a second host', SCOPE, 'h-other', 'second-host', 'tools-configured'],
  ])("takes the support, approval, executable, Pi level and grok's reads of %s", async (_where, scope, hostId, name, level) => {
    const folder = provider('folder-host');
    const second = provider('second-host');
    h.providers.set('p1', folder);
    h.providers.set(SCOPE, second);
    const [mine, other] = name === 'folder-host' ? [folder, second] : [second, folder];
    h.consentedRoot.mockClear();
    h.harnessHostFor.mockClear();
    h.grokOpenDeps.mockClear();
    const approval = { prefix: `remote:${name}:`, resolve: expect.any(Function) };

    await expect(gate()(scope, { harness: 'pi', cwd: '/w' })).resolves.toEqual({
      harness: 'pi',
      cwd: '/x',
      toolAccess: level,
      exe: `/opt/${name}/pi`,
    });
    await expect(gate()(scope, { harness: 'grok', cwd: '/w' })).resolves.toMatchObject({ harness: 'grok', exe: `/opt/${name}/grok` });
    expect(h.consentedRoot.mock.calls.map((c) => c.slice(1))).toEqual([
      ['pi', '/w', approval],
      ['grok', '/w', approval],
    ]);
    expect(mine.harnessTerminalSupport).toHaveBeenCalled();
    expect(other.harnessTerminalSupport).not.toHaveBeenCalled();
    for (const calls of [h.harnessHostFor.mock.calls, h.grokOpenDeps.mock.calls]) {
      expect(calls).toEqual([['p1', hostId, name], ['p1', hostId, name]]);
    }
  });
});

describe('windows:forget-terminal', () => {
  it('answers the recorder\'s typed refusal, and ok only for a marked record', async () => {
    const forget = vi.fn();
    registerWindowsCreateIpc({
      ...createTerminalWindows({ list: () => [] }, () => undefined).deps,
      recorder: { records: () => [], forget },
    });
    const call = (req: unknown) => h.handlers.get(Channels.windowsForgetTerminal)!({}, req);
    for (const reason of ['host-can-destroy', 'unknown', 'not-found'] as const) {
      forget.mockReturnValueOnce(reason);
      expect(call({ projectId: 'p1', windowId: 'w1' })).toEqual({ ok: false, reason });
    }
    forget.mockReturnValueOnce('closed');
    expect(call({ projectId: 'p1', windowId: 'w1' })).toEqual({ ok: true });
    expect(() => call({ projectId: 'p1' })).toThrow(/windowId/);
  });
});

/** The folder channels only read: a terminal's stored folder, a folder listing, a typed folder's check, and a host's recent folders. */
describe('the folder channels', () => {
  const folders = vi.fn((_projectId: string) => ({ t1: '/work/api' }));
  const recentFolders = vi.fn((_hostId: string) => ['/work/web', '/work/api']);
  const list = vi.fn(async (_path: string, _prefix: string) => ({ status: 'ok' as const, folders: [{ name: 'app', link: false }], truncated: null }));
  const check = vi.fn(async (_path: string) => ({ status: 'ok' as const, git: null }));
  const call = (channel: string, req: unknown) => h.handlers.get(channel)!({}, req);

  beforeEach(() => {
    folders.mockClear();
    recentFolders.mockClear();
    list.mockClear();
    check.mockClear();
    registerWindowsCreateIpc({
      ...createTerminalWindows({ list: () => [] }, () => undefined).deps,
      hostKnown: (id: string) => id === 'local' || id === 'h-home' || id === 'h-down',
      recorder: { records: () => [], forget: vi.fn(), folders },
      recentFolders,
      folderCheck: {
        homeOf: () => ({ hostId: 'h-home', root: '/srv' }),
        hostKnown: (id: string) => id === 'local' || id === 'h-home' || id === 'h-down',
        hostName: (id: string) => id,
        reads: (id: string) => (id === 'h-down' ? null : { list, check }),
      },
    });
  });

  it("windows:terminal-folders answers the stored folders of the named project's terminals", () => {
    expect(call(Channels.windowsTerminalFolders, { projectId: 'p1' })).toEqual({ folders: { t1: '/work/api' } });
    expect(folders).toHaveBeenCalledWith('p1');
    expect(() => call(Channels.windowsTerminalFolders, {})).toThrow(/projectId/);
    expect(() => call(Channels.windowsTerminalFolders, undefined)).toThrow(/projectId/);
  });

  it('folders:recent lists a known host and reads nothing for a host main does not know', () => {
    expect(call(Channels.foldersRecent, { hostId: 'local' })).toEqual({ folders: ['/work/web', '/work/api'] });
    expect(recentFolders).toHaveBeenCalledWith('local');
    recentFolders.mockClear();
    expect(call(Channels.foldersRecent, { hostId: 'h-unknown' })).toEqual({ folders: [] });
    expect(recentFolders).not.toHaveBeenCalled();
    expect(() => call(Channels.foldersRecent, {})).toThrow(/hostId/);
  });

  it('folders:check answers a typed result for any listed host, and a refusal for a bad request rather than an error', async () => {
    await expect(call(Channels.foldersCheck, { projectId: 'p1', hostId: 'h-home', path: '/srv/app' })).resolves.toEqual({
      result: { ok: true, git: null },
    });
    // A host other than the project folder's is checked like its own.
    await expect(call(Channels.foldersCheck, { projectId: 'p1', hostId: 'local', path: '/srv/app' })).resolves.toEqual({
      result: { ok: true, git: null },
    });
    await expect(call(Channels.foldersCheck, { projectId: 'p1', hostId: 'h-down', path: '/srv/app' })).resolves.toMatchObject({
      result: { ok: false, reason: 'not-connected' },
    });
    await expect(call(Channels.foldersCheck, { projectId: 'p1', hostId: 'h-home', path: 'relative' })).resolves.toMatchObject({
      result: { ok: false, reason: 'invalid' },
    });
    await expect(call(Channels.foldersCheck, undefined)).resolves.toMatchObject({ result: { ok: false, reason: 'invalid' } });
    expect(check).toHaveBeenCalledTimes(2);
  });

  it('folders:list is addressed by host and path, and refuses everything else with a typed result', async () => {
    await expect(call(Channels.foldersList, { hostId: 'h-home', path: '/srv', prefix: 'a' })).resolves.toEqual({
      result: { ok: true, folders: [{ name: 'app', link: false }], truncated: null },
    });
    expect(list).toHaveBeenCalledWith('/srv', 'a');
    list.mockClear();
    // No host named: nothing on screen, no project and no tab stands in for it.
    await expect(call(Channels.foldersList, { path: '/srv' })).resolves.toMatchObject({ result: { ok: false, reason: 'invalid' } });
    await expect(call(Channels.foldersList, { projectId: 'p1', path: '/srv' })).resolves.toMatchObject({ result: { ok: false, reason: 'invalid' } });
    await expect(call(Channels.foldersList, { hostId: 'h-home', path: 'srv' })).resolves.toMatchObject({ result: { ok: false, reason: 'invalid' } });
    await expect(call(Channels.foldersList, { hostId: 'h-unlisted', path: '/srv' })).resolves.toMatchObject({ result: { ok: false, reason: 'unknown-host' } });
    await expect(call(Channels.foldersList, { hostId: 'h-down', path: '/srv' })).resolves.toMatchObject({ result: { ok: false, reason: 'not-connected' } });
    await expect(call(Channels.foldersList, undefined)).resolves.toMatchObject({ result: { ok: false, reason: 'invalid' } });
    expect(list).not.toHaveBeenCalled();
  });
});
