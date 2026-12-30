/**
 * The host owns the mux bridge (docs/ARCHITECTURE.md "Remote mux bridge per host"): every
 * remote project on one host uses ONE bridge channel to the host's daemon (one
 * launch, one epoch, one reattach cycle), each request naming its project; a project
 * that leaves releases only its share. Real RemoteProviders and HostConnections, the
 * real shared pool over fake physical connections (`fakeHostWire`), a fake helper
 * (`fakeHostHelper`) and a fake daemon with real mux framing (`fakeMuxDaemon`), whose
 * bridge rides an exec stream of the host's own transport. No SSH, no Go.
 */
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState, RemoteConnectionSpec } from '../types';

const hoisted = vi.hoisted(() => ({
  settings: {
    muxPersistScrollback: true,
    muxScrollbackLines: 10_000,
    terminalBackend: 'cockpit-mux',
    devEnv: { mode: 'none', memoryMaxMb: 16384 },
  },
  pool: null as unknown,
}));
vi.mock('../../config', () => ({ loadSettings: () => hoisted.settings }));
vi.mock('./transportFactory', async () => {
  const { SharedHostTransport } = await import('./sharedTransport');
  return { createRemoteTransport: () => new SharedHostTransport(hoisted.pool as never) };
});

import { ConnectionMachine } from '../connectionMachine';
import { RemoteProvider } from './index';
import { fakeHelperLauncher, noopEnvLauncher } from './fakeHostHelper';
import { fakeWireFactory, type FakeHostWire } from './fakeHostWire';
import { fakeMuxDaemon, type FakeMuxDaemon } from './fakeMuxDaemon';
import { fakeMuxSocketDaemon } from '../local/fakeMuxSocketDaemon';
import { MUX_STORE_MARKER } from './muxHolders';
import { HostConnectionManager, type HostMuxLauncher } from './hostConnection';
import { HostLinkPool } from './hostLink';
import { HostMuxBridge, type HostMuxView } from './hostMux';
import {
  shutdownMuxDaemons,
  shutdownMuxLatched,
  wireMuxConnectionStatus,
  type MuxShutdownParticipant,
} from './muxConnection';
import type { RemoteTransport } from './transportTypes';
import type { SharedHostTransport } from './sharedTransport';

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
let hosts: HostConnectionManager;
/** One daemon per host (by host name). */
let daemons: Map<string, FakeMuxDaemon>;
/** Every bridge launch, with the wrap of the daemon start it was given. */
let launches: Array<{ host: string; wrapped: string }>;
/** Make the next bridge launches fail (the daemon cannot be reached). */
let failLaunches: boolean;
let wrapDaemonStart: (cmd: string) => string;
const providers: RemoteProvider[] = [];

/** A bridge over an exec stream of the host's transport, to the fake daemon of that host. */
function muxLauncher(host: string) {
  return (transport: RemoteTransport, wrap: (command: string) => string): HostMuxLauncher => ({
    launch: async () => {
      launches.push({ host, wrapped: wrap('cockpit-mux --home ~/.agent-cockpit/mux') });
      if (failLaunches) throw new Error('remote mux daemon did not become ready');
      const stream = await transport.execStream('exec cockpit-mux bridge');
      const daemon = daemons.get(host)!;
      const channel = await daemon.launch();
      // The bridge stream ending (its connection dropped) ends the daemon side, and back.
      stream.stdout.once('end', () => (channel.stdout as PassThrough).end());
      channel.stdin.once('finish', () => stream.stdin.end());
      return { channel };
    },
  });
}

function setup(): void {
  const factory = fakeWireFactory();
  wires = factory.wires;
  hoisted.pool = new HostLinkPool({ createConnection: factory.createConnection });
  daemons = new Map([
    ['one.invalid', fakeMuxDaemon()],
    ['two.invalid', fakeMuxDaemon()],
  ]);
  launches = [];
  failLaunches = false;
  wrapDaemonStart = (cmd) => cmd;
  hosts = new HostConnectionManager({
    createLauncher: fakeHelperLauncher().createLauncher,
    createEnvLauncher: () => ({
      ...noopEnvLauncher(),
      wrapDaemonStart: (cmd: string) => wrapDaemonStart(cmd),
    }),
    createMuxLauncher: (transport, wrap, hostLabel) =>
      muxLauncher(hostLabel.slice(hostLabel.indexOf('@') + 1))(transport, wrap),
  });
}

