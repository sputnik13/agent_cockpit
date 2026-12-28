/**
 * The host owns the connection (docs/ARCHITECTURE.md "Shared SSH Connection per Host"): every
 * remote project on one host shares ONE `HostConnection` (one transport consumer,
 * one helper, one dev-environment ensure), each project's status is a projection of
 * the host status and its own link, and a project's disconnect releases only what
 * is its own. Real RemoteProviders, a real SessionManager, the real shared pool
 * over fake physical connections (`fakeHostWire`) and a fake helper with real RPC
 * framing (`fakeHostHelper`). No SSH, no Go.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { okReply, type CallbackReply } from '@shared/callback/protocol';
import type { ConnectionStatus, RemoteConnectionSpec } from '../types';

const hoisted = vi.hoisted(() => ({
  settings: {
    muxPersistScrollback: true,
    muxScrollbackLines: 10_000,
    devEnv: { mode: 'none', memoryMaxMb: 16384 },
  },
  pool: null as unknown,
}));
vi.mock('../../config', () => ({ loadSettings: () => hoisted.settings }));
vi.mock('./transportFactory', async () => {
  const { SharedHostTransport } = await import('./sharedTransport');
  return { createRemoteTransport: () => new SharedHostTransport(hoisted.pool as never) };
});
// Two `~/.ssh/config` aliases of one account (T26); every other host is itself.
vi.mock('./sshConfigResolve', async (importOriginal) => {
  const real = await importOriginal<typeof import('./sshConfigResolve')>();
  return {
    ...real,
    resolveSshTarget: (spec: {
      host: string;
      port: number;
      user: string;
      identityPath?: string;
    }) => ({
      host: spec.host.startsWith('alias-') ? 'real.invalid' : spec.host,
      port: spec.port,
      user: spec.user,
      identityPath: spec.identityPath,
      resolvedHostName: spec.host.startsWith('alias-'),
    }),
  };
});

import { RemoteProvider } from './index';
import { ProviderRegistry } from '../registry';
import { SessionManager } from '../sessionManager';
import { fakeHelperLauncher, noopEnvLauncher, type FakeHostHelperOptions } from './fakeHostHelper';
import { fakeWireFactory, type FakeHostWire } from './fakeHostWire';
import { HOST_CONNECTION_LOST, HostConnectionManager } from './hostConnection';
import { HostLinkPool } from './hostLink';
import type { EnvLauncherContext } from './envLauncher';
import type { SharedHostTransport } from './sharedTransport';
import type { ConnectionMachine } from '../connectionMachine';

const spec = (host: string, remotePath: string): RemoteConnectionSpec => ({
  kind: 'remote',
  host,
  user: 'deploy',
  port: 22,
  remotePath,
});

const SPECS: Record<string, RemoteConnectionSpec> = {
  a: spec('one.invalid', '/srv/a'),
  b: spec('one.invalid', '/srv/b'),
  c: spec('one.invalid', '/srv/c'),
  x: spec('two.invalid', '/srv/x'),
};

let wires: FakeHostWire[];
let launcher: ReturnType<typeof fakeHelperLauncher>;
let envLaunchers: number;
let ensures: number;
let hosts: HostConnectionManager;
let handled: Array<{ projectId: string; request: unknown }>;
const providers: RemoteProvider[] = [];

function setup(
  opts: {
    helper?: FakeHostHelperOptions;
    ensure?: (ctx: EnvLauncherContext) => Promise<void>;
    configureWire?: (wire: FakeHostWire) => void;
  } = {},
): void {
  const factory = fakeWireFactory(opts.configureWire);
  wires = factory.wires;
  hoisted.pool = new HostLinkPool({ createConnection: factory.createConnection });
  launcher = fakeHelperLauncher(opts.helper);
  envLaunchers = 0;
  ensures = 0;
  hosts = new HostConnectionManager({
    createLauncher: launcher.createLauncher,
    createEnvLauncher: (_devEnv, ctx) => {
      envLaunchers += 1;
      return {
        ...noopEnvLauncher(),
        ensure: async () => {
          ensures += 1;
          await opts.ensure?.(ctx);
        },
      };
    },
  });
}

const handleFor =
  (projectId: string) =>
  (request: unknown): CallbackReply => {
    handled.push({ projectId, request });
    return okReply(1, { status: 'dispatched' });
  };

function provider(
  id: string,
  extra: { noCallback?: boolean } = {},
): RemoteProvider {
  const p = new RemoteProvider(id, SPECS[id]!, {
    hosts,
    ...(extra.noCallback ? {} : { handleCallback: handleFor(id) }),
  });
  providers.push(p);
  return p;
}

const machineOf = (p: RemoteProvider): ConnectionMachine =>
  (p as unknown as { machine: ConnectionMachine }).machine;

/** Physical connections opened to `host`. */
const wiresTo = (host: string): FakeHostWire[] =>
  wires.filter((w) => w.connectCalls.some((c) => c.spec.host === host));
