/**
 * Hosts over the real connection owners (step 3c): real RemoteProviders, a real
 * SessionManager, the real HostConnectionManager and shared pool over fake physical
 * connections (`fakeHostWire`), a fake helper with real RPC framing, and the real
 * host-record store over in-memory SQLite. Proves that a host listed in the Hosts
 * dialog is exactly one `HostConnection` (same identity), that its state is that
 * connection's own machine, that Connect and Disconnect act on all of its projects,
 * and that a host's name has nothing to do with agent consent (T26).
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSettings } from '@shared/settings';
import type { RemoteConnectionSpec } from '@shared/providers/types';

const hoisted = vi.hoisted(() => ({
  settings: {
    deterministicSessionNames: false,
    muxPersistScrollback: true,
    muxScrollbackLines: 10_000,
    terminalBackend: 'tmux',
    devEnv: { mode: 'tmux', memoryMaxMb: 16384 },
  },
  pool: null as unknown,
}));
vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));
vi.mock('../config', () => ({ loadSettings: () => hoisted.settings }));
vi.mock('../providers/remote/transportFactory', async () => {
  const { SharedHostTransport } = await import('../providers/remote/sharedTransport');
  return { createRemoteTransport: () => new SharedHostTransport(hoisted.pool as never) };
});
// `~/.ssh/config`: `alias-*` resolve to one real host; every other host is itself.
vi.mock('../providers/remote/sshConfigResolve', async (importOriginal) => {
  const real = await importOriginal<typeof import('../providers/remote/sshConfigResolve')>();
  return {
    ...real,
    resolveSshTarget: (spec: { host: string; port: number; user: string; identityPath?: string }) => ({
      host: spec.host.startsWith('alias-') ? 'real.invalid' : spec.host,
      port: spec.port,
      user: spec.user,
      identityPath: spec.identityPath,
      resolvedHostName: spec.host.startsWith('alias-'),
    }),
  };
});

import { RemoteProvider } from '../providers/remote';
import { ProviderRegistry } from '../providers/registry';
import { SessionManager } from '../providers/sessionManager';
import { fakeHelperLauncher, noopEnvLauncher } from '../providers/remote/fakeHostHelper';
import { fakeWireFactory, type FakeHostWire } from '../providers/remote/fakeHostWire';
import { activeOrRestore } from '../providers/activeRestore';
import { HostConnectionManager } from '../providers/remote/hostConnection';
import { hostLinkKey, HostLinkPool } from '../providers/remote/hostLink';
import { resolveSshTarget } from '../providers/remote/sshConfigResolve';
import { runMigrations } from '../store/sqlite';
import {
  addHostOn,
  applyHostEditOn,
  ensureHostRecordsOn,
  hostUsesOn,
  listHostAddressesOn,
  listHostRecordsOn,
  removeHostOn,
  setHostLabelOn,
} from '../store/hosts';
import {
  addProjectOn,
  getActiveProjectIdOn,
  getProjectOn,
  listProjectsOn,
  setActiveProjectIdOn,
} from '../store/projects';
import type { ConnectionStatus } from '@shared/providers/types';
import { checkConsent, recordConsent, REMOTE_PREFIX, type ConsentScope, type ConsentStore } from '../agent/consent';
import { forgetPersistedActive, HostsService } from './hostsService';

const spec = (host: string, remotePath: string): RemoteConnectionSpec => ({
  kind: 'remote',
  host,
  user: 'deploy',
  port: 22,
  remotePath,
});

const SPECS: Record<string, RemoteConnectionSpec> = {
  one: spec('alias-one', '/srv/repo'),
  two: spec('alias-two', '/srv/repo'),
  x: spec('two.invalid', '/srv/repo'),
};
const ORDER = ['one', 'two', 'x'];

function dbUsable(): boolean {
  try {
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}

let db: Database.Database;
let hosts: HostConnectionManager;
let launcher: ReturnType<typeof fakeHelperLauncher>;
const providers: RemoteProvider[] = [];

function setup(): { manager: SessionManager; service: HostsService } {
  const factory = fakeWireFactory();
  hoisted.pool = new HostLinkPool({ createConnection: factory.createConnection });
  launcher = fakeHelperLauncher();
  hosts = new HostConnectionManager({
    createLauncher: launcher.createLauncher,
    createEnvLauncher: () => noopEnvLauncher(),
  });
  const registry = new ProviderRegistry();
  registry.register('remote', ({ projectId }) => {
    const p = new RemoteProvider(projectId, SPECS[projectId]!, { hosts });
    providers.push(p);
    return p;
  });
  const manager = new SessionManager(registry, {
    loadSpec: (id) => SPECS[id] ?? null,
    persistActive: () => undefined,
  });
  const service = new HostsService({
    listProjects: () => ORDER.map((id) => ({ id, connection: SPECS[id]! })),
    records: {
      ensure: (keys) => ensureHostRecordsOn(db, keys),
      setLabel: (id, label) => setHostLabelOn(db, id, label),
      addresses: () => listHostAddressesOn(db),
      add: (input) => addHostOn(db, input),
      applyEdit: (write) => applyHostEditOn(db, write),
      uses: () => hostUsesOn(db),
      remove: (write) => removeHostOn(db, write),
    },
    identify,
    hostStatus: (key) => hosts.peek(key)?.status(),
    onHostStatus: (listener) => hosts.onHostStatus(listener),
    sessions: {
      connect: (id) => manager.connect(id),
      disconnect: (id) => manager.disconnect(id),
      close: (id) => manager.close(id),
      isOpen: (id) => manager.get(id) !== undefined,
      forgetActive: (ids) => forgetPersistedActive(() => getActiveProjectIdOn(db), (id) => setActiveProjectIdOn(db, id), ids),
    },
    projectsChanged: () => undefined,
  });
  return { manager, service };
}

const identify = (s: { user: string; host: string; port: number; identityPath?: string }) => {
  const t = resolveSshTarget(s);
  return {
    key: hostLinkKey({ kind: 'remote', ...s, remotePath: '' }),
    target: { user: t.user, host: t.host, port: t.port, identityPath: t.identityPath },
  };
};

/**
 * The same owners over the real project store: the projects live in SQLite, the session loads each spec from
 * there, so an address edit is seen exactly as the app sees it. `pushed` is every status the renderer would hear.
 */