const daemon = (host = 'one.invalid'): FakeMuxDaemon => daemons.get(host)!;

function provider(id: string): RemoteProvider {
  const p = new RemoteProvider(id, SPECS[id]!, { hosts });
  providers.push(p);
  return p;
}

async function connected(...ids: string[]): Promise<RemoteProvider[]> {
  const list = ids.map(provider);
  for (const p of list) await p.connect();
  return list;
}

/** Every status a project reports from now on. */
function statusesOf(p: RemoteProvider): ConnectionState[] {
  const seen: ConnectionState[] = [];
  p.onStatusChange((s) => seen.push(s.state));
  return seen;
}

/** Every mux epoch a project's view hears from now on. */
function epochsOf(p: RemoteProvider): number[] {
  const seen: number[] = [];
  p.muxConnection().onAttached.add((epoch) => seen.push(epoch));
  return seen;
}

const bridgeOf = (p: RemoteProvider) => hosts.hostFor(SPECS[p.projectId]!).muxBridge();
const ownTransport = (p: RemoteProvider): SharedHostTransport =>
  (p as unknown as { transport: SharedHostTransport }).transport;
/** Project ids the daemon saw on one method, in order. */
const projectsOn = (method: string, host = 'one.invalid'): Array<string | undefined> =>
  daemon(host)
    .requests.filter((r) => r.method === method)
    .map((r) => r.projectId);

beforeEach(() => {
  setup();
  for (const level of ['info', 'warn', 'error'] as const)
    vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.useRealTimers();
  for (const p of providers.splice(0)) await p.disconnect().catch(() => undefined);
  vi.restoreAllMocks();
});

describe('one mux bridge per host', () => {
  it('three projects on one host: one bridge channel and one launch; another host has its own', async () => {
    const [a, b, c, x] = await connected('a', 'b', 'c', 'x');
    for (const p of [a, b, c, x]) await p!.listMuxTopology();
    expect(launches.map((l) => l.host)).toEqual(['one.invalid', 'two.invalid']);
    expect(daemon().launches).toBe(1);
    expect(daemon().openChannels()).toBe(1);
    expect(daemon('two.invalid').openChannels()).toBe(1);
    expect(bridgeOf(a!).userCount()).toBe(3);
    expect(bridgeOf(x!).userCount()).toBe(1);
  });

  it('each request on the shared bridge names its own project (the daemon namespace)', async () => {
    const [a, b] = await connected('a', 'b');
    await a!.listMuxTopology();
    await b!.listMuxTopology();
    await a!.listMuxTopology();
    expect(projectsOn('session.topology')).toEqual(['a', 'b', 'a']);
    expect(daemon().requests.every((r) => r.projectId === 'a' || r.projectId === 'b')).toBe(true);
  });

  it('projects opening the bridge together on a cold host launch the daemon once', async () => {
    const [a, b, c] = await connected('a', 'b', 'c');
    const proceed = daemon().gateNextLaunch();
    const reads = [a!, b!, c!].map((p) => p.listMuxTopology());
    await vi.waitFor(() => expect(daemon().launches).toBe(1));
    proceed();
    await Promise.all(reads);
    expect(launches).toHaveLength(1);
    expect(daemon().openChannels()).toBe(1);
    expect(projectsOn('session.topology').sort()).toEqual(['a', 'b', 'c']);
  });

  it('the daemon start goes through the host dev-environment wrap (the one cap scope)', async () => {
    wrapDaemonStart = (cmd) =>
      `systemd-run --user --scope --unit cockpit-devenv -p MemoryMax=1024M ${cmd}`;
    const [a] = await connected('a');
    await a!.listMuxTopology();
    expect(launches[0]!.wrapped).toBe(
      'systemd-run --user --scope --unit cockpit-devenv -p MemoryMax=1024M cockpit-mux --home ~/.agent-cockpit/mux',
    );
  });

  it('a project that is not connected never reaches the bridge another project keeps up', async () => {
    const [a] = await connected('a');
    await a!.listMuxTopology();
    const b = provider('b');
    await expect(b.listMuxTopology()).rejects.toThrow(/not connected/);
    expect(projectsOn('session.topology')).toEqual(['a']);
    expect(launches).toHaveLength(1);
    // B polled the bridge but never opened it: not a user, so A leaving is the last user leaving.
    expect(bridgeOf(a!).userCount()).toBe(1);
    await a!.disconnect();
    await vi.waitFor(() => expect(daemon().openChannels()).toBe(0));
  });
});