const handshakes = (): number => wires.reduce((n, w) => n + w.connectCalls.length, 0);

/** A real SessionManager over real RemoteProviders on the shared host connections. */
function sessions(): {
  manager: SessionManager;
  statuses: Map<string, ConnectionStatus[]>;
} {
  const statuses = new Map<string, ConnectionStatus[]>();
  const registry = new ProviderRegistry();
  registry.register('remote', ({ projectId }) => provider(projectId));
  const manager = new SessionManager(registry, {
    loadSpec: (id) => SPECS[id] ?? null,
    persistActive: () => undefined,
    onStatus: (id, status) => {
      const list = statuses.get(id) ?? [];
      list.push(status);
      statuses.set(id, list);
    },
  });
  return { manager, statuses };
}

/** Push a forwarded callback naming `projectId` on the helper; true when it was answered by that project. */
async function answeredFor(helperIndex: number, projectId: string): Promise<boolean> {
  const helper = launcher.helpers[helperIndex]!;
  const before = handled.length;
  helper.pushEvent('callback', { connId: 1, projectId, request: { v: 1, id: 1, op: 'open' } });
  await vi.waitFor(() => expect(helper.calls('callback.reply').length).toBeGreaterThan(0));
  await new Promise((r) => setImmediate(r));
  return handled.slice(before).some((h) => h.projectId === projectId);
}

