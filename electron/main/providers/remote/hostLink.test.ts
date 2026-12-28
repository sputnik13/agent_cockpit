/**
 * The shared host pool (HostLink + SharedHostTransport) over fake physical
 * connections; no network. Covers docs/ARCHITECTURE.md "Shared SSH Connection per Host":
 * T1 one handshake for concurrent projects, T2 a second connection past the
 * budget, T3 a refused open marks its connection full and is retried elsewhere
 * (the link-wide limit moves only on corroboration, with a floor, and resets),
 * T4 a project's disconnect closes only its channels, the linger, keepalive,
 * liveness (an unanswered open retires its connection; a reused one is probed),
 * the pool key and target, and the per-consumer drop, abort and no-leak rules.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionState, RemoteConnectionSpec } from '../types';
import { fakeWireFactory, type FakeHostWire } from './fakeHostWire';
import {
  CHANNEL_OPEN_TIMEOUT_MS,
  HostLinkPool,
  LIVENESS_FRESH_MS,
  LIVENESS_PROBE_TIMEOUT_MS,
  SSH_KEEPALIVE,
  hostLinkKey,
} from './hostLink';
import { SharedHostTransport } from './sharedTransport';
import { ChannelOpenRefusedError, RemoteTransportError } from './transportTypes';

const SPEC: RemoteConnectionSpec = {
  kind: 'remote',
  host: 'host.invalid',
  user: 'deploy',
  port: 22,
  remotePath: '/srv/a',
};
const SPEC_B: RemoteConnectionSpec = { ...SPEC, remotePath: '/srv/b' };

let home: string;
let prevHome: string | undefined;
beforeEach(() => {
  // The pool key reads ~/.ssh/config: point it at an empty fixture.
  home = mkdtempSync(join(tmpdir(), 'hostlink-'));
  prevHome = process.env.HOME;
  process.env.HOME = home;
  for (const level of ['info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => undefined);
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.HOME;
  else process.env.HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function setup(opts: { budget?: number; lingerMs?: number; configure?: (w: FakeHostWire) => void } = {}) {
  const factory = fakeWireFactory(opts.configure);
  const pool = new HostLinkPool({
    createConnection: factory.createConnection,
    ...(opts.budget !== undefined ? { budget: opts.budget } : {}),
    ...(opts.lingerMs !== undefined ? { lingerMs: opts.lingerMs } : {}),
  });
  return { pool, wires: factory.wires };
}

function consumer(pool: HostLinkPool): { t: SharedHostTransport; states: ConnectionState[] } {
  const t = new SharedHostTransport(pool);
  const states: ConnectionState[] = [];
  t.onStateChange((s) => states.push(s));
  return { t, states };
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('single flight (T1)', () => {
  it('two projects connecting at once share one handshake; each runs its own helper stream on it', async () => {
    const { pool, wires } = setup();
    const a = consumer(pool);
    const b = consumer(pool);
    await Promise.all([a.t.connect(SPEC), b.t.connect(SPEC_B)]);

    expect(wires).toHaveLength(1);
    expect(wires[0]!.connectCalls).toHaveLength(1);
    expect(a.states).toEqual(['connecting', 'connected']);
    expect(b.states).toEqual(['connecting', 'connected']);

    const helperA = await a.t.execStream('helper a');
    const helperB = await b.t.execStream('helper b');
    expect(helperA).not.toBe(helperB);
    expect(wires[0]!.longLivedOpen()).toBe(2);
  });

  it('a failed handshake fails every waiter with the same error and is not cached', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { pool, wires } = setup({
      configure: (w) => {
        if (w.id === 1) {
          w.gate = gate;
          w.failWith = new RemoteTransportError('auth failed', 'host.invalid', 'auth');
        }
      },
    });
    const a = consumer(pool);
    const b = consumer(pool);
    const pa = a.t.connect(SPEC);
    const pb = b.t.connect(SPEC_B);
    release();
    await expect(pa).rejects.toMatchObject({ phase: 'auth' });
    await expect(pb).rejects.toMatchObject({ phase: 'auth' });
    expect(wires).toHaveLength(1);
    expect(a.t.state()).toBe('failed');
    expect(b.t.state()).toBe('failed');

    // A retry handshakes again (a new connection), it does not replay the failure.
    await a.t.connect(SPEC);
    expect(wires).toHaveLength(2);
    expect(a.t.state()).toBe('connected');
  });

  it('every pooled connection is opened with SSH keepalive', async () => {
    const { pool, wires } = setup();
    await consumer(pool).t.connect(SPEC);
    expect(wires[0]!.connectCalls[0]!.opts?.keepalive).toEqual(SSH_KEEPALIVE);
  });
});

describe('channel budget (T2) and refusal (T3)', () => {
  it('more long-lived channels than the budget open another connection and no open fails', async () => {
    const { pool, wires } = setup({ budget: 2 });
    const a = consumer(pool);
    const b = consumer(pool);
    await Promise.all([a.t.connect(SPEC), b.t.connect(SPEC_B)]);

    await Promise.all([
      a.t.execStream('a1'),
      a.t.execStream('a2'),
      b.t.execStream('b1'),
      b.t.execStream('b2'),
      a.t.execStream('a3'),
    ]);

    // ceil(5 / 2) connections, never more than the budget on any of them.
    expect(wires).toHaveLength(3);
    for (const wire of wires) expect(wire.longLivedOpen()).toBeLessThanOrEqual(2);
    expect(wires.reduce((n, w) => n + w.longLivedOpen(), 0)).toBe(5);
  });

  it('a refusal marks only that connection full and is retried on a new connection; the budget stays', async () => {
    // The server allows 3 sessions per connection, below the assumed 10.
    const { pool, wires } = setup({ configure: (w) => (w.sessionLimit = 3) });
    const a = consumer(pool);
    await a.t.connect(SPEC);
    const link = pool.linkFor(SPEC);
    expect(link.budget()).toBe(8);

    for (let i = 0; i < 3; i += 1) await a.t.execStream(`s${i}`);
    expect(wires).toHaveLength(1);
    const fourth = await a.t.execStream('s3');

    expect(fourth).toBeDefined();
    expect(wires).toHaveLength(2);
    expect(wires[1]!.longLivedOpen()).toBe(1);
    // One refusal is not evidence about the server: the link-wide budget is unchanged.
    expect(link.budget()).toBe(8);
    // The refused connection is full: the next opens go to the second one, with no new refusal.
    await a.t.execStream('s4');
    await a.t.exec('true');
    expect(wires).toHaveLength(2);
    expect(wires[0]!.longLivedOpen()).toBe(3);
    expect(wires[1]!.longLivedOpen()).toBe(2);
    // The refusal never touched the consumer's status.
    expect(a.states).toEqual(['connecting', 'connected']);
  });

  it('a second connection refused corroborates the limit, never below the floor; it resets when the link empties', async () => {
    vi.useFakeTimers();
    const { pool, wires } = setup({ lingerMs: 1_000, configure: (w) => (w.sessionLimit = 3) });
    const a = consumer(pool);
    await a.t.connect(SPEC);
    const link = pool.linkFor(SPEC);
    // 3 fill connection 1, the 4th is refused there; 3 more fill connection 2, the 7th is refused there.
    for (let i = 0; i < 7; i += 1) await a.t.execStream(`s${i}`);
    expect(wires).toHaveLength(3);
    // Two connections refused at 3 sessions: the limit is learned, floored at 4 sessions (budget 2).
    expect(link.budget()).toBe(2);

    // Every connection gone: what was learned no longer applies.
    await a.t.disconnect();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(link.liveConnections()).toBe(0);
    expect(link.budget()).toBe(8);
  });

  it('a refusal that is not about capacity fails the open without a retry and teaches nothing', async () => {
    const { pool, wires } = setup({
      configure: (w) => {
        w.sessionLimit = 1;
        w.refuseReason = 3; // SSH_OPEN_UNKNOWN_CHANNEL_TYPE
      },
    });
    const a = consumer(pool);
    await a.t.connect(SPEC);
    await a.t.execStream('helper');
    await expect(a.t.execStream('second')).rejects.toBeInstanceOf(ChannelOpenRefusedError);
    expect(wires).toHaveLength(1);
    expect(pool.linkFor(SPEC).budget()).toBe(8);
    // The connection was not marked full.
    wires[0]!.sessionLimit = Number.POSITIVE_INFINITY;
    await a.t.execStream('third');
    expect(wires).toHaveLength(1);
  });

  it('gives up after a bounded number of refusals, rejecting the open and leaving the project connected', async () => {
    const { pool, wires } = setup({ configure: (w) => (w.sessionLimit = 0) });
    const a = consumer(pool);
    await a.t.connect(SPEC);
    await expect(a.t.execStream('x')).rejects.toBeInstanceOf(ChannelOpenRefusedError);
    expect(wires.length).toBeLessThanOrEqual(3);
    expect(a.t.state()).toBe('connected');
  });
});

describe('release and linger (T4)', () => {
  it("one project's disconnect closes only its channels; the other's helper, bridge and execs keep working", async () => {
    const { pool, wires } = setup();
    const a = consumer(pool);
    const b = consumer(pool);
    await Promise.all([a.t.connect(SPEC), b.t.connect(SPEC_B)]);
    const helperA = await a.t.execStream('helper a');
    const bridgeA = await a.t.execStream('bridge a');
    const helperB = await b.t.execStream('helper b');
    const bridgeB = await b.t.execStream('bridge b');

    await a.t.disconnect();
    await flush();

    expect(helperA.stdout.destroyed || helperA.stdout.readableEnded).toBe(true);
    expect(bridgeA.stdout.destroyed || bridgeA.stdout.readableEnded).toBe(true);
    expect(helperB.stdout.destroyed).toBe(false);
    expect(bridgeB.stdout.destroyed).toBe(false);
    expect(wires[0]!.disconnectCalls).toBe(0);
    expect(b.t.state()).toBe('connected');
    expect(b.states).toEqual(['connecting', 'connected']);
    await expect(b.t.exec('true')).resolves.toMatchObject({ code: 0 });
    expect(wires[0]!.longLivedOpen()).toBe(2);
  });

  it('closes the physical connection only after its last user plus the linger, and a reconnect in the linger reuses it', async () => {
    vi.useFakeTimers();
    const { pool, wires } = setup({ lingerMs: 10_000 });
    const a = consumer(pool);
    const b = consumer(pool);
    await a.t.connect(SPEC);
    await b.t.connect(SPEC_B);

    await a.t.disconnect();
    await b.t.disconnect();
    await vi.advanceTimersByTimeAsync(9_000);
    expect(wires[0]!.disconnectCalls).toBe(0);

    // A quick reconnect (the Reconnect button, an idle reap then reactivation) reuses it.
    await a.t.connect(SPEC);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(wires).toHaveLength(1);
    expect(wires[0]!.connectCalls).toHaveLength(1);
    expect(wires[0]!.disconnectCalls).toBe(0);

    await a.t.disconnect();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wires[0]!.disconnectCalls).toBe(1);
    expect(pool.linkFor(SPEC).liveConnections()).toBe(0);
  });

  it('a disconnect while the shared handshake is in flight cancels only that project', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { pool, wires } = setup({ configure: (w) => (w.gate = gate) });
    const a = consumer(pool);
    const b = consumer(pool);
    const pa = a.t.connect(SPEC);
    const pb = b.t.connect(SPEC_B);
    await a.t.disconnect();
    release();
    await expect(pa).rejects.toBeInstanceOf(RemoteTransportError);
    await pb;
    expect(a.t.state()).toBe('disconnected');
    expect(b.t.state()).toBe('connected');
    expect(wires).toHaveLength(1);
  });
});

describe('a pooled connection drops', () => {
  it('every project on it reports disconnected once; no project revives itself', async () => {
    const { pool, wires } = setup();
    const a = consumer(pool);
    const b = consumer(pool);
    await Promise.all([a.t.connect(SPEC), b.t.connect(SPEC_B)]);
    await a.t.execStream('helper a');
    await b.t.execStream('helper b');

    wires[0]!.drop();
    await flush();

    expect(a.states).toEqual(['connecting', 'connected', 'disconnected']);
    expect(b.states).toEqual(['connecting', 'connected', 'disconnected']);
  });

  it('a consumer that throws while it handles the loss keeps no other consumer from being told', async () => {
    const { pool, wires } = setup();
    // The first consumer of the connection fails in its own loss handling (it closed
    // a channel of the dead connection, which threw).
    let told = 0;
    const failing = {
      connectionLost: (): void => {
        told += 1;
        throw new Error('Invalid Zlib instance');
      },
    };
    await pool.linkFor(SPEC).acquire(failing);
    const b = consumer(pool);
    const c = consumer(pool);
    await Promise.all([b.t.connect(SPEC_B), c.t.connect(SPEC)]);
    const helperC = await c.t.execStream('helper c');
    expect(wires).toHaveLength(1);

    // Nothing reaches the connection's own event either.
    expect(() => wires[0]!.drop()).not.toThrow();
    await flush();

    expect(told).toBe(1);
    expect(b.states).toEqual(['connecting', 'connected', 'disconnected']);
    expect(c.states).toEqual(['connecting', 'connected', 'disconnected']);
    expect(helperC.stdin.writableEnded).toBe(true);
    expect(pool.linkFor(SPEC).liveConnections()).toBe(0);
  });

  it('only projects that depend on the dropped connection are affected, and their other channels are closed', async () => {
    const { pool, wires } = setup({ budget: 1 });
    const a = consumer(pool);
    const b = consumer(pool);
    await Promise.all([a.t.connect(SPEC), b.t.connect(SPEC_B)]);
    // Budget 1, one long-lived channel per connection: A's helper on 1 (the shared home), A's bridge on 2,
    // B's bridge on 3, B's helper on 4.
    const helperA = await a.t.execStream('helper a');
    await a.t.execStream('bridge a');
    await b.t.execStream('bridge b');
    const helperB = await b.t.execStream('helper b');
    expect(wires).toHaveLength(4);
    const before = a.states.length;

    wires[2]!.drop();
    await flush();

    expect(b.t.state()).toBe('disconnected');
    expect(a.states.length).toBe(before);
    expect(a.t.state()).toBe('connected');
    // B's helper lived on a connection that is still up: it got EOF instead of being orphaned.
    expect(helperB.stdout.destroyed || helperB.stdout.readableEnded).toBe(true);
    expect(wires[3]!.longLivedOpen()).toBe(0);
    expect(helperA.stdout.destroyed).toBe(false);
  });

  it('a dropped project cannot obtain a channel on a connection another project re-established', async () => {
    const { pool, wires } = setup();
    const a = consumer(pool);
    const b = consumer(pool);
    await Promise.all([a.t.connect(SPEC), b.t.connect(SPEC_B)]);
    wires[0]!.drop();
    await flush();

    // B reconnects: the pool is up again on a new connection.
    await b.t.connect(SPEC_B);
    expect(wires).toHaveLength(2);

    // A's pending reattach (its bridge retrying) must not get a channel.
    await expect(a.t.execStream('bridge a')).rejects.toBeInstanceOf(RemoteTransportError);
    await expect(a.t.exec('true')).rejects.toBeInstanceOf(RemoteTransportError);
    expect(wires[1]!.duplexes).toHaveLength(0);
    expect(wires[1]!.execs).toHaveLength(0);
  });

  it('a channel that finishes opening after its project disconnected is closed, not handed out', async () => {
    const { pool, wires } = setup();
    const a = consumer(pool);
    await a.t.connect(SPEC);
    const pending = a.t.execStream('bridge a');
    const disconnecting = a.t.disconnect();
    await expect(pending).rejects.toBeInstanceOf(RemoteTransportError);
    await disconnecting;
    expect(wires[0]!.longLivedOpen()).toBe(0);
  });
});

describe('liveness', () => {
  it('an open the server never answers retires the connection: its projects disconnect and it is closed', async () => {
    vi.useFakeTimers();
    const { pool, wires } = setup();
    const a = consumer(pool);
    const b = consumer(pool);
    await Promise.all([a.t.connect(SPEC), b.t.connect(SPEC_B)]);
    wires[0]!.hang = true;

    const opening = a.t.execStream('helper a');
    const outcome = opening.then(
      () => 'opened',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(CHANNEL_OPEN_TIMEOUT_MS);

    expect(await outcome).toMatchObject({ phase: 'timeout' });
    expect(a.t.state()).toBe('disconnected');
    expect(b.t.state()).toBe('disconnected');
    // The socket is destroyed, not closed gracefully over the dead link.
    expect(wires[0]!.destroyCalls).toBe(1);
    expect(wires[0]!.disconnectCalls).toBe(0);
    expect(pool.linkFor(SPEC).liveConnections()).toBe(0);

    // The next connect handshakes again instead of reusing the dead link.
    await a.t.connect(SPEC);
    expect(wires).toHaveLength(2);
  });

  it('a Reconnect never reuses a lingering connection that died silently', async () => {
    vi.useFakeTimers();
    const { pool, wires } = setup();
    const a = consumer(pool);
    await a.t.connect(SPEC);
    await a.t.disconnect();
    await vi.advanceTimersByTimeAsync(LIVENESS_FRESH_MS + 1_000);
    // The link died while it lingered; keepalive has not noticed yet.
    wires[0]!.hang = true;

    const connecting = a.t.connect(SPEC);
    await vi.advanceTimersByTimeAsync(LIVENESS_PROBE_TIMEOUT_MS);
    await connecting;

    expect(wires).toHaveLength(2);
    expect(a.t.state()).toBe('connected');
    // The helper opens on the new connection.
    await a.t.execStream('helper a');
    expect(wires[1]!.longLivedOpen()).toBe(1);
    // The unanswering connection is not killed by the probe; with no user it lingers out.
    expect(wires[0]!.destroyCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(wires[0]!.disconnectCalls).toBe(1);
  });

  it('a probe that is not answered never disconnects the projects already on that connection', async () => {
    vi.useFakeTimers();
    const { pool, wires } = setup();
    const a = consumer(pool);
    const b = consumer(pool);
    await Promise.all([a.t.connect(SPEC), b.t.connect(SPEC_B)]);
    await a.t.execStream('helper a');
    await b.t.execStream('helper b');
    await vi.advanceTimersByTimeAsync(LIVENESS_FRESH_MS + 1_000);
    // A stall (Wi-Fi roam, a slow SFTP window) longer than the probe allows.
    wires[0]!.hang = true;

    const c = consumer(pool);
    const connecting = c.t.connect({ ...SPEC, remotePath: '/srv/c' });
    await vi.advanceTimersByTimeAsync(LIVENESS_PROBE_TIMEOUT_MS);
    await connecting;

    expect(wires).toHaveLength(2);
    expect(c.t.state()).toBe('connected');
    expect(a.states).toEqual(['connecting', 'connected']);
    expect(b.states).toEqual(['connecting', 'connected']);
    expect(wires[0]!.destroyCalls + wires[0]!.disconnectCalls).toBe(0);
    expect(wires[0]!.longLivedOpen()).toBe(2);
  });

  it('a connection that answered recently is reused without a probe; an older one is probed first', async () => {
    vi.useFakeTimers();
    const { pool, wires } = setup();
    const a = consumer(pool);
    await a.t.connect(SPEC);
    await a.t.disconnect();
    await a.t.connect(SPEC);
    expect(wires[0]!.execs).toEqual([]);

    await a.t.disconnect();
    await vi.advanceTimersByTimeAsync(LIVENESS_FRESH_MS + 1_000);
    await a.t.connect(SPEC);
    expect(wires[0]!.execs).toEqual(['true']);
    expect(wires).toHaveLength(1);
  });
});

describe('abandoned operations', () => {
  it('a disconnect abandons an exec that never returns, so the connection still closes after the linger', async () => {
    vi.useFakeTimers();
    const { pool, wires } = setup({ lingerMs: 1_000 });
    const a = consumer(pool);
    await a.t.connect(SPEC);
    wires[0]!.stallExec = true;
    const running = a.t.exec('sleep forever');
    const outcome = running.then(
      () => 'returned',
      (err: unknown) => err,
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(wires[0]!.execs).toEqual(['sleep forever']);

    await a.t.disconnect();
    expect(await outcome).toBeInstanceOf(RemoteTransportError);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wires[0]!.disconnectCalls).toBe(1);
  });

  it('a disconnect during an overflow handshake leaves no slot or dependency on the new connection', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const { pool, wires } = setup({ budget: 1, configure: (w) => (w.id === 2 ? (w.gate = gate) : undefined) });
    const a = consumer(pool);
    await a.t.connect(SPEC);
    const helper = await a.t.execStream('helper a');
    // Connection 1 is full: the bridge channel needs connection 2, which is handshaking.
    const opening = a.t.execStream('bridge a');
    await flush();
    expect(wires).toHaveLength(2);
    await a.t.disconnect();
    release();
    await expect(opening).rejects.toBeInstanceOf(RemoteTransportError);
    expect(wires[1]!.longLivedOpen()).toBe(0);
    expect(helper.stdout.destroyed || helper.stdout.readableEnded).toBe(true);

    // Reconnected with its home on connection 1, A does not depend on connection 2.
    await a.t.connect(SPEC);
    wires[1]!.drop();
    await flush();
    expect(a.t.state()).toBe('connected');
  });
});

describe('pool key', () => {
  function sshConfig(text: string): void {
    mkdirSync(join(home, '.ssh'), { recursive: true });
    writeFileSync(join(home, '.ssh', 'config'), text);
  }

  it('two aliases of one account share a key; another identity file or host-key policy does not', () => {
    sshConfig('Host work\n  HostName host.invalid\n  User deploy\n');
    const viaAlias = hostLinkKey({ ...SPEC, host: 'work', user: '' });
    expect(viaAlias).toBe(hostLinkKey(SPEC));
    expect(hostLinkKey({ ...SPEC, identityPath: '/keys/other' })).not.toBe(hostLinkKey(SPEC));
    expect(hostLinkKey(SPEC, { hostKeyPolicy: { tofu: false } })).not.toBe(hostLinkKey(SPEC));
    expect(hostLinkKey({ ...SPEC, port: 2222 })).not.toBe(hostLinkKey(SPEC));
  });

  it('every connection of a link goes to the target resolved when the link was made', async () => {
    sshConfig('Host work\n  HostName host.invalid\n  User deploy\n');
    const { pool, wires } = setup({ budget: 1 });
    const a = consumer(pool);
    await a.t.connect({ ...SPEC, host: 'work', user: '' });
    expect(wires[0]!.connectCalls[0]!.opts?.target).toMatchObject({ host: 'host.invalid', user: 'deploy' });

    // ~/.ssh/config changes while the link is in use; an overflow connection still goes to the keyed host.
    sshConfig('Host work\n  HostName elsewhere.invalid\n  User deploy\n');
    await a.t.execStream('helper');
    await a.t.execStream('bridge');
    expect(wires).toHaveLength(2);
    expect(wires[1]!.connectCalls[0]!.opts?.target).toMatchObject({ host: 'host.invalid', user: 'deploy' });
  });

  it('projects with different identity files never share a connection', async () => {
    const { pool, wires } = setup();
    await consumer(pool).t.connect(SPEC);
    await consumer(pool).t.connect({ ...SPEC_B, identityPath: '/keys/other' });
    expect(wires).toHaveLength(2);
  });
});