describe('a project leaving the shared bridge', () => {
  it('one project disconnecting keeps the bridge up and the other projects live; the last one closes it', async () => {
    const [a, b] = await connected('a', 'b');
    await a!.listMuxTopology();
    await b!.listMuxTopology();
    const bridge = bridgeOf(a!);

    await a!.disconnect();
    expect(bridge.userCount()).toBe(1);
    expect(daemon().openChannels()).toBe(1);
    await b!.listMuxTopology();
    expect(b!.status().state).toBe('connected');
    expect(launches).toHaveLength(1);

    await b!.disconnect();
    expect(bridge.userCount()).toBe(0);
    await vi.waitFor(() => expect(daemon().openChannels()).toBe(0));
  });

  it('a project that loses only its own link releases its share; the bridge stays up for the rest', async () => {
    const [a, b] = await connected('a', 'b');
    await a!.listMuxTopology();
    await b!.listMuxTopology();
    const bridge = bridgeOf(a!);
    ownTransport(a!).connectionLost();
    await vi.waitFor(() => expect(bridge.userCount()).toBe(1));
    expect(a!.status().state).toBe('disconnected');
    await b!.listMuxTopology();
    expect(daemon().openChannels()).toBe(1);
    expect(launches).toHaveLength(1);
  });

  it('a project that loses its own link detaches its own panes only; on reconnect it finds them again', async () => {
    const [a, b] = await connected('a', 'b');
    await a!.openTerminal({ key: 'term-a', cols: 80, rows: 24 });
    await b!.openTerminal({ key: 'term-b', cols: 80, rows: 24 });
    const pane = (key: string) => [...daemon().panes.values()].find((p) => p.key === key)!;
    expect([pane('term-a').attached, pane('term-b').attached]).toEqual([true, true]);
    expect(pane('term-a').projectId).toBe('a');

    ownTransport(a!).connectionLost();
    await vi.waitFor(() => expect(pane('term-a').attached).toBe(false));
    // Only A's pane was detached, by A; B's stays attached and keeps being polled on the one bridge.
    expect(projectsOn('session.detach')).toEqual(['a']);
    expect(pane('term-b').attached).toBe(true);
    const polledB = daemon().requests.filter((r) => r.method === 'pane.output' && r.projectId === 'b').length;
    await vi.waitFor(() =>
      expect(
        daemon().requests.filter((r) => r.method === 'pane.output' && r.projectId === 'b').length,
      ).toBeGreaterThan(polledB),
    );
    expect(daemon().openChannels()).toBe(1);

    // A reconnects: a reattach-only open finds its pane in its own namespace (no new shell).
    await a!.connect();
    await a!.openTerminal({ key: 'term-a', cols: 80, rows: 24, createIfMissing: false });
    expect(pane('term-a').attached).toBe(true);
    expect(projectsOn('session.create')).toEqual(['a', 'b']);
    expect(daemon().panes.size).toBe(2);
    expect(launches).toHaveLength(1);
  });

  it('a reply or an event that arrives for a project after it left is dropped; the others still get theirs', async () => {
    const [a, b] = await connected('a', 'b');
    await a!.listMuxTopology();
    await b!.listMuxTopology();
    const viewA: HostMuxView = a!.muxConnection();
    const stolenA: string[] = [];
    const stolenB: string[] = [];
    viewA.onStolen.add((id) => stolenA.push(id));
    b!.muxConnection().onStolen.add((id) => stolenB.push(id));
    const reply = daemon().holdNextReply('session.topology');
    const late = a!.listMuxTopology();
    const outcome = late.then(
      () => 'answered',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    await vi.waitFor(() => expect(projectsOn('session.topology')).toEqual(['a', 'b', 'a']));

    await a!.disconnect();
    // Pending for the project that left: rejected at once, never answered later.
    await expect(outcome).resolves.toMatch(/closed/);
    reply();
    daemon().emit({ event: 'session.stolen', session_id: 'session-9', by_kind: 'tty' });
    await vi.waitFor(() => expect(stolenB).toEqual(['session-9']));
    expect(stolenA).toEqual([]);
    await expect(outcome).resolves.toMatch(/closed/);
    await b!.listMuxTopology();
  });
});

describe('the shared bridge drops', () => {
  it('a channel drop reattaches once for the host and re-initializes every project (one epoch each)', async () => {
    const [a, b] = await connected('a', 'b');
    await a!.listMuxTopology();
    await b!.listMuxTopology();
    const epochsA = epochsOf(a!);
    const epochsB = epochsOf(b!);
    const statusA = statusesOf(a!);
    const statusB = statusesOf(b!);
    const host = hosts.hostFor(SPECS['a']!);

    daemon().dropChannels();
    await vi.waitFor(() => expect(epochsB).toEqual([2]), { timeout: 3_000 });
    expect(epochsA).toEqual([2]);
    expect(launches).toHaveLength(2);
    expect(daemon().openChannels()).toBe(1);
    // Every project saw the bridge's cycle on its own machine (existing edges only); the host link did not move.
    expect(statusA).toEqual(['reconnecting', 'connected']);
    expect(statusB).toEqual(['reconnecting', 'connected']);
    expect(host.status().state).toBe('connected');
    await a!.listMuxTopology();
    await b!.listMuxTopology();
  });

  it('a bridge that cannot be reattached fails every project on it; the host stays connected', async () => {
    const [a, b] = await connected('a', 'b');
    await a!.listMuxTopology();
    await b!.listMuxTopology();
    vi.useFakeTimers();
    failLaunches = true;
    daemon().dropChannels();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(a!.status()).toMatchObject({ state: 'failed', detail: 'mux channel lost' });
    expect(b!.status()).toMatchObject({ state: 'failed', detail: 'mux channel lost' });
    expect(hosts.hostFor(SPECS['a']!).status().state).toBe('connected');
    // One reattach cycle for the host (four backoff attempts), not one per project.
    expect(launches.filter((l) => l.host === 'one.invalid')).toHaveLength(1 + 4);
  });

  it('a pane stolen from one project does not stop the bridge for the others: it reattaches', async () => {
    const [a, b] = await connected('a', 'b');
    await a!.listMuxTopology();
    await b!.listMuxTopology();
    const epochsB = epochsOf(b!);
    const stolenA: string[] = [];
    a!.muxConnection().onStolen.add((id) => stolenA.push(id));
    // The daemon tells the client it stole from, then closes that client's whole channel.
    daemon().emit({ event: 'session.stolen', session_id: 'session-a1', by_kind: 'tty' });
    await vi.waitFor(() => expect(stolenA).toEqual(['session-a1']));
    daemon().dropChannels();
    await vi.waitFor(() => expect(epochsB).toEqual([2]), { timeout: 3_000 });
    await b!.listMuxTopology();
    expect(launches).toHaveLength(2);
  });

  it('a host loss closes the bridge with nothing reattached; a reconnect opens a new one on the new connection', async () => {
    const [a, b] = await connected('a', 'b');
    await a!.listMuxTopology();
    await b!.listMuxTopology();
    const scopeBefore = a!.agentListScope();
    wires[0]!.drop();
    await vi.waitFor(() => expect(daemon().openChannels()).toBe(0));
    expect(a!.status().state).toBe('disconnected');
    expect(b!.status().state).toBe('disconnected');
    await new Promise((r) => setTimeout(r, 700));
    expect(launches).toHaveLength(1);

    await a!.connect();
    expect(a!.agentListScope()).not.toBe(scopeBefore);
    await a!.listMuxTopology();
    expect(launches).toHaveLength(2);
    expect(daemon().openChannels()).toBe(1);
    expect(bridgeOf(a!).userCount()).toBe(1);
  });
});

describe('the explicit shutdown latch on a shared bridge', () => {
  it('a project latched by a stopped daemon does not keep another (reconnected) project off the bridge', async () => {
    const [a, b] = await connected('a', 'b');
    await a!.listMuxTopology();
    await b!.listMuxTopology();
    // The Settings shutdown latches every project of the daemon before anything is sent.
    const [outA, outB] = await Promise.all([a!.shutdownMux(), b!.shutdownMux()]);
    expect([outA, outB]).toContain('stopped');
    a!.latchMuxShutdown();
    b!.latchMuxShutdown();
    await expect(a!.listMuxTopology()).rejects.toThrow(/shut down/);
    await expect(b!.listMuxTopology()).rejects.toThrow(/shut down/);
    expect(launches).toHaveLength(1);

    // B connects again (which lifts its latch); A stays latched and does not hold B back.
    await b!.connect();
    await b!.listMuxTopology();
    expect(launches).toHaveLength(2);
    await expect(a!.listMuxTopology()).rejects.toThrow(/shut down/);
  });
});

/** A machine of one project, connected, wired to its view as a remote project's is. */
function machineOn(view: HostMuxView): { machine: ConnectionMachine; states: ConnectionState[] } {
  const machine = new ConnectionMachine(view.projectId, 'connected');
  const states: ConnectionState[] = [];
  machine.subscribe((s) => states.push(s.state));
  wireMuxConnectionStatus(view, machine, 'remote');
  return { machine, states };
}

/** A Settings shutdown participant over one view (as RemoteProvider's shutdown, latch and release use it). */
function participantOf(view: HostMuxView): MuxShutdownParticipant {
  return {
    projectId: view.projectId,
    muxDaemonKey: () => 'remote:deploy@one.invalid',
    shutdownMux: () =>
      shutdownMuxLatched({ connection: view, terminals: null, setLatched: () => undefined, projectId: view.projectId }),
    releaseMuxShutdown: () => view.release(),
    latchMuxShutdown: () => view.close(),
  };
}

describe('the shared bridge reconnect cycle and the shutdown latch', () => {
  /** Two projects attached on one bridge over the fake daemon; `fail` makes every launch fail. */
  async function twoOnABridge() {
    const d = fakeMuxDaemon();
    const ctl = { fail: false, opens: 0 };
    const bridge = new HostMuxBridge(() => {
      ctl.opens += 1;
      return ctl.fail ? Promise.reject(new Error('daemon unreachable')) : d.launch();
    }, 'deploy@one.invalid');
    const a = bridge.view('a', () => true);
    const b = bridge.view('b', () => true);
    const ma = machineOn(a);
    const mb = machineOn(b);
    await a.open();
    await b.open();
    return { d, ctl, bridge, a, b, ma, mb };
  }

  /** Drop the bridge and stop with its reattach launch in flight (gated). */
  async function reattachInFlight(t: Awaited<ReturnType<typeof twoOnABridge>>): Promise<() => void> {
    const proceed = t.d.gateNextLaunch();
    t.d.dropChannels();
    await vi.waitFor(() => expect(t.mb.machine.current().state).toBe('reconnecting'));
    await vi.waitFor(() => expect(t.bridge.pendingOpen()).not.toBeNull(), { timeout: 3_000 });
    return proceed;
  }

  it('a shutdown the daemon refuses during a reattach: every project ends connected on the working bridge', async () => {
    const t = await twoOnABridge();
    t.d.refuseShutdown = 'mux shutdown refused while live sessions exist';
    const proceed = await reattachInFlight(t);
    const done = shutdownMuxDaemons([participantOf(t.a), participantOf(t.b)]);
    proceed();
    const result = await done;
    expect(result).toMatchObject({ stopped: false, failedProjectIds: [], refusedProjectIds: ['a', 'b'] });
    expect(t.ma.states).toEqual(['reconnecting', 'connected']);
    expect(t.mb.states).toEqual(['reconnecting', 'connected']);
    expect(t.a.isOpen()).toBe(true);
    expect(t.b.isHeld()).toBe(false);
    t.bridge.close();
  });

  it('a shutdown that stops the daemon during a reattach: every project ends connected, nothing reattaches', async () => {
    const t = await twoOnABridge();
    const proceed = await reattachInFlight(t);
    const done = shutdownMuxDaemons([participantOf(t.a), participantOf(t.b)]);
    proceed();
    const result = await done;
    expect(result).toMatchObject({ stopped: true, failedProjectIds: [], refusedProjectIds: [] });
    expect(t.ma.machine.current().state).toBe('connected');
    expect(t.mb.machine.current().state).toBe('connected');
    expect(t.ma.states).toEqual(['reconnecting', 'connected']);
    await vi.waitFor(() => expect(t.d.openChannels()).toBe(0));
    // The first open and the one reattach: nothing reopens the bridge of the stopped daemon.
    await new Promise((r) => setTimeout(r, 700));
    expect(t.ctl.opens).toBe(2);
    expect(t.d.running).toBe(false);
    expect(t.bridge.userCount()).toBe(0);
  });

  it('a project latched after the cycle started still hears it end: exhausted fails it with the others', async () => {
    const t = await twoOnABridge();
    vi.useFakeTimers();
    t.ctl.fail = true;
    t.d.dropChannels();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.ma.machine.current().state).toBe('reconnecting');
    // A is latched during the backoff; B is not, so the bridge keeps reattaching until the budget runs out.
    t.a.hold();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(t.mb.machine.current()).toMatchObject({ state: 'failed', detail: 'mux channel lost' });
    expect(t.ma.machine.current()).toMatchObject({ state: 'failed', detail: 'mux channel lost' });
    t.bridge.close();
  });

  it('a project latched before the drop is not told the cycle and does not ride the reattached bridge', async () => {
    const t = await twoOnABridge();
    t.a.hold();
    t.d.dropChannels();
    await vi.waitFor(() => expect(t.mb.states).toEqual(['reconnecting', 'connected']), { timeout: 3_000 });
    expect(t.ma.states).toEqual([]);
    // As with a channel of its own that dropped while latched: nothing open, nothing sent.
    await expect(t.a.open()).rejects.toThrow(/shut down/);
    expect(() => t.a.current()).toThrow(/not open/);
    await t.b.current().request('session.topology', {});
    t.bridge.close();
  });

  it('the end of a cycle is told only to the projects its start was told to', async () => {
    const t = await twoOnABridge();
    t.a.hold();
    // A is `reconnecting` for a reason of its own (another owner of that edge), not the bridge's cycle.
    t.ma.machine.toReconnecting();
    t.d.dropChannels();
    await vi.waitFor(() => expect(t.mb.states).toEqual(['reconnecting', 'connected']), { timeout: 3_000 });
    expect(t.ma.machine.current().state).toBe('reconnecting');
    t.bridge.close();
  });
});

