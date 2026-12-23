/**
 * Epoch-driven reattach over the shared host pool (T5 of
 * docs/ARCHITECTURE.md "Shared SSH Connection per Host"), through the real RemoteProvider
 * wiring: projects connect through `connect()` on one host connection (its own
 * SharedHostTransport and a fake helper over the pool), each project's transport is
 * a SharedHostTransport over a pool of fake physical connections, its tmux control
 * manager and the mux bridge manager wired the way the provider wires it. No SSH.
 *
 * The invariant: a control channel or mux bridge that is reopened on a NEW SSH
 * connection of the pool raises a fresh `attached` epoch and nothing else. The
 * project's transport emits no state change, its machine goes connected ->
 * reconnecting -> connected only through the manager hooks (observability), and
 * no other project on the host sees anything. A drop of the shared connection is
 * reported per project, and a dropped project's pending reattach never obtains a
 * channel on a connection another project re-established.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState, RemoteConnectionSpec } from '../types';
import type { TmuxNotification } from '@shared/tmux';

const hoisted = vi.hoisted(() => ({
  settings: {
    deterministicSessionNames: false,
    muxPersistScrollback: true,
    muxScrollbackLines: 10_000,
  },
  pool: null as unknown,
}));
vi.mock('../../config', () => ({ loadSettings: () => hoisted.settings }));
vi.mock('./transportFactory', async () => {
  const { SharedHostTransport } = await import('./sharedTransport');
  return {
    createRemoteTransport: () => new SharedHostTransport(hoisted.pool as never),
  };
});

import { RemoteProvider } from './index';
import { fakeHelperLauncher, noopEnvLauncher } from './fakeHostHelper';
import { fakeWireFactory, type FakeHostWire } from './fakeHostWire';
import { HostConnectionManager } from './hostConnection';
import { HostLinkPool } from './hostLink';
import { RemoteMuxConnectionManager, wireMuxConnectionStatus } from './muxConnection';
import type { ConnectionMachine } from '../connectionMachine';
import type { RemoteTransport } from './transportTypes';

const SPEC: RemoteConnectionSpec = {
  kind: 'remote',
  host: 'host.invalid',
  user: 'deploy',
  port: 22,
  remotePath: '/srv/a',
};

interface Project {
  provider: RemoteProvider;
  transport: RemoteTransport;
  machine: ConnectionMachine;
  /** Transport state events after the project came up. */
  transportEvents: ConnectionState[];
  /** Machine states after the project came up. */
  statuses: string[];
  /** `attached` epochs of the control manager. */
  epochs: number[];
}

let wires: FakeHostWire[];
let hosts: HostConnectionManager;
const projects: Project[] = [];

function usePool(opts: { budget?: number; configure?: (w: FakeHostWire) => void } = {}): void {
  const factory = fakeWireFactory(opts.configure);
  wires = factory.wires;
  hoisted.pool = new HostLinkPool({
    createConnection: factory.createConnection,
    ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
  });
  hosts = new HostConnectionManager({
    createLauncher: fakeHelperLauncher().createLauncher,
    createEnvLauncher: () => noopEnvLauncher(),
  });
}

/**
 * A project brought up by connect(): the host connection (its own transport over
 * the pool, ONE helper stream for the host) and the project's own transport.
 */
async function project(id: string, remotePath: string): Promise<Project> {
  const provider = new RemoteProvider(id, { ...SPEC, remotePath }, { hosts });
  const internals = provider as unknown as {
    transport: RemoteTransport;
    machine: ConnectionMachine;
  };
  const { transport, machine } = internals;
  await provider.connect();
  expect(machine.current().state).toBe('connected');
  const p: Project = {
    provider,
    transport,
    machine,
    transportEvents: [],
    statuses: [],
    epochs: [],
  };
  transport.onStateChange((s) => p.transportEvents.push(s));
  provider.onStatusChange((s) => p.statuses.push(s.state));
  provider.tmuxControl().onNotification((n: TmuxNotification) => {
    if (n.type === 'attached') p.epochs.push(n.epoch);
  });
  projects.push(p);
  return p;
}