/** Runs inside the store's removal, before its transaction (a project landing between the list and the write). */
let beforeRemove: (() => void) | undefined;

function setupStore(configure?: (wire: FakeHostWire) => void): {
  manager: SessionManager;
  service: HostsService;
  ids: { one: string; two: string; x: string };
  pushed: Array<{ projectId: string; state: string; at: number }>;
  writes: Array<{ at: number; host: string | undefined; open: string[] }>;
  wires: FakeHostWire[];
} {
  const factory = fakeWireFactory(configure);
  hoisted.pool = new HostLinkPool({ createConnection: factory.createConnection });
  launcher = fakeHelperLauncher();
  hosts = new HostConnectionManager({
    createLauncher: launcher.createLauncher,
    createEnvLauncher: () => noopEnvLauncher(),
  });
  const ids = {
    one: addProjectOn(db, { label: 'one', connection: SPECS.one! }).id,
    two: addProjectOn(db, { label: 'two', connection: SPECS.two! }).id,
    x: addProjectOn(db, { label: 'x', connection: SPECS.x! }).id,
  };
  let tick = 0;
  const pushed: Array<{ projectId: string; state: string; at: number }> = [];
  const writes: Array<{ at: number; host: string | undefined; open: string[] }> = [];
  const registry = new ProviderRegistry();
  registry.register('remote', ({ projectId, spec }) => {
    const p = new RemoteProvider(projectId, spec as RemoteConnectionSpec, { hosts });
    providers.push(p);
    return p;
  });
  const manager = new SessionManager(registry, {
    loadSpec: (id) => getProjectOn(db, id)?.connection ?? null,
    persistActive: (id) => setActiveProjectIdOn(db, id),
    onStatus: (projectId: string, status: ConnectionStatus) => pushed.push({ projectId, state: status.state, at: tick++ }),
  });
  manager.setStatusListener((projectId, status) => pushed.push({ projectId, state: status.state, at: tick++ }));
  const oldKey = hostLinkKey(SPECS.one!);
  const service = new HostsService({
    listProjects: () => listProjectsOn(db),
    records: {
      ensure: (keys) => ensureHostRecordsOn(db, keys),
      setLabel: (id, label) => setHostLabelOn(db, id, label),
      addresses: () => listHostAddressesOn(db),
      add: (input) => addHostOn(db, input),
      applyEdit: (write) => {
        writes.push({ at: tick++, host: hosts.peek(oldKey)?.status().state, open: manager.listOpen() });
        applyHostEditOn(db, write);
      },
      uses: () => hostUsesOn(db),
      remove: (write) => (beforeRemove?.(), removeHostOn(db, write)),
    },
    identify,
    hostStatus: (key) => hosts.peek(key)?.status(),
    onHostStatus: (listener) => hosts.onHostStatus(listener),
    sessions: {
      connect: (id) => manager.connect(id),
      disconnect: (id) => manager.disconnect(id),
      close: (id) => manager.close(id),
      isOpen: (id) => manager.get(id) !== undefined,
      forgetActive: (ids) => forgetPersistedActive(() => getActiveProjectIdOn(db), (id) => setActiveProjectIdOn(db, id), ids),
    },
    projectsChanged: () => undefined,
  });
  return { manager, service, ids, pushed, writes, wires: factory.wires };
}