describe('a view of the shared bridge', () => {
  it('is a user only from its first open: one that never opened neither keeps the bridge up nor holds it', async () => {
    const d = fakeMuxDaemon();
    const bridge = new HostMuxBridge(() => d.launch(), 'deploy@one.invalid');
    const a = bridge.view('a', () => true);
    const idle = bridge.view('idle', () => true);
    expect(bridge.userCount()).toBe(0);
    await a.open();
    expect(bridge.userCount()).toBe(1);
    // A latched view that never opened does not count toward holding the bridge: it still reattaches for A.
    idle.hold();
    const epochs: number[] = [];
    a.onAttached.add((epoch) => epochs.push(epoch));
    d.dropChannels();
    await vi.waitFor(() => expect(epochs).toEqual([2]), { timeout: 3_000 });
    a.close();
    await vi.waitFor(() => expect(d.openChannels()).toBe(0));
    expect(bridge.isOpen()).toBe(false);
  });

  it('never opens again once closed (the provider builds a new view)', async () => {
    const d = fakeMuxDaemon();
    const bridge = new HostMuxBridge(() => d.launch(), 'deploy@one.invalid');
    const a = bridge.view('a', () => true);
    const b = bridge.view('b', () => true);
    await a.open();
    a.close();
    await expect(a.open()).rejects.toThrow(/closed/);
    expect(bridge.userCount()).toBe(0);
    b.close();
    await expect(b.open()).rejects.toThrow(/closed/);
    expect(bridge.userCount()).toBe(0);
    await vi.waitFor(() => expect(d.openChannels()).toBe(0));
    expect(d.launches).toBe(1);
    await bridge.view('a', () => true).open();
    expect(d.openChannels()).toBe(1);
    bridge.close();
  });
});