beforeEach(() => {
  vi.useFakeTimers();
  for (const level of ['info', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  for (const p of projects.splice(0)) p.provider.tmuxControl().close();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('a control channel reopened on a new pooled connection', () => {
  it('raises a fresh epoch and nothing else; the other project on the host sees nothing', async () => {
    // The server allows 2 sessions per connection: the host's one helper and A's control channel fill it.
    usePool({ configure: (w) => (w.sessionLimit = 2) });
    const a = await project('proj-a', '/srv/a');
    const b = await project('proj-b', '/srv/b');
    await a.provider.tmuxControl().open();
    expect(a.epochs).toEqual([1]);
    expect(wires).toHaveLength(1);

    // A's control channel drops on its own (the connection stays up), and before
    // the reattach B takes the freed session for a terminal.
    wires[0]!.ptys[0]!.drop();
    await b.transport.openShell({ cols: 80, rows: 24 });
    await vi.advanceTimersByTimeAsync(1_000);

    // The reattach was refused on connection 1 and opened on a new connection 2.
    expect(wires).toHaveLength(2);
    expect(wires[1]!.ptys).toHaveLength(1);
    expect(wires[1]!.ptys[0]!.closed).toBe(false);
    expect(a.epochs).toEqual([1, 2]);
    // Nothing else: no transport state change, status only through the manager hooks.
    expect(a.transportEvents).toEqual([]);
    expect(a.statuses).toEqual(['reconnecting', 'connected']);
    expect(a.machine.current().state).toBe('connected');
    // The other project on the host saw nothing at all.
    expect(b.transportEvents).toEqual([]);
    expect(b.statuses).toEqual([]);
    expect(b.epochs).toEqual([]);
    // Two handshakes in all: the pool's original connection and the new one.
    expect(wires.map((w) => w.connectCalls.length)).toEqual([1, 1]);
  });

  it('a mux bridge reopened on a new pooled connection raises a fresh mux epoch and nothing else', async () => {
    usePool({ budget: 1 });
    const a = await project('proj-a', '/srv/a');
    const b = await project('proj-b', '/srv/b');
    // Wired exactly as RemoteProvider.muxConnection() wires its manager (the launcher only adds
    // provisioning in front of the same execStream).
    const bridge = new RemoteMuxConnectionManager(() => a.transport.execStream('bridge'), 'proj-a');
    wireMuxConnectionStatus(bridge, a.machine, 'remote');
    const muxEpochs: number[] = [];
    bridge.onAttached.add((epoch) => muxEpochs.push(epoch));
    await bridge.open();
    expect(muxEpochs).toEqual([1]);
    expect(wires).toHaveLength(2); // the host helper fills connection 1 (budget 1); the bridge went to connection 2

    // The bridge's daemon side ends; before the reattach (500 ms backoff) B fills connection 2.
    wires[1]!.duplexes[0]!.stdout.end();
    await vi.advanceTimersByTimeAsync(10);
    await b.transport.openShell({ cols: 80, rows: 24 });
    expect(wires[1]!.longLivedOpen()).toBe(1);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(wires).toHaveLength(3);
    expect(wires[2]!.duplexes).toHaveLength(1);
    expect(muxEpochs).toEqual([1, 2]);
    expect(a.transportEvents).toEqual([]);
    expect(a.statuses).toEqual(['reconnecting', 'connected']);
    expect(b.transportEvents).toEqual([]);
    expect(b.statuses).toEqual([]);
    bridge.close();
  });
});

describe('the shared connection drops', () => {
  it('each project reports its own disconnect once; a dropped project never reattaches on a connection another re-established', async () => {
    usePool();
    const a = await project('proj-a', '/srv/a');
    const b = await project('proj-b', '/srv/b');
    await a.provider.tmuxControl().open();
    await b.provider.tmuxControl().open();
    expect(wires).toHaveLength(1);

    wires[0]!.drop();
    await vi.advanceTimersByTimeAsync(0);

    expect(a.transportEvents).toEqual(['disconnected']);
    expect(b.transportEvents).toEqual(['disconnected']);
    expect(a.machine.current().state).toBe('disconnected');
    expect(b.machine.current().state).toBe('disconnected');

    // B reconnects: the host comes back on one new handshake (a new helper), the pool is up again.
    await b.provider.connect();
    expect(wires).toHaveLength(2);

    // A's control manager keeps retrying on its backoff schedule; every attempt is refused
    // because A itself is not connected, so it never gets a channel or a new epoch.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wires[1]!.ptyCommands.some((cmd) => cmd.includes('proj-a'))).toBe(false);
    expect(a.epochs).toEqual([1]);
    expect(a.machine.current().state).toBe('disconnected');
    // B's own manager, whose project did reconnect, reattached on the new connection with a fresh epoch.
    expect(wires[1]!.ptyCommands.some((cmd) => cmd.includes('proj-b'))).toBe(true);
    expect(b.epochs).toEqual([1, 2]);
    expect(b.statuses.slice(0, 2)).toEqual(['disconnected', 'connecting']);
  });
});
