import { PassThrough } from 'node:stream';
import { encode } from '@msgpack/msgpack';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConnectionMachine } from '../connectionMachine';
import type { ConnectionState } from '../types';
import { logger } from '../../logger';
import {
  MuxShutDownError,
  RemoteMuxConnectionManager,
  STABLE_CHANNEL_MS,
  isLiveSessionsRefusal,
  MUX_SHUTDOWN_REFUSED_TEXT,
  shutdownMuxDaemons,
  shutdownMuxLatched,
  wireMuxConnectionStatus,
} from './muxConnection';
import { fakeMuxDaemon } from './fakeMuxDaemon';
import { MuxClientError } from './muxClient';
import type { DuplexChannel } from './transportTypes';

function channel(): DuplexChannel {
  return { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() };
}

function frame(value: unknown): Buffer {
  const payload = encode(value);
  const result = Buffer.alloc(4 + payload.byteLength);
  result.writeUInt32BE(payload.byteLength, 0);
  Buffer.from(payload).copy(result, 4);
  return result;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('RemoteMuxConnectionManager', () => {
  it('increments epoch only after a fresh remote raw channel attaches', async () => {
    vi.useFakeTimers();
    const first = channel();
    const second = channel();
    const opener = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const manager = new RemoteMuxConnectionManager(opener);
    const epochs: number[] = [];
    manager.onAttached.add((epoch) => epochs.push(epoch));

    await manager.open();
    first.stdout.end();
    await vi.advanceTimersByTimeAsync(500);

    expect(opener).toHaveBeenCalledTimes(2);
    expect(epochs).toEqual([1, 2]);
    manager.close();
  });

  it('reconnects only the project whose mux channel flapped', async () => {
    vi.useFakeTimers();
    const projectAFirst = channel();
    const projectASecond = channel();
    const projectBFirst = channel();
    const openA = vi.fn().mockResolvedValueOnce(projectAFirst).mockResolvedValueOnce(projectASecond);
    const openB = vi.fn().mockResolvedValueOnce(projectBFirst);
    const projectA = new RemoteMuxConnectionManager(openA, 'project-a');
    const projectB = new RemoteMuxConnectionManager(openB, 'project-b');
    const epochsA: number[] = [];
    const epochsB: number[] = [];
    projectA.onAttached.add((epoch) => epochsA.push(epoch));
    projectB.onAttached.add((epoch) => epochsB.push(epoch));

    await Promise.all([projectA.open(), projectB.open()]);
    projectAFirst.stdout.end();
    await vi.advanceTimersByTimeAsync(500);

    expect(openA).toHaveBeenCalledTimes(2);
    expect(epochsA).toEqual([1, 2]);
    expect(openB).toHaveBeenCalledOnce();
    expect(epochsB).toEqual([1]);
    projectA.close();
    projectB.close();
  });

  it('restores the full reconnect budget after a successful reattachment', async () => {
    vi.useFakeTimers();
    const first = channel();
    const second = channel();
    const third = channel();
    const opener = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second)
      .mockResolvedValueOnce(third);
    const manager = new RemoteMuxConnectionManager(opener);

    await manager.open();
    first.stdout.end();
    await vi.advanceTimersByTimeAsync(500);
    expect(opener).toHaveBeenCalledTimes(2);

    // The reattached channel stayed up: a later, independent drop starts again at the first delay.
    await vi.advanceTimersByTimeAsync(STABLE_CHANNEL_MS);
    second.stdout.end();
    await vi.advanceTimersByTimeAsync(500);
    expect(opener).toHaveBeenCalledTimes(3);
    manager.close();
  });

  it('a channel that drops right after every attach uses the budget up instead of flapping forever', async () => {
    vi.useFakeTimers();
    // Every channel opens, then the far end closes it at once (a daemon that drops each attach).
    const opener = vi.fn(async () => {
      const c = channel();
      setTimeout(() => c.stdout.end(), 10);
      return c;
    });
    const manager = new RemoteMuxConnectionManager(opener);
    const reconnecting = vi.fn();
    const exhausted = vi.fn();
    manager.onReconnecting = reconnecting;
    manager.onReattachExhausted = exhausted;

    await manager.open();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(exhausted).toHaveBeenCalledOnce();
    // Four scheduled attempts, plus the drop of the last reattached channel reported before the exhaustion.
    expect(reconnecting).toHaveBeenCalledTimes(5);
    expect(opener).toHaveBeenCalledTimes(5);
    manager.close();
  });

  it('reports reconnecting and reattached around a channel-only flap while epochs drive reseeding', async () => {
    vi.useFakeTimers();
    const first = channel();
    const second = channel();
    const opener = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const manager = new RemoteMuxConnectionManager(opener);
    const epochs: number[] = [];
    const reconnecting = vi.fn();
    const reattached = vi.fn();
    manager.onAttached.add((epoch) => epochs.push(epoch));
    manager.onReconnecting = reconnecting;
    manager.onReattached = reattached;

    await manager.open();
    first.stdout.end();
    await vi.advanceTimersByTimeAsync(500);

    expect(reconnecting).toHaveBeenCalledOnce();
    expect(reattached).toHaveBeenCalledOnce();
    expect(epochs).toEqual([1, 2]);
    manager.close();
  });

  it('reports exhaustion after every bounded reconnect attempt fails', async () => {
    vi.useFakeTimers();
    const first = channel();
    const opener = vi
      .fn()
      .mockResolvedValueOnce(first)
      .mockRejectedValue(new Error('remote channel unavailable'));
    const manager = new RemoteMuxConnectionManager(opener);
    const exhausted = vi.fn();
    manager.onReattachExhausted = exhausted;

    await manager.open();
    first.stdout.end();
    await vi.advanceTimersByTimeAsync(20_000);

    expect(opener).toHaveBeenCalledTimes(5);
    expect(exhausted).toHaveBeenCalledOnce();
    manager.close();
  });

  it('does not schedule a reconnect after explicit close', async () => {
    vi.useFakeTimers();
    const first = channel();
    const opener = vi.fn().mockResolvedValue(first);
    const manager = new RemoteMuxConnectionManager(opener);

    await manager.open();
    manager.close();
    first.stdout.end();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(opener).toHaveBeenCalledOnce();
  });

  it('does not schedule a reconnect when a pending reattach fails after explicit close', async () => {
    vi.useFakeTimers();
    const first = channel();
    let rejectReattach!: (error: Error) => void;
    const reattach = new Promise<DuplexChannel>((_resolve, reject) => {
      rejectReattach = reject;
    });
    const opener = vi.fn().mockResolvedValueOnce(first).mockReturnValueOnce(reattach).mockResolvedValue(channel());
    const manager = new RemoteMuxConnectionManager(opener);
    const reconnecting = vi.fn();

    await manager.open();
    first.stdout.end();
    await vi.advanceTimersByTimeAsync(500);
    expect(opener).toHaveBeenCalledTimes(2);
    manager.onReconnecting = reconnecting;
    // The reattach is in flight when the project closes the channel, then fails.
    manager.close();
    rejectReattach(new Error('remote channel unavailable'));
    await vi.advanceTimersByTimeAsync(30_000);

    expect(reconnecting).not.toHaveBeenCalled();
    expect(opener).toHaveBeenCalledTimes(2);
  });

  it('opens a fresh channel after close while an earlier opener is still pending', async () => {
    let releaseFirst!: (value: DuplexChannel) => void;
    const first = new Promise<DuplexChannel>((resolve) => {
      releaseFirst = resolve;
    });
    const second = channel();
    const opener = vi.fn().mockReturnValueOnce(first).mockResolvedValueOnce(second);
    const manager = new RemoteMuxConnectionManager(opener);
    const epochs: number[] = [];
    manager.onAttached.add((epoch) => epochs.push(epoch));

    const stale = manager.open();
    manager.close();
    const fresh = manager.open();
    releaseFirst(channel());
    await Promise.all([stale, fresh]);

    expect(opener).toHaveBeenCalledTimes(2);
    expect(epochs).toEqual([1]);
    manager.close();
  });

  it('does not reconnect after a stolen-session event', async () => {
    vi.useFakeTimers();
    const first = channel();
    const opener = vi.fn().mockResolvedValue(first);
    const manager = new RemoteMuxConnectionManager(opener);
    const stolen: string[] = [];
    manager.onStolen.add((sessionId) => stolen.push(sessionId));

    await manager.open();
    first.stdout.write(frame({ event: 'session.stolen', session_id: 'session-1', by_kind: 'tty' }));
    first.stdout.end();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(stolen).toEqual(['session-1']);
    expect(opener).toHaveBeenCalledOnce();
  });

  describe('explicit shutdown latch', () => {
    it('a held manager neither opens nor reattaches until released', async () => {
      vi.useFakeTimers();
      const first = channel();
      const opener = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(channel());
      const manager = new RemoteMuxConnectionManager(opener);
      const reconnecting = vi.fn();
      manager.onReconnecting = reconnecting;
      await manager.open();

      manager.hold();
      // The channel still works for the shutdown request; the daemon then stops and drops it.
      expect(manager.isOpen()).toBe(true);
      first.stdout.end();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(opener).toHaveBeenCalledOnce();
      expect(reconnecting).not.toHaveBeenCalled();
      await expect(manager.open()).rejects.toBeInstanceOf(MuxShutDownError);
      expect(opener).toHaveBeenCalledOnce();

      manager.release();
      await manager.open();
      expect(opener).toHaveBeenCalledTimes(2);
      manager.close();
    });

    it('hold cancels a pending reattach', async () => {
      vi.useFakeTimers();
      const first = channel();
      const opener = vi.fn().mockResolvedValueOnce(first).mockResolvedValue(channel());
      const manager = new RemoteMuxConnectionManager(opener);
      await manager.open();
      first.stdout.end();
      await vi.advanceTimersByTimeAsync(0);
      manager.hold();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(opener).toHaveBeenCalledOnce();
      manager.close();
    });

    it('an attach already in flight when the hold lands completes (the shutdown is sent on it) but never reattaches', async () => {
      vi.useFakeTimers();
      const first = channel();
      let deliver: (c: DuplexChannel) => void = () => undefined;
      const opener = vi
        .fn()
        .mockImplementationOnce(() => new Promise<DuplexChannel>((resolve) => (deliver = resolve)))
        .mockResolvedValue(channel());
      const manager = new RemoteMuxConnectionManager(opener);
      const opening = manager.open();
      const pending = manager.pendingOpen();
      expect(pending).not.toBeNull();

      manager.hold();
      deliver(first);
      await opening;
      await pending;
      expect(manager.isOpen()).toBe(true);
      expect(first.stdin.writableEnded).toBe(false);

      first.stdout.end();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(opener).toHaveBeenCalledOnce();
      await expect(manager.open()).rejects.toBeInstanceOf(MuxShutDownError);
      manager.close();
    });
  });

  describe('shutdownMuxLatched', () => {
    const terminalsStub = () => ({
      shutdown: vi.fn(async () => {}),
      closeAll: vi.fn(),
    });

    it('awaits an open in flight and sends the shutdown on the channel it attached', async () => {
      const daemon = fakeMuxDaemon();
      const proceed = daemon.gateNextLaunch();
      const manager = new RemoteMuxConnectionManager(() => daemon.launch());
      const opening = manager.open().catch(() => undefined);
      await vi.waitFor(() => expect(daemon.launches).toBe(1));
      let latched: boolean | null = null;
      const outcome = shutdownMuxLatched({
        connection: manager,
        terminals: null,
        setLatched: (v) => (latched = v),
      });
      proceed();
      await expect(outcome).resolves.toBe('stopped');
      await opening;
      expect(daemon.methods).toEqual(['mux.shutdown']);
      expect(daemon.running).toBe(false);
      expect(latched).toBe(true);
      expect(manager.isOpen()).toBe(false);
    });

    it('with no channel and nothing reached, leaves the terminals and the manager as they were', async () => {
      for (const probe of [undefined, async () => null]) {
        const manager = new RemoteMuxConnectionManager(vi.fn());
        const close = vi.spyOn(manager, 'close');
        const terminals = terminalsStub();
        await expect(
          shutdownMuxLatched({ connection: manager, terminals, setLatched: () => undefined, ...(probe ? { probe } : {}) }),
        ).resolves.toBe(probe ? 'not-running' : 'not-open');
        expect(terminals.closeAll).not.toHaveBeenCalled();
        expect(terminals.shutdown).not.toHaveBeenCalled();
        expect(close).not.toHaveBeenCalled();
      }
    });

    it('a probe that stops the daemon closes the terminals and the manager (no retry keeps trying the gone daemon)', async () => {
      const daemon = fakeMuxDaemon();
      (await daemon.launch()).stdin.end();
      const manager = new RemoteMuxConnectionManager(vi.fn());
      const close = vi.spyOn(manager, 'close');
      const terminals = terminalsStub();
      await expect(
        shutdownMuxLatched({
          connection: manager,
          terminals,
          setLatched: () => undefined,
          probe: () => daemon.connectExisting(),
        }),
      ).resolves.toBe('stopped');
      expect(daemon.running).toBe(false);
      expect(terminals.closeAll).toHaveBeenCalledOnce();
      expect(close).toHaveBeenCalledOnce();
    });

    it('a refusal on a live channel lifts this provider\'s latch and rethrows', async () => {
      const daemon = fakeMuxDaemon();
      daemon.refuseShutdown = 'mux shutdown refused while live sessions exist';
      const manager = new RemoteMuxConnectionManager(() => daemon.launch());
      await manager.open();
      const latches: boolean[] = [];
      await expect(
        shutdownMuxLatched({ connection: manager, terminals: null, setLatched: (v) => latches.push(v) }),
      ).rejects.toThrow(/refused/);
      expect(latches).toEqual([true, false]);
      await expect(manager.open()).resolves.toBeUndefined();
      manager.close();
    });
  });

  describe('shutdownMuxDaemons (per-daemon settlement)', () => {
    const participant = (projectId: string, key: string, run: () => Promise<'stopped' | 'not-running' | 'not-open'>) => ({
      projectId,
      muxDaemonKey: () => key,
      shutdownMux: vi.fn(run),
      releaseMuxShutdown: vi.fn(),
      latchMuxShutdown: vi.fn(),
    });

    it('keeps every project of a stopped daemon latched and releases every project of a daemon nobody stopped', async () => {
      const a = participant('a', 'host-1', async () => 'stopped');
      const b = participant('b', 'host-1', async () => 'not-open');
      const c = participant('c', 'host-2', async () => {
        throw new Error('mux shutdown refused while live sessions exist');
      });
      const d = participant('d', 'host-2', async () => 'not-open');
      const e = participant('e', 'host-3', async () => 'not-running');

      await expect(shutdownMuxDaemons([a, b, c, d, e])).resolves.toEqual({
        failedProjectIds: [],
        refusedProjectIds: ['c'],
        stopped: true,
        unreached: false,
      });
      expect(a.releaseMuxShutdown).not.toHaveBeenCalled();
      expect(b.releaseMuxShutdown).not.toHaveBeenCalled();
      // a stopped host-1 itself; b reached nothing and is latched by the settlement.
      expect(a.latchMuxShutdown).not.toHaveBeenCalled();
      expect(b.latchMuxShutdown).toHaveBeenCalledOnce();
      // A refusal on host-2 releases d too, although d's own shutdown reached nothing.
      expect(c.releaseMuxShutdown).toHaveBeenCalledOnce();
      expect(d.releaseMuxShutdown).toHaveBeenCalledOnce();
      expect(e.releaseMuxShutdown).toHaveBeenCalledOnce();
      for (const p of [c, d, e]) expect(p.latchMuxShutdown).not.toHaveBeenCalled();
    });

    it('re-latches a project that released itself on a refusal when another project stopped the same daemon', async () => {
      const a = participant('a', 'one', async () => {
        throw new Error('mux shutdown refused while live sessions exist');
      });
      const b = participant('b', 'one', async () => 'stopped');
      await expect(shutdownMuxDaemons([a, b])).resolves.toEqual({
        failedProjectIds: [],
        refusedProjectIds: ['a'],
        stopped: true,
        unreached: false,
      });
      expect(a.latchMuxShutdown).toHaveBeenCalledOnce();
      expect(a.releaseMuxShutdown).not.toHaveBeenCalled();
    });

    it('reports a daemon nobody reached (remote, no channel) apart from one that was not running', async () => {
      await expect(
        shutdownMuxDaemons([participant('r', 'remote', async () => 'not-open')]),
      ).resolves.toEqual({ failedProjectIds: [], refusedProjectIds: [], stopped: false, unreached: true });
      await expect(
        shutdownMuxDaemons([participant('l', 'local', async () => 'not-running')]),
      ).resolves.toEqual({ failedProjectIds: [], refusedProjectIds: [], stopped: false, unreached: false });
    });

    it('reports a refusal apart from a failure, and logs both at WARN with the daemon error', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      try {
        const refused = participant('r', 'one', async () => {
          throw new MuxClientError(MUX_SHUTDOWN_REFUSED_TEXT);
        });
        const broken = participant('f', 'two', async () => {
          throw new Error('mux channel is closed');
        });
        await expect(shutdownMuxDaemons([refused, broken])).resolves.toEqual({
          failedProjectIds: ['f'],
          refusedProjectIds: ['r'],
          stopped: false,
          unreached: false,
        });
        const lines = warn.mock.calls.map((c) => String(c[0]));
        expect(lines.some((l) => l.includes('refused') && l.includes(MUX_SHUTDOWN_REFUSED_TEXT))).toBe(true);
        expect(lines.some((l) => l.includes('failed') && l.includes('mux channel is closed'))).toBe(true);
        // A refusal still releases its daemon's latch.
        expect(refused.releaseMuxShutdown).toHaveBeenCalledOnce();
      } finally {
        warn.mockRestore();
      }
    });

    it('recognizes the daemon refusal text (pinned by the Go test on ErrLiveSessions)', () => {
      expect(MUX_SHUTDOWN_REFUSED_TEXT).toBe('mux shutdown refused while live sessions exist');
      expect(isLiveSessionsRefusal(new MuxClientError(MUX_SHUTDOWN_REFUSED_TEXT))).toBe(true);
      expect(isLiveSessionsRefusal(new Error('mux channel ended'))).toBe(false);
      expect(isLiveSessionsRefusal('mux shutdown refused while live sessions exist')).toBe(false);
    });

    it('starts every shutdown (and so sets every latch) before any of them settles', async () => {
      const order: string[] = [];
      const make = (id: string) =>
        participant(id, 'one', async () => {
          order.push(`start:${id}`);
          await Promise.resolve();
          order.push(`end:${id}`);
          return 'stopped';
        });
      await shutdownMuxDaemons([make('a'), make('b')]);
      expect(order.slice(0, 2)).toEqual(['start:a', 'start:b']);
    });
  });

  describe('a daemon death while consumers re-open on demand', () => {
    /**
     * A stand-in for the mux daemon: each channel it opens stays up until the next attach, which makes the daemon
     * drop the previous client (as a restarted daemon does to a superseded attach). `kill()` drops the live one.
     */
    function daemon(): { opener: () => Promise<DuplexChannel>; kill: () => void; opened: () => number } {
      let live: DuplexChannel | null = null;
      let count = 0;
      return {
        opener: async () => {
          live?.stdout.end();
          count += 1;
          live = channel();
          return live;
        },
        kill: () => {
          live?.stdout.end();
          live = null;
        },
        opened: () => count,
      };
    }

    function wired(
      manager: RemoteMuxConnectionManager,
      scope: 'local' | 'remote' = 'remote',
    ): { machine: ConnectionMachine; states: ConnectionState[] } {
      const machine = new ConnectionMachine('project', 'connected');
      const states: ConnectionState[] = [];
      machine.subscribe((status) => states.push(status.state));
      // The providers' own wiring.
      wireMuxConnectionStatus(manager, machine, scope);
      return { machine, states };
    }

    it('an on-demand open() before the backoff timer yields one reconnecting/connected pair and one client', async () => {
      vi.useFakeTimers();
      const d = daemon();
      const manager = new RemoteMuxConnectionManager(d.opener);
      const { states } = wired(manager);
      await manager.open();

      d.kill();
      await vi.advanceTimersByTimeAsync(200);
      // A consumer (terminal list, acquire) re-opens before the 500 ms backoff elapses.
      await manager.open();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(states).toEqual(['reconnecting', 'connected']);
      expect(d.opened()).toBe(2);
      expect(() => manager.current()).not.toThrow();
      manager.close();
    });

    it('keeps the full budget for the next daemon death once the channel proved stable', async () => {
      vi.useFakeTimers();
      const d = daemon();
      const manager = new RemoteMuxConnectionManager(d.opener);
      const { states } = wired(manager);
      await manager.open();

      d.kill();
      await vi.advanceTimersByTimeAsync(200);
      await manager.open();
      await vi.advanceTimersByTimeAsync(STABLE_CHANNEL_MS + 1_000);
      d.kill();
      await vi.advanceTimersByTimeAsync(500);

      expect(states).toEqual(['reconnecting', 'connected', 'reconnecting', 'connected']);
      manager.close();
    });

    it.each([
      // A local project has no transport: the working channel takes it out of `failed` again.
      ['local', 'connected'],
      // A remote machine leaves `failed` only through the user's reconnect (failed -> connecting).
      ['remote', 'failed'],
    ] as const)(
      'reports exhaustion as failed, and an explicit open() afterwards starts with a fresh budget (%s)',
      async (scope, afterRecovery) => {
        vi.useFakeTimers();
        const warn = vi.spyOn(logger, 'warn');
        // Every channel opens, then the far end closes it at once.
        let flapping = true;
        const opener = vi.fn(async () => {
          const c = channel();
          if (flapping) setTimeout(() => c.stdout.end(), 10);
          return c;
        });
        const manager = new RemoteMuxConnectionManager(opener);
        const { machine } = wired(manager, scope);
        await manager.open();
        await vi.advanceTimersByTimeAsync(60_000);
        expect(machine.current().state).toBe('failed');

        flapping = false;
        await manager.open();
        expect(machine.current().state).toBe(afterRecovery);
        expect(warn.mock.calls.filter(([message]) => String(message).includes('illegal transition'))).toEqual([]);

        const reconnecting = vi.fn();
        manager.onReconnecting = reconnecting;
        const exhausted = vi.fn();
        manager.onReattachExhausted = exhausted;
        const before = opener.mock.calls.length;
        // The re-opened channel drops: a reattach is scheduled, not an immediate exhaustion.
        manager.current().close();
        await vi.advanceTimersByTimeAsync(500);

        expect(exhausted).not.toHaveBeenCalled();
        expect(reconnecting).toHaveBeenCalledOnce();
        expect(opener.mock.calls.length).toBe(before + 1);
        manager.close();
        warn.mockRestore();
      },
    );

    it('a drop of an on-demand channel while the backoff timer is pending reports reconnecting, then one connected', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(logger, 'warn');
      const d = daemon();
      const manager = new RemoteMuxConnectionManager(d.opener);
      const { machine, states } = wired(manager);
      await manager.open();

      d.kill();
      await vi.advanceTimersByTimeAsync(100);
      // A consumer re-opens before the 500 ms backoff elapses, and that channel dies too.
      await manager.open();
      d.kill();
      await vi.advanceTimersByTimeAsync(100);
      // The machine reports the second outage instead of staying `connected` through it.
      expect(machine.current().state).toBe('reconnecting');

      // The still-pending backoff timer performs the reattach.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(states).toEqual(['reconnecting', 'connected', 'reconnecting', 'connected']);
      expect(d.opened()).toBe(3);
      expect(() => manager.current()).not.toThrow();
      expect(warn.mock.calls.filter(([message]) => String(message).includes('illegal transition'))).toEqual([]);
      manager.close();
      warn.mockRestore();
    });
  });
});