describe('the holder read of a host does not use the bridge', () => {
  /** Every wire of the host answers the read: the probe by `state`, the channel with a daemon holding one session. */
  function holding(state: { probe: { code: number; stdout?: string; stderr?: string }; onProbe?: () => void }) {
    const held = fakeMuxSocketDaemon();
    held.put({
      projectId: 'elsewhere',
      paneId: 'pane-h',
      key: 'h',
      spec: new TextEncoder().encode(JSON.stringify({ v: 1, harness: 'claude', sessionId: 'sess-held', cwd: '/srv/x' })),
      exited: false,
      kind: 'terminal',
    });
    const asked: string[] = [];
    for (const wire of wires) {
      const exec = wire.exec.bind(wire);
      const execStream = wire.execStream.bind(wire);
      wire.exec = async (command, opts) => {
        const result = await exec(command, opts);
        if (!command.includes(MUX_STORE_MARKER)) return result;
        asked.push(command);
        state.onProbe?.();
        return { stdout: '', stderr: '', ...state.probe };
      };
      wire.execStream = async (command = '') => {
        const stream = await execStream(command);
        return command.startsWith('sh -c') && command.includes('bridge') ? held.channel() : stream;
      };
    }
    return { held, asked };
  }
  const nothingAnswers = {
    code: 1,
    stdout: `${MUX_STORE_MARKER}\n`,
    stderr: 'cockpit-mux: connect mux socket: dial unix /h/mux.sock: connect: no such file or directory\n',
  };

  it('reads for a connected project that never opened the bridge, and opens none', async () => {
    setup();
    const [a] = await connected('a');
    holding({ probe: { code: 0 } });
    await expect(a!.harnessWindowSessions()).resolves.toEqual([
      { harness: 'claude', sessionId: 'sess-held', projectId: 'elsewhere', paneId: 'pane-h' },
    ]);
    await expect(a!.harnessWindowsStopped()).resolves.toBe(false);
    expect(launches).toEqual([]);
    expect(daemon().requests).toEqual([]);
    expect(hosts.hostFor(SPECS['a']!).muxBridge().userCount()).toBe(0);
  });

  it('says a stopped daemon with a store, holding nothing', async () => {
    setup();
    const [a] = await connected('a');
    holding({ probe: nothingAnswers });
    await expect(a!.harnessWindowSessions()).resolves.toEqual([]);
    await expect(a!.harnessWindowsStopped()).resolves.toBe(true);
    expect(launches).toEqual([]);
  });

  it('refuses for a project that is not connected, whatever another project of the host does, asking nothing', async () => {
    setup();
    await connected('a');
    const b = provider('b');
    const { asked } = holding({ probe: { code: 0 } });
    await expect(b.harnessWindowSessions()).rejects.toThrow(/not connected/);
    await expect(b.harnessWindowsStopped()).rejects.toThrow(/not connected/);
    expect(asked).toEqual([]);
  });

  it('refuses when the host is not up, asking nothing', async () => {
    setup();
    await connected('a');
    const host = hosts.hostFor(SPECS['a']!);
    const { asked } = holding({ probe: nothingAnswers });
    await host.disconnect();
    await expect(host.harnessWindows()).rejects.toThrow(/^the host .* is not connected$/);
    await expect(host.muxStoppedWithStore()).rejects.toThrow(/^the host .* is not connected$/);
    expect(asked).toEqual([]);
  });

  it.each([
    ['went down', false],
    ['reconnected', true],
  ])('refuses an answer when the host %s under the read', async (_name, reconnect) => {
    setup();
    await connected('a');
    const host = hosts.hostFor(SPECS['a']!);
    // The host's own transport answers "nothing runs" after the connection it was asked on is gone.
    const transport = (host as unknown as { transport: RemoteTransport }).transport;
    vi.spyOn(transport, 'exec').mockImplementationOnce(async () => {
      await host.disconnect();
      if (reconnect) await host.ensure();
      return { stdout: '', stderr: '', ...nothingAnswers };
    });
    await expect(host.harnessWindows()).rejects.toThrow(/connection to .* changed/);
  });
});