const describeDb = dbUsable() ? describe : describe.skip;

describeDb('hosts over the real connection owners', () => {
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    for (const level of ['info', 'warn', 'error'] as const)
      vi.spyOn(console, level).mockImplementation(() => undefined);
  });
  afterEach(async () => {
    for (const p of providers.splice(0)) {
      p.tmuxControl().close();
      await p.disconnect().catch(() => undefined);
    }
    db.close();
    beforeRemove = undefined;
    vi.restoreAllMocks();
  });

  it('a listed host is exactly one HostConnection: the identity is the pool key (alias and resolved name share it)', () => {
    const { service } = setup();
    const listed = service.list();
    expect(listed.map((h) => h.projectIds)).toEqual([['one', 'two'], ['x']]);
    expect(hosts.hostFor(SPECS.one!)).toBe(hosts.hostFor(SPECS.two!));
    expect(hosts.peek(hostLinkKey(SPECS.one!))).toBe(hosts.hostFor(SPECS.one!));
    expect(listed[0]).toMatchObject({ name: 'alias-one', address: 'deploy@alias-one:22', target: 'deploy@real.invalid:22' });
  });

  it("Connect connects every project of the host over one helper; the host's state comes from its own machine", async () => {
    const { manager, service } = setup();
    const changed = vi.fn();
    service.onChanged(changed);
    const host = service.list()[0]!;
    expect(host.state).toBe('disconnected');
    expect(hosts.size()).toBe(0); // listing created no connection

    const result = await service.connect(host.hostId);
    expect(result).toEqual({ projectIds: ['one', 'two'], failures: [] });
    expect(manager.statusOf('one')?.state).toBe('connected');
    expect(manager.statusOf('two')?.state).toBe('connected');
    expect(manager.statusOf('x')).toBeUndefined();
    expect(launcher.helpers).toHaveLength(1);
    expect(manager.activeProjectId()).toBeNull(); // nothing was switched to
    const after = service.list()[0]!;
    expect(after.state).toBe('connected');
    expect(after.since).not.toBeNull();
    expect(changed).toHaveBeenCalled();
  });

  it('Disconnect lets go of every project; the host disconnects with its last project', async () => {
    const { manager, service } = setup();
    const id = service.list()[0]!.hostId;
    await service.connect(id);
    const result = await service.disconnect(id);
    expect(result.projectIds).toEqual(['one', 'two']);
    await vi.waitFor(() => expect(service.list()[0]!.state).toBe('disconnected'));
    expect(manager.statusOf('one')?.state).toBe('disconnected');
    expect(manager.statusOf('two')?.state).toBe('disconnected');
  });

  it('T26: consent stays per project address and harness; a host name and the shared host never widen it', async () => {
    const { manager, service } = setup();
    await manager.connect('one');
    await manager.connect('two');
    const [one, two] = [manager.get('one') as RemoteProvider, manager.get('two') as RemoteProvider];
    // The prefix main builds for consent (agent/index.ts consentScopeOf) is the project's own typed address.
    const scopeOf = (p: RemoteProvider): ConsentScope => ({
      prefix: `${REMOTE_PREFIX}${p.agentHostKey()}:`,
      resolve: async (dir) => dir,
    });
    let settings = { agentConsent: { claude: [], codex: [], pi: [] } } as unknown as AppSettings;
    const store: ConsentStore = {
      load: () => settings,
      save: (patch) => (settings = { ...settings, ...patch }),
    };
    await recordConsent(store, 'claude', '/srv/repo', scopeOf(one));
    const before = JSON.stringify(settings);

    // Renaming the shared host changes no consent record and no project's consent prefix.
    service.rename(service.list()[0]!.hostId, 'GPU box');
    expect(JSON.stringify(settings)).toBe(before);
    expect(one.agentHostKey()).toBe('deploy@alias-one:22');

    expect((await checkConsent(store, 'claude', '/srv/repo', scopeOf(one))).consented).toBe(true);
    // The same path through another address of the same host, or on another host, is not approved;
    // nor is another harness in the approved directory.
    expect((await checkConsent(store, 'claude', '/srv/repo', scopeOf(two))).consented).toBe(false);
    await manager.connect('x');
    expect((await checkConsent(store, 'claude', '/srv/repo', scopeOf(manager.get('x') as RemoteProvider))).consented).toBe(
      false,
    );
    expect((await checkConsent(store, 'codex', '/srv/repo', scopeOf(one))).consented).toBe(false);
  });

  it('an address edit of a connected host disconnects every project (the normal edge) and the host before any row changes', async () => {
    const { manager, service, ids, pushed, writes } = setupStore();
    const host = service.list()[0]!;
    expect(host.projectIds).toEqual([ids.one, ids.two]);
    await service.connect(host.hostId);
    await manager.connect(ids.x);
    expect(manager.statusOf(ids.one)?.state).toBe('connected');
    const to = { user: 'deploy', host: 'moved.invalid', port: 2222 };
    const preview = service.previewEdit(host.hostId, to);
    expect(preview).toMatchObject({ outcome: 'new-identity', disconnects: [ids.one, ids.two] });

    const result = await service.editAddress(host.hostId, to, preview.token);
    expect(result.disconnected).toEqual([ids.one, ids.two]);
    expect(writes).toHaveLength(1);
    const [write] = writes;
    // At the write: the old host's machine is down and neither project has a session; the other host's is untouched.
    expect(write!.host).toBe('disconnected');
    expect(write!.open).toEqual([ids.x]);
    for (const id of [ids.one, ids.two]) {
      const edge = pushed.find((p) => p.projectId === id && p.state === 'disconnected');
      expect(edge, id).toBeDefined();
      expect(edge!.at).toBeLessThan(write!.at);
    }
    expect(manager.statusOf(ids.x)?.state).toBe('connected');
    expect(getProjectOn(db, ids.one)!.connection).toEqual({ ...SPECS.one, host: 'moved.invalid', port: 2222 });
    // Same host id and name; the old identity has no projects now.
    expect(service.list().find((h) => h.hostId === host.hostId)).toMatchObject({
      address: 'deploy@moved.invalid:2222',
      projectIds: [ids.one, ids.two],
      state: 'disconnected',
    });

    // Activating it builds a fresh provider on the new address (no cached session kept the old one).
    await manager.activate(ids.one);
    expect((manager.get(ids.one) as RemoteProvider).agentHostKey()).toBe('deploy@moved.invalid:2222');
    expect(hosts.peek(hostLinkKey({ ...SPECS.one!, host: 'moved.invalid', port: 2222 }))?.status().state).toBe('connected');
  });

  it('consent key unchanged: an edit writes no consent; approvals stay keyed by the typed address, never the host id', async () => {
    const { manager, service, ids } = setupStore();
    await manager.connect(ids.one);
    const scopeOf = (p: RemoteProvider): ConsentScope => ({
      prefix: `${REMOTE_PREFIX}${p.agentHostKey()}:`,
      resolve: async (dir) => dir,
    });
    let settings = { agentConsent: { claude: [], codex: [], pi: [] } } as unknown as AppSettings;
    const store: ConsentStore = { load: () => settings, save: (patch) => (settings = { ...settings, ...patch }) };
    await recordConsent(store, 'claude', '/srv/repo', scopeOf(manager.get(ids.one) as RemoteProvider));
    const before = JSON.stringify(settings);
    expect(before).not.toContain(service.list()[0]!.hostId);

    const host = service.list()[0]!;
    const to = { user: 'deploy', host: 'moved.invalid', port: 22 };
    await service.editAddress(host.hostId, to, service.previewEdit(host.hostId, to).token);
    expect(JSON.stringify(settings)).toBe(before); // nothing written, nothing re-keyed
    await manager.activate(ids.one);
    const moved = manager.get(ids.one) as RemoteProvider;
    // The project's approval was for its old typed address: at the new one it is asked again.
    expect((await checkConsent(store, 'claude', '/srv/repo', scopeOf(moved))).consented).toBe(false);
    // Editing back to the old address finds the approval again (it was never removed).
    const back = { user: 'deploy', host: 'alias-one', port: 22 };
    const preview = service.previewEdit(host.hostId, back);
    await service.editAddress(host.hostId, back, preview.token);
    await manager.connect(ids.one);
    expect((await checkConsent(store, 'claude', '/srv/repo', scopeOf(manager.get(ids.one) as RemoteProvider))).consented).toBe(true);
  });

  it('a host added without a project, edited to another identity, lists the new address under the same id', async () => {
    const { service } = setupStore();
    const added = service.add('Lone', { user: 'deploy', host: 'lone.invalid', port: 22 });
    const to = { user: 'ops', host: 'lone2.invalid', port: 2200 };
    const preview = service.previewEdit(added.hostId, to);
    expect(preview).toMatchObject({ outcome: 'new-identity', projects: [], disconnects: [] });
    await service.editAddress(added.hostId, to, preview.token);
    // Read back from the store (a fresh service over the same rows sees the same).
    expect(Object.fromEntries(listHostAddressesOn(db))).toEqual({
      [added.hostId]: { user: 'ops', host: 'lone2.invalid', port: 2200 },
    });
    const listed = setupStore().service.list().find((h) => h.hostId === added.hostId)!;
    expect(listed).toMatchObject({ name: 'Lone', hue: added.hue, address: 'ops@lone2.invalid:2200', projectIds: [] });
  });

  // projects:get-active restores the persisted active project when nothing is active; the windows call it again
  // when an edit announces the projects changed. "Nothing reconnects by itself" must hold through that path.
  const restore = (manager: SessionManager): Promise<string | null> =>
    activeOrRestore({
      sessions: manager,
      persisted: () => getActiveProjectIdOn(db),
      exists: (id) => getProjectOn(db, id) !== null,
    });
  const connectCalls = (wires: FakeHostWire[]): number => wires.reduce((n, w) => n + w.connectCalls.length, 0);
  const moved = { user: 'deploy', host: 'moved.invalid', port: 2222 };

  it('after an edit, a cold-boot restore that had failed does not reconnect the remembered project to the new address', async () => {
    let unreachable = true;
    const { manager, service, ids, wires } = setupStore((w) => {
      if (unreachable) w.failWith = new Error('host unreachable');
    });
    setActiveProjectIdOn(db, ids.one);
    expect(await restore(manager)).toBeNull(); // the boot restore failed: nothing active, the id is still remembered
    expect(getActiveProjectIdOn(db)).toBe(ids.one);
    unreachable = false;

    const host = service.list()[0]!;
    const preview = service.previewEdit(host.hostId, moved);
    expect(preview.disconnects).toEqual([]);
    await service.editAddress(host.hostId, moved, preview.token);

    const before = connectCalls(wires);
    expect(await restore(manager)).toBeNull();
    expect(connectCalls(wires)).toBe(before);
    expect(manager.get(ids.one)).toBeUndefined();
    expect(getActiveProjectIdOn(db)).toBeNull();
  });

  it('after an edit, a restore that was still connecting is not made active and nothing reconnects', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held = true;
    const { manager, service, ids, wires } = setupStore((w) => {
      if (held) w.gate = gate;
    });
    setActiveProjectIdOn(db, ids.one);
    const pending = restore(manager); // a boot restore, its SSH handshake held
    expect(manager.get(ids.one)).toBeDefined();
    await vi.waitFor(() => expect(connectCalls(wires)).toBe(1));

    const host = service.list()[0]!;
    const preview = service.previewEdit(host.hostId, moved);
    expect(preview.disconnects).toEqual([ids.one]);
    held = false;
    const edit = service.editAddress(host.hostId, moved, preview.token);
    release();
    await edit;
    expect(await pending).toBeNull();
    expect(manager.activeProjectId()).toBeNull();
    expect(getActiveProjectIdOn(db)).toBeNull();

    const before = connectCalls(wires);
    expect(await restore(manager)).toBeNull();
    expect(connectCalls(wires)).toBe(before);
    expect(manager.get(ids.one)).toBeUndefined();
  });

  it('Remove host over the real store: consent is untouched, the host leaves the list, and Add of the same address works', async () => {
    const { manager, service, ids } = setupStore();
    await manager.connect(ids.one);
    const scopeOf = (p: RemoteProvider): ConsentScope => ({
      prefix: `${REMOTE_PREFIX}${p.agentHostKey()}:`,
      resolve: async (dir) => dir,
    });
    let settings = { agentConsent: { claude: [], codex: [], pi: [] } } as unknown as AppSettings;
    const store: ConsentStore = { load: () => settings, save: (patch) => (settings = { ...settings, ...patch }) };
    await recordConsent(store, 'claude', '/srv/repo', scopeOf(manager.get(ids.one) as RemoteProvider));
    const before = JSON.stringify(settings);
    const projects = listProjectsOn(db);

    const added = service.add('Mistake', { user: 'deploy', host: 'typo.invalid', port: 22 });
    service.remove(added.hostId, added.address);
    expect(service.list().map((h) => h.hostId)).not.toContain(added.hostId);
    expect(listHostAddressesOn(db).size).toBe(0);
    expect(listHostRecordsOn(db).find((r) => r.id === added.hostId)).toMatchObject({ label: null });
    expect(JSON.stringify(settings)).toBe(before); // consent keys (user@host:port) untouched
    expect(listProjectsOn(db)).toEqual(projects);
    expect((await checkConsent(store, 'claude', '/srv/repo', scopeOf(manager.get(ids.one) as RemoteProvider))).consented).toBe(
      true,
    );
    expect(manager.statusOf(ids.one)?.state).toBe('connected'); // other hosts are not disturbed

    const again = service.add(null, { user: 'deploy', host: 'typo.invalid', port: 22 });
    expect(again).toMatchObject({ hostId: added.hostId, hue: added.hue, named: false, projectIds: [] });
  });

  it('Remove host: a project added after the check is seen inside the transaction and nothing is written', () => {
    const { service } = setupStore();
    const added = service.add(null, { user: 'deploy', host: 'late.invalid', port: 22 });
    beforeRemove = () => {
      addProjectOn(db, { label: 'late', connection: spec('late.invalid', '/srv/late') });
    };
    expect(() => service.remove(added.hostId, added.address)).toThrow(/a project uses this host/);
    expect(Object.fromEntries(listHostAddressesOn(db))).toEqual({
      [added.hostId]: { user: 'deploy', host: 'late.invalid', port: 22 },
    });
    expect(service.list().find((h) => h.hostId === added.hostId)?.projectIds).toHaveLength(1);
  });
});