beforeEach(() => {
  handled = [];
  for (const level of ['info', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(async () => {
  for (const p of providers.splice(0)) {
    await p.disconnect().catch(() => undefined);
  }
  vi.restoreAllMocks();
});

describe('one host connection per host', () => {
  it('three projects on one host: one handshake, one helper launch, one dev-environment ensure', async () => {
    setup();
    const [a, b, c] = [provider('a'), provider('b'), provider('c')];
    await a.connect();
    await b.connect();
    await c.connect();
    for (const p of [a, b, c]) expect(p.status().state).toBe('connected');
    expect(hosts.size()).toBe(1);
    expect(launcher.helpers).toHaveLength(1);
    expect(envLaunchers).toBe(1);
    expect(ensures).toBe(1);
    expect(handshakes()).toBe(1);
    // Each project bound its own socket on the one helper.
    expect(launcher.helpers[0]!.calls('callback.bind')).toEqual([
      { projectId: 'a' },
      { projectId: 'b' },
      { projectId: 'c' },
    ]);
  });

  it('a project is connected only after the host helper is up and its bind settled', async () => {
    let atBind: string | null = null;
    let a: RemoteProvider | null = null;
    setup({
      helper: {
        onBind: () => {
          atBind = a!.status().state;
        },
      },
    });
    a = provider('a');
    const seen: string[] = [];
    a.onStatusChange((s) => seen.push(s.state));
    await a.connect();
    expect(atBind).toBe('connecting');
    expect(seen).toEqual(['connecting', 'connected']);
  });

  it('a dev-environment change is ensured again on the running host, without a new helper', async () => {
    setup();
    const a = provider('a');
    await a.connect();
    hoisted.settings.devEnv = { mode: 'none', memoryMaxMb: 8192 };
    try {
      const b = provider('b');
      await b.connect();
      expect(ensures).toBe(2);
      expect(launcher.helpers).toHaveLength(1);
    } finally {
      hoisted.settings.devEnv = { mode: 'none', memoryMaxMb: 16384 };
    }
  });

  it('two ~/.ssh/config aliases of one account share the host connection but keep their own consent prefix (T26, partial)', async () => {
    setup();
    SPECS['alias1'] = spec('alias-one', '/srv/p');
    SPECS['alias2'] = spec('alias-two', '/srv/q');
    try {
      expect(hosts.hostFor(SPECS['alias1']!)).toBe(hosts.hostFor(SPECS['alias2']!));
      const one = provider('alias1');
      const two = provider('alias2');
      await one.connect();
      await two.connect();
      expect(launcher.helpers).toHaveLength(1);
      expect(one.agentHostKey()).toBe('deploy@alias-one:22');
      expect(two.agentHostKey()).toBe('deploy@alias-two:22');
    } finally {
      delete SPECS['alias1'];
      delete SPECS['alias2'];
    }
  });
});

describe('switching and disconnecting projects (T7)', () => {
  it('switching among connected projects connects nothing, launches nothing and starts or stops no watch', async () => {
    setup();
    const { manager } = sessions();
    for (const id of ['a', 'b', 'c']) await manager.open(id);
    await vi.waitFor(() => expect(manager.watchSubCount()).toBe(3));
    const helper = launcher.helpers[0]!;
    const before = {
      handshakes: handshakes(),
      helpers: launcher.helpers.length,
      subscribes: helper.calls('watch.subscribe').length,
      unsubscribes: helper.calls('watch.unsubscribe').length,
    };
    for (const id of ['a', 'b', 'c', 'a', 'c', 'b']) await manager.activate(id);
    expect({
      handshakes: handshakes(),
      helpers: launcher.helpers.length,
      subscribes: helper.calls('watch.subscribe').length,
      unsubscribes: helper.calls('watch.unsubscribe').length,
    }).toEqual(before);
    expect(before.subscribes).toBe(3);
    expect(before.unsubscribes).toBe(0);
  });

  it('disconnecting one project keeps the others watching and answering, and unbinds only its socket', async () => {
    setup();
    const { manager } = sessions();
    for (const id of ['a', 'b', 'c']) await manager.open(id);
    await vi.waitFor(() => expect(manager.watchSubCount()).toBe(3));
    const helper = launcher.helpers[0]!;
    const tokenOf = (cwd: string): unknown =>
      helper.calls('watch.subscribe').find((p) => p['cwd'] === cwd)?.['token'];

    await manager.disconnect('b');

    expect(manager.statusOf('b')?.state).toBe('disconnected');
    expect(manager.statusOf('a')?.state).toBe('connected');
    expect(manager.statusOf('c')?.state).toBe('connected');
    expect(manager.watchSubCount()).toBe(2);
    expect(helper.calls('watch.unsubscribe')).toEqual([{ token: tokenOf('/srv/b') }]);
    expect(helper.calls('callback.unbind')).toEqual([{ projectId: 'b' }]);
    // The host helper is still the one helper, alive.
    expect(launcher.helpers).toHaveLength(1);
    expect(helper.launched.client.isClosed).toBe(false);
    expect(await answeredFor(0, 'a')).toBe(true);
    expect(await answeredFor(0, 'b')).toBe(false); // refused: b is no longer bound
    expect(await answeredFor(0, 'c')).toBe(true);
  });

  it('releasing the last project disconnects the host: the helper channel ends', async () => {
    setup();
    const { manager } = sessions();
    for (const id of ['a', 'b']) await manager.open(id);
    const host = hosts.hostFor(SPECS['a']!);
    const helper = launcher.helpers[0]!;
    await manager.close('a');
    expect(host.status().state).toBe('connected');
    expect(helper.launched.client.isClosed).toBe(false);
    await manager.close('b');
    await vi.waitFor(() => expect(helper.launched.client.isClosed).toBe(true));
    expect(host.status().state).toBe('disconnected');
    expect(host.userCount()).toBe(0);
  });

  it('a project that starts connecting while the last other project leaves keeps the host (it is a user from the start)', async () => {
    setup();
    const a = provider('a');
    const b = provider('b');
    await a.connect();
    const connecting = b.connect();
    await a.disconnect();
    await connecting;
    expect(b.status().state).toBe('connected');
    expect(launcher.helpers).toHaveLength(1);
    expect(launcher.helpers[0]!.launched.client.isClosed).toBe(false);
    expect(hosts.hostFor(SPECS['b']!).userCount()).toBe(1);
  });

  it('a project reconnecting later starts the host again with a new helper', async () => {
    setup();
    const a = provider('a');
    await a.connect();
    await a.disconnect();
    await a.connect();
    expect(a.status().state).toBe('connected');
    expect(launcher.helpers).toHaveLength(2);
    expect(launcher.helpers[0]!.launched.client.isClosed).toBe(true);
  });
});

describe('the host connection is lost (T8, reduced)', () => {
  it('every project on the dropped host disconnects once; another host is untouched', async () => {
    setup();
    const { manager, statuses } = sessions();
    for (const id of ['a', 'b', 'x']) await manager.open(id);
    await vi.waitFor(() => expect(manager.watchSubCount()).toBe(3));
    statuses.clear();
    expect(wiresTo('one.invalid')).toHaveLength(1);

    wiresTo('one.invalid')[0]!.drop();

    await vi.waitFor(() => {
      expect(manager.statusOf('a')?.state).toBe('disconnected');
      expect(manager.statusOf('b')?.state).toBe('disconnected');
    });
    for (const id of ['a', 'b']) {
      expect(statuses.get(id)?.map((s) => s.state)).toEqual(['disconnected']);
      expect(manager.statusOf(id)?.detail).toBe(HOST_CONNECTION_LOST);
    }
    expect(manager.watchSubCount()).toBe(1);
    expect(manager.statusOf('x')?.state).toBe('connected');
    expect(statuses.get('x')).toBeUndefined();
    expect(hosts.hostFor(SPECS['x']!).status().state).toBe('connected');
    expect(await answeredFor(1, 'x')).toBe(true);
  });

  it('closing the bridge and the helper channel both throwing on the dead connection keeps no one from the disconnected edge', async () => {
    setup();
    const a = provider('a');
    const b = provider('b');
    await a.connect();
    await b.connect();
    const host = hosts.hostFor(SPECS['a']!);
    // What a channel of a dead SSH connection does when it is ended or closed.
    const dead = (): never => {
      throw new Error('Invalid Zlib instance');
    };
    host.muxBridge().close = dead;
    (launcher.helpers[0]!.launched.channel as { close: () => void }).close = dead;
    const edges: string[] = [];
    host.onStatusChange((status) => edges.push(status.state));

    expect(() => wiresTo('one.invalid')[0]!.drop()).not.toThrow();

    expect(edges).toEqual(['disconnected']);
    expect(host.status().detail).toBe(HOST_CONNECTION_LOST);
    expect(host.isUp()).toBe(false);
    expect(() => host.rpc()).toThrow(/not connected/);
    expect(a.status()).toMatchObject({ state: 'disconnected', detail: HOST_CONNECTION_LOST });
    expect(b.status()).toMatchObject({ state: 'disconnected', detail: HOST_CONNECTION_LOST });
    // Nothing is left behind that keeps the host from connecting again, with a new helper.
    delete (host.muxBridge() as { close?: unknown }).close;
    await new Promise((resolve) => setImmediate(resolve));
    await a.connect();
    expect(a.status().state).toBe('connected');
    expect(host.status().state).toBe('connected');
    expect(launcher.helpers).toHaveLength(2);
    expect(b.status().state).toBe('disconnected');
  });

  it('the helper ending alone (the connection still up) is a host loss too', async () => {
    setup();
    const a = provider('a');
    const b = provider('b');
    await a.connect();
    await b.connect();
    launcher.helpers[0]!.exit();
    await vi.waitFor(() => expect(a.status().state).toBe('disconnected'));
    expect(b.status().state).toBe('disconnected');
    expect(a.status().detail).toBe(HOST_CONNECTION_LOST);
    // Reconnect brings a new helper; the other project stays down until it reconnects.
    await a.connect();
    expect(a.status().state).toBe('connected');
    expect(launcher.helpers).toHaveLength(2);
    expect(b.status().state).toBe('disconnected');
  });

  it('a project that was reconnecting (its mux bridge) ends failed, never stranded', async () => {
    setup();
    const a = provider('a');
    await a.connect();
    // What the mux bridge's onReconnecting hook does on a channel flap.
    machineOf(a).toReconnecting();
    expect(a.status().state).toBe('reconnecting');
    launcher.helpers[0]!.exit();
    await vi.waitFor(() => expect(a.status().state).toBe('failed'));
    expect(a.status().detail).toBe(HOST_CONNECTION_LOST);
    // And it can be reconnected from there.
    await a.connect();
    expect(a.status().state).toBe('connected');
  });

  it('a drop while a project is binding fails that connect, and a later host reconnect by another project does not revive it', async () => {
    let dropDuringBind = true;
    setup({
      helper: {
        onBind: () => {
          if (!dropDuringBind) return;
          dropDuringBind = false;
          wires[0]!.drop();
        },
      },
    });
    const a = provider('a');
    await expect(a.connect()).rejects.toThrow();
    expect(['disconnected', 'failed']).toContain(a.status().state);

    const b = provider('b');
    await b.connect();
    expect(b.status().state).toBe('connected');
    expect(a.status().state).not.toBe('connected');
    expect(launcher.helpers[1]!.calls('callback.bind')).toEqual([{ projectId: 'b' }]);
  });
});

describe('selecting a project the host loss disconnected', () => {
  /** Open a and b on one host and x on another, then drop the first host's connection. */
  async function droppedHost(): Promise<{ manager: SessionManager; statuses: Map<string, ConnectionStatus[]> }> {
    const { manager, statuses } = sessions();
    for (const id of ['a', 'b', 'x']) await manager.open(id);
    wiresTo('one.invalid')[0]!.drop();
    await vi.waitFor(() => {
      expect(manager.statusOf('a')?.state).toBe('disconnected');
      expect(manager.statusOf('b')?.state).toBe('disconnected');
    });
    statuses.clear();
    return { manager, statuses };
  }

  it('projects:activate reconnects the selected project, and only it', async () => {
    setup();
    const { manager, statuses } = await droppedHost();
    const before = handshakes();

    await manager.activate('a');

    expect(manager.statusOf('a')?.state).toBe('connected');
    expect(statuses.get('a')?.at(-1)?.state).toBe('connected');
    expect(manager.activeProjectId()).toBe('a');
    expect(launcher.helpers).toHaveLength(3); // one per host, then a new one for the reconnected host
    expect(handshakes()).toBe(before + 1);
    // The other project on that host was not selected: it stays down until it is.
    expect(manager.statusOf('b')?.state).toBe('disconnected');
    expect(statuses.get('b')).toBeUndefined();
    expect(manager.statusOf('x')?.state).toBe('connected');
  });

  it('nav:set reconnects the selected project in the background', async () => {
    setup();
    const { manager } = await droppedHost();

    await manager.navigate('b');

    expect(manager.activeProjectId()).toBe('b');
    expect(manager.statusOf('b')?.state).toBe('connected');
    expect(manager.statusOf('a')?.state).toBe('disconnected');
  });

  it('a reconnect that fails is one attempt per selection, never retried by itself', async () => {
    let refuse = false;
    setup({
      configureWire: (w) => {
        if (refuse) w.failWith = new Error('connection refused');
      },
    });
    const { manager } = await droppedHost();
    refuse = true;
    const before = handshakes();

    await expect(manager.activate('a')).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(handshakes()).toBe(before + 1);
    expect(manager.statusOf('a')?.state ?? 'disconnected').not.toBe('connected');

    // The next selection is the next (single) attempt.
    refuse = false;
    await manager.navigate('a');
    expect(handshakes()).toBe(before + 2);
    expect(manager.statusOf('a')?.state).toBe('connected');
  });

  it('a failed rebuild through nav:set is one attempt, never retried by itself', async () => {
    let refuse = false;
    setup({
      configureWire: (w) => {
        if (refuse) w.failWith = new Error('connection refused');
      },
    });
    const { manager } = await droppedHost();
    refuse = true;
    const before = handshakes();

    // nav:set never fails for a connect: the outcome is the project's own status.
    await manager.navigate('a').catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(handshakes()).toBe(before + 1);
    expect(manager.activeProjectId()).toBe('a');
    expect(manager.statusOf('a')?.state ?? 'disconnected').not.toBe('connected');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(handshakes()).toBe(before + 1);
  });

  it('a selected project whose mux bridge is reconnecting is left to that reconnect', async () => {
    setup();
    const { manager } = sessions();
    await manager.open('a');
    const live = manager.get('a') as RemoteProvider;
    machineOf(live).toReconnecting();
    const before = handshakes();

    await manager.activate('a');

    expect(manager.get('a')).toBe(live);
    expect(manager.statusOf('a')?.state).toBe('reconnecting');
    expect(handshakes()).toBe(before);
  });
});

describe('the dev environment never refuses the connect', () => {
  it('an ensure() that throws runs the host uncapped: the host and the project connect', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    setup({
      ensure: async () => {
        throw new Error('unexpected');
      },
    });
    const a = provider('a');
    await a.connect();
    expect(a.status().state).toBe('connected');
    expect(hosts.hostFor(SPECS['a']!).status().state).toBe('connected');
    expect(launcher.helpers[0]!.launched.client.isClosed).toBe(false);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('dev-env ensure failed, running uncapped'))).toBe(true);
    warn.mockRestore();
  });

  it('the launcher is given only the transport, the scope unit and the host: no backend, no server to start, no confirm', async () => {
    const seen: EnvLauncherContext[] = [];
    setup({
      ensure: async (ctx) => {
        seen.push(ctx);
      },
    });
    await provider('a').connect();
    expect(seen).toHaveLength(1);
    expect(Object.keys(seen[0]!).sort()).toEqual(['hostLabel', 'scopeUnit', 'transport']);
  });

  it('a second project on the host does not ensure the dev environment again', async () => {
    setup();
    await provider('a').connect();
    await provider('b').connect();
    expect(ensures).toBe(1);
  });
});

/** A gate for the first SSH handshake of the test (later handshakes pass). */
function gatedHandshake(): { configureWire: (w: FakeHostWire) => void; open: () => void } {
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let first = true;
  return {
    configureWire: (w) => {
      if (!first) return;
      first = false;
      w.gate = gate;
    },
    open,
  };
}

const ownTransport = (p: RemoteProvider): SharedHostTransport =>
  (p as unknown as { transport: SharedHostTransport }).transport;

describe('a connect that overtakes the host disconnect of a released connect', () => {
  it('the same project connecting again while the released handshake is still in flight ends connected', async () => {
    const gate = gatedHandshake();
    setup({ configureWire: gate.configureWire });
    const first = provider('a');
    const doomed = first.connect();
    await vi.waitFor(() => expect(wires).toHaveLength(1));
    // Removed or edited (SessionManager.close): the only user releases the host mid-handshake.
    await first.disconnect();
    const again = provider('a');
    const connecting = again.connect();
    gate.open();
    await expect(doomed).rejects.toThrow();
    await connecting;
    expect(again.status().state).toBe('connected');
    expect(hosts.hostFor(SPECS['a']!).status().state).toBe('connected');
    expect(launcher.helpers).toHaveLength(1);
  });

  it('another project on the same host connecting while the released handshake is in flight ends connected', async () => {
    const gate = gatedHandshake();
    setup({ configureWire: gate.configureWire });
    const a = provider('a');
    const doomed = a.connect();
    await vi.waitFor(() => expect(wires).toHaveLength(1));
    await a.disconnect();
    const b = provider('b');
    const connecting = b.connect();
    gate.open();
    await expect(doomed).rejects.toThrow();
    await connecting;
    expect(b.status().state).toBe('connected');
    expect(launcher.helpers[0]!.calls('callback.bind')).toEqual([{ projectId: 'b' }]);
  });
});

describe('ownership of a project callback bind', () => {
  it('bind, bind, then the older unbind: the newer listener stays bound and answering', async () => {
    setup();
    await provider('a').connect();
    const host = hosts.hostFor(SPECS['a']!);
    const handle = handleFor('z');
    const older = await host.bindCallback('z', handle);
    const newer = await host.bindCallback('z', handle);
    older.unbind();
    await new Promise((r) => setImmediate(r));
    const helper = launcher.helpers[0]!;
    expect(helper.calls('callback.unbind')).toEqual([]);
    expect(older.live()).toBe(false);
    expect(newer.live()).toBe(true);
    expect(await answeredFor(0, 'z')).toBe(true);
    newer.unbind();
    await vi.waitFor(() => expect(helper.calls('callback.unbind')).toEqual([{ projectId: 'z' }]));
  });
});

describe('a connect during a pending release', () => {
  it('keeps its own use of the host: the release finishing later does not end it', async () => {
    setup();
    const a = provider('a');
    await a.connect();
    const host = hosts.hostFor(SPECS['a']!);
    // The project's own link drops (the host stays up), and the user reconnects at once.
    ownTransport(a).connectionLost();
    const connecting = a.connect();
    await connecting;
    await new Promise((r) => setTimeout(r, 20));
    expect(a.status().state).toBe('connected');
    expect(host.userCount()).toBe(1);
    expect(host.status().state).toBe('connected');
    expect(launcher.helpers).toHaveLength(1);
    expect(launcher.helpers[0]!.launched.client.isClosed).toBe(false);
  });
});

describe('host connection guards', () => {
  it('several projects connecting at once on a cold host: one ensure, one helper', async () => {
    setup();
    const ps = ['a', 'b', 'c'].map((id) => provider(id));
    await Promise.all(ps.map((p) => p.connect()));
    for (const p of ps) expect(p.status().state).toBe('connected');
    expect(ensures).toBe(1);
    expect(launcher.helpers).toHaveLength(1);
    expect(handshakes()).toBe(1);
  });

  it('an ensure that throws again on a RUNNING host (a dev-env change) leaves the host and its projects up', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let runs = 0;
    setup({
      ensure: async () => {
        runs += 1;
        if (runs > 1) throw new Error('unexpected');
      },
    });
    const a = provider('a');
    await a.connect();
    hoisted.settings.devEnv = { mode: 'none', memoryMaxMb: 4096 };
    try {
      const b = provider('b');
      await b.connect();
      expect(b.status().state).toBe('connected');
      expect(runs).toBe(2);
    } finally {
      hoisted.settings.devEnv = { mode: 'none', memoryMaxMb: 16384 };
      warn.mockRestore();
    }
    expect(a.status().state).toBe('connected');
    expect(hosts.hostFor(SPECS['a']!).status().state).toBe('connected');
    expect(launcher.helpers).toHaveLength(1);
    expect(launcher.helpers[0]!.launched.client.isClosed).toBe(false);
  });

  it('a project-only link drop releases that project (socket, host use) and nothing else', async () => {
    setup();
    const a = provider('a');
    const b = provider('b');
    await a.connect();
    await b.connect();
    const host = hosts.hostFor(SPECS['a']!);
    expect(host.userCount()).toBe(2);
    ownTransport(a).connectionLost();
    await vi.waitFor(() => expect(host.userCount()).toBe(1));
    expect(a.status()).toMatchObject({ state: 'disconnected', detail: HOST_CONNECTION_LOST });
    expect(launcher.helpers[0]!.calls('callback.unbind')).toEqual([{ projectId: 'a' }]);
    expect(b.status().state).toBe('connected');
    expect(host.status().state).toBe('connected');
  });

  it('a helper lost while the dev environment is being ensured rejects that ensure (no stale success)', async () => {
    let helperExited = false;
    setup({
      ensure: async () => {
        if (helperExited) return;
        helperExited = true;
        const helper = launcher.helpers[0]!;
        helper.exit();
        await vi.waitFor(() => expect(helper.launched.client.isClosed).toBe(true));
      },
    });
    const host = hosts.hostFor(SPECS['a']!);
    await expect(host.ensure()).rejects.toThrow();
    expect(host.status().state).not.toBe('connected');
  });

  it('a project that left cannot read through the host another project keeps up', async () => {
    setup();
    const a = provider('a');
    const b = provider('b');
    await a.connect();
    await b.connect();
    await a.disconnect();
    const helper = launcher.helpers[0]!;
    const before = helper.seen.length;
    await expect(a.listWorktrees()).rejects.toThrow(/not connected/);
    await new Promise((r) => setImmediate(r));
    expect(helper.seen.slice(before).filter((s) => s.method !== 'callback.unbind')).toEqual([]);
    expect(b.status().state).toBe('connected');
  });
});
