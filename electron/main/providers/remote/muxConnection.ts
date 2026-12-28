import type { MuxShutdownOutcome } from '@shared/providers/types';
import type { ConnectionMachine } from '../connectionMachine';
import type { DuplexChannel } from './transportTypes';
import { MuxClient } from './muxClient';
import { logger } from '../../logger';

const REATTACH_BACKOFF_MS = [500, 1_000, 2_000, 5_000];
/**
 * How long a reattached channel must stay up before the reconnect budget is restored. A channel that opens and then
 * drops at once (a daemon that closes or dies right after every attach) would otherwise reset the budget on every
 * open and flap reconnecting/connected every 500 ms forever; it now uses the budget up and reports exhaustion.
 */
export const STABLE_CHANNEL_MS = 10_000;

export type MuxChannelOpener = () => Promise<DuplexChannel>;

/** The mux was shut down explicitly: nothing opens a channel (and so starts a daemon) until the next connect. */
export class MuxShutDownError extends Error {
  constructor() {
    super('Cockpit mux was shut down; reconnect the project to start it again');
    this.name = 'MuxShutDownError';
  }
}

/** The reconnect-cycle hooks a channel reports through (see {@link wireMuxConnectionStatus}). */
export interface MuxStatusHooks {
  onReconnecting?: (() => void) | undefined;
  onReattached?: (() => void) | undefined;
  onReattachExhausted?: (() => void) | undefined;
}

/**
 * What a project's mux consumers (its terminal manager, its explicit shutdown, its status wiring) use of a mux
 * channel: a {@link RemoteMuxConnectionManager} of its own (local), or its view of its host's one shared bridge
 * (remote, `HostMuxView` in ./hostMux.ts).
 */
export interface MuxChannel extends MuxStatusHooks {
  open(): Promise<void>;
  isOpen(): boolean;
  pendingOpen(): Promise<void> | null;
  hold(): void;
  release(): void;
  current(): Pick<MuxClient, 'request'>;
  close(): void;
  readonly onAttached: Set<(epoch: number) => void>;
  readonly onStolen: Set<(sessionId: string, byKind?: 'cockpit' | 'tty') => void>;
}

export interface MuxConnectionOptions {
  /**
   * A `session.stolen` event is followed by the daemon closing the whole channel. A channel of one project stops
   * there (the default: it is not reattached until the next explicit open). A host's shared bridge carries every
   * project of the host, so it reattaches as after any drop: the stolen pane stays stolen (its terminal manager
   * marks it and never reattaches it), and every other pane on the host keeps working.
   */
  reattachAfterSteal?: boolean;
}

/**
 * Owns one remote raw mux channel. A fresh channel always creates a fresh
 * MuxClient and increments the epoch, which lets a renderer re-seed from mux
 * state without treating a channel flap as a separate provider connection.
 */
export class RemoteMuxConnectionManager implements MuxChannel {
  private client: MuxClient | null = null;
  private opening: Promise<void> | null = null;
  /** Invalidates an opener that resolves after an explicit close/reopen. */
  private generation = 0;
  private closed = false;
  private epoch = 0;
  private reattachAttempt = 0;
  private reattachTimer: ReturnType<typeof setTimeout> | null = null;
  private stableTimer: ReturnType<typeof setTimeout> | null = null;
  private stolen = false;
  /** The backoff budget ran out; the next explicit open() is a deliberate retry with a fresh budget. */
  private gaveUp = false;
  /**
   * The first attach after a give-up is a recovery: it resets the budget but still reports `onReattached`, or a
   * machine that the exhaustion moved to `failed` would never learn that the channel works again.
   */
  private recoveringFromGaveUp = false;
  /**
   * An explicit mux shutdown latch (see {@link hold}): no open, no attach and no reattach until {@link release}. The
   * daemon stays resident across a disconnect or an app quit; only this explicit path may take it down, and once it
   * has, nothing that opens the channel on demand (a topology read, an agent-pane reconcile or retry, a terminal) may
   * start it again behind the user's back.
   */
  private held = false;
  readonly onAttached = new Set<(epoch: number) => void>();
  readonly onStolen = new Set<(sessionId: string, byKind?: 'cockpit' | 'tty') => void>();
  onReconnecting?: () => void;
  onReattached?: () => void;
  onReattachExhausted?: () => void;

  constructor(
    private readonly openChannel: MuxChannelOpener,
    private readonly projectId = '',
    private readonly options: MuxConnectionOptions = {},
  ) {}

  async open(): Promise<void> {
    if (this.client || this.opening) return this.opening ?? Promise.resolve();
    if (this.held) throw new MuxShutDownError();
    this.closed = false;
    this.stolen = false;
    if (this.gaveUp) {
      this.gaveUp = false;
      this.reattachAttempt = 0;
      this.recoveringFromGaveUp = true;
    }
    return this.ensureOpen();
  }

  /** Whether a channel is attached right now. */
  isOpen(): boolean {
    return this.client !== null;
  }

  /** The open (or launch) in flight right now, if any; a held manager still lets it attach. */
  pendingOpen(): Promise<void> | null {
    return this.opening;
  }

  /**
   * Latch an explicit shutdown: from now on open() rejects with {@link MuxShutDownError} instead of launching, a
   * channel that drops (the daemon stopping) is not reattached, and a pending reattach is cancelled. A channel that is
   * still attached keeps working, and an attach already in flight completes, so the shutdown request can be sent on it.
   */
  hold(): void {
    this.held = true;
    if (this.reattachTimer) clearTimeout(this.reattachTimer);
    this.reattachTimer = null;
  }

  /** Lift the shutdown latch (the project connects again explicitly, or the daemon refused to stop). */
  release(): void {
    this.held = false;
  }

  current(): MuxClient {
    if (!this.client) throw new Error('mux channel is not open');
    return this.client;
  }

  close(): void {
    this.generation += 1;
    this.closed = true;
    // An explicit close is a teardown, not an outage: the next open() is a first attach again.
    this.recoveringFromGaveUp = false;
    if (this.reattachTimer) clearTimeout(this.reattachTimer);
    this.reattachTimer = null;
    this.clearStableTimer();
    this.client?.close();
    this.client = null;
    // A launch attempt can be waiting on a remote bridge while its caller
    // deliberately resets the channel for a lifecycle mutation. It must not
    // keep the next open() pinned to the old promise.
    this.opening = null;
  }

  private ensureOpen(): Promise<void> {
    if (this.opening) return this.opening;
    const opening = this.attach(this.generation);
    this.opening = opening;
    const clearOpening = (): void => {
      // A stale opener is allowed to finish, but never clears a newer open.
      if (this.opening === opening) this.opening = null;
    };
    // Observe both outcomes without manufacturing an unhandled rejection for
    // a reconnect that its scheduler intentionally retries.
    void opening.then(clearOpening, clearOpening);
    return opening;
  }

  private async attach(generation: number): Promise<void> {
    const channel = await this.openChannel();
    if (this.closed || generation !== this.generation) {
      channel.stdin.end();
      return;
    }
    const wasReattaching = this.reattachAttempt > 0 || this.recoveringFromGaveUp;
    this.recoveringFromGaveUp = false;
    const client = new MuxClient(channel, this.projectId);
    this.client = client;
    client.onClose(() => {
      // Only the CURRENT client's loss is a disconnect. A client this manager already replaced (or one a stale
      // attach left behind) closing is not, and scheduling from it re-entered the reconnect cycle: each superseded
      // close reported reconnecting again and consumed the budget until it ran out with the channel up.
      if (this.client !== client) return;
      this.client = null;
      // A channel that drops before it proved stable keeps consuming the budget it was opened under.
      this.clearStableTimer();
      // A held channel dropping is the daemon stopping on an explicit shutdown (this project's, or another project's
      // of the same daemon): not an outage, and reattaching would start the daemon again.
      if (!this.closed && !this.stolen && !this.held) this.scheduleReattach();
    });
    client.onEvent((event) => {
      if (event.event !== 'session.stolen') return;
      if (!this.options.reattachAfterSteal) {
        this.stolen = true;
        if (this.reattachTimer) clearTimeout(this.reattachTimer);
        this.reattachTimer = null;
      }
      for (const handler of this.onStolen) handler(event.session_id, event.by_kind);
    });
    client.open();
    this.epoch += 1;
    if (wasReattaching) {
      // A channel that stays up is a new stable baseline: retaining the previous failure count would make
      // independent future disconnects consume an ever-smaller portion of the finite reconnect budget. Only a
      // channel that stays up proves that; one that drops at once must not restore the budget (see STABLE_CHANNEL_MS).
      this.clearStableTimer();
      this.stableTimer = setTimeout(() => {
        this.stableTimer = null;
        if (this.client === client) this.reattachAttempt = 0;
      }, STABLE_CHANNEL_MS);
      this.stableTimer.unref?.();
      this.onReattached?.();
    }
    for (const handler of this.onAttached) handler(this.epoch);
  }

  private clearStableTimer(): void {
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.stableTimer = null;
  }

  private scheduleReattach(): void {
    // An attach that fails after close() or an explicit shutdown (its catch lands here) must not start a new cycle.
    if (this.closed || this.held) return;
    if (this.reattachTimer) {
      // An on-demand open() restored the channel (reporting `connected`) before the pending backoff elapsed, and
      // that channel dropped too. The pending timer performs the reattach; report the outage so the machine is not
      // left `connected` through it and the timer's attach reports reconnecting->connected, never connected->connected.
      this.onReconnecting?.();
      return;
    }
    if (this.reattachAttempt >= REATTACH_BACKOFF_MS.length) {
      this.gaveUp = true;
      // The channel that just dropped may have been a reattached one, which reported `connected`; `failed` is legal
      // only from `reconnecting`, so report the drop first (a machine already reconnecting coalesces it).
      this.onReconnecting?.();
      this.onReattachExhausted?.();
      return;
    }
    this.onReconnecting?.();
    const delay = REATTACH_BACKOFF_MS[this.reattachAttempt++]!;
    this.reattachTimer = setTimeout(() => {
      this.reattachTimer = null;
      // An on-demand open() can restore the channel before the backoff elapses; a second attach over it would
      // replace a live client (single-flight). An attach still in flight is joined by ensureOpen().
      if (this.client) return;
      this.ensureOpen().catch(() => this.scheduleReattach());
    }, delay);
    this.reattachTimer.unref?.();
  }
}

/**
 * Surfaces a mux channel's reconnect cycle through the project's ConnectionMachine.
 *
 * - `local`: the project has no transport lifecycle, so the mux daemon is the only thing that can take it out of
 *   `connected`, and a working channel (a reattach, or the first attach after a give-up) always short-circuits it
 *   back to `connected`, including from `failed`.
 * - `remote`: the machine also tracks the SSH transport and helper, so each report is applied only on its legal edge
 *   (`connected`/`reconnecting` -> `reconnecting`, `reconnecting` -> `connected`/`failed`). A remote machine left
 *   `failed` by an exhausted channel stays `failed` until the user reconnects (`failed` -> `connecting`), even when
 *   an on-demand open() later restores the channel; that report is a silent no-op, not an illegal-transition warning.
 */
export function wireMuxConnectionStatus(
  manager: MuxStatusHooks,
  machine: ConnectionMachine,
  scope: 'local' | 'remote',
): void {
  if (scope === 'local') {
    manager.onReconnecting = () => machine.toReconnecting();
    manager.onReattached = () => machine.shortCircuitConnected();
    manager.onReattachExhausted = () => machine.toFailed('local cockpit-mux daemon lost');
    return;
  }
  const state = (): string => machine.current().state;
  manager.onReconnecting = () => {
    if (state() === 'connected' || state() === 'reconnecting') machine.toReconnecting();
  };
  manager.onReattached = () => {
    if (state() === 'reconnecting') machine.toConnected();
  };
  manager.onReattachExhausted = () => {
    if (state() === 'reconnecting') machine.toFailed('mux channel lost');
  };
}

/** What a provider's explicit shutdown needs: its channel, its terminals, its latch and (local only) a probe. */
export interface MuxShutdownTarget {
  connection: MuxChannel | null;
  terminals: { shutdown(): Promise<void>; closeAll(): void } | null;
  /** The provider's latch flag (it also holds every channel manager the provider creates while set). */
  setLatched: (latched: boolean) => void;
  /** A channel to a daemon that is already running, WITHOUT starting one; null when none answers. */
  probe?: () => Promise<DuplexChannel | null>;
  projectId?: string;
}

/**
 * A provider's explicit mux shutdown (Settings, "Shut down Cockpit mux"), shared by local and remote projects.
 *
 * The daemon is resident: a disconnect or an app quit only closes the channel. This is the one path
 * that takes it down, and it latches BEFORE anything is sent, synchronously: the provider's flag and the current
 * manager's {@link RemoteMuxConnectionManager.hold}. So nothing that opens the channel on demand starts the daemon
 * again, and a channel the daemon drops while it stops (for this project or another project of the same daemon) is
 * not reattached. Whether the latch STAYS is decided per daemon by {@link shutdownMuxDaemons}.
 *
 * - An open or launch in flight is awaited; the shutdown is then sent on the channel it attached.
 * - The request succeeds, or the channel goes down with it (the daemon stopping): `stopped`.
 * - The daemon answers with a refusal (live sessions) on a channel that is still up: it keeps running and the project
 *   keeps using it, so this provider's latch is lifted and the refusal rethrown.
 * - No channel: a local provider probes the daemon's socket without launching and stops what answers (`stopped`) or
 *   reports `not-running`; a remote one reports `not-open` (nothing was reached). Until the outcome is known nothing
 *   of the provider is touched, so a shutdown that stopped nothing leaves it exactly as it was.
 *
 * On `stopped` the terminals are closed and the manager closed, so nothing (an exit-finalize retry included) keeps
 * trying the channel of a daemon that is gone.
 */
export async function shutdownMuxLatched(target: MuxShutdownTarget): Promise<MuxShutdownOutcome> {
  const { connection, terminals, setLatched } = target;
  setLatched(true);
  connection?.hold();
  const refused = (error: unknown): never => {
    setLatched(false);
    connection?.release();
    throw error;
  };
  const pending = connection?.pendingOpen();
  if (pending) await pending.catch(() => undefined);
  if (connection?.isOpen()) {
    try {
      if (terminals) await terminals.shutdown();
      else await connection.current().request('mux.shutdown', {});
    } catch (error) {
      if (connection.isOpen()) refused(error);
      // The channel went down with the request: the daemon stopped (or is stopping). Nothing reopens it; the terminals
      // stop polling the channel that is gone.
    }
    terminals?.closeAll();
    connection.close();
    return 'stopped';
  }
  if (!target.probe) return 'not-open';
  let channel: DuplexChannel | null;
  try {
    channel = await target.probe();
  } catch {
    channel = null;
  }
  if (!channel) return 'not-running';
  try {
    await shutdownOverChannel(channel, target.projectId ?? '');
  } catch (error) {
    refused(error);
  }
  terminals?.closeAll();
  connection?.close();
  return 'stopped';
}

/** Send `mux.shutdown` on a one-off channel; resolves when the daemon stopped (or dropped the channel stopping). */
async function shutdownOverChannel(channel: DuplexChannel, projectId: string): Promise<void> {
  const client = new MuxClient(channel, projectId);
  let lost = false;
  client.onClose(() => {
    lost = true;
  });
  client.open();
  try {
    await client.request('mux.shutdown', {});
  } catch (error) {
    if (!lost) {
      client.close();
      throw error;
    }
  }
  client.close();
}

/**
 * The daemon's refusal of `mux.shutdown` while a pane is live (`ErrLiveSessions`, cockpit-mux/daemon/operations.go).
 * The mux protocol carries a response error as text only (`Response.Error`), with no code, so this is the one place
 * that recognizes it by that stable text; `muxConnection.test.ts` and the Go `TestShutdown...` pin the text on both sides.
 */
export const MUX_SHUTDOWN_REFUSED_TEXT = 'mux shutdown refused while live sessions exist';

export function isLiveSessionsRefusal(error: unknown): boolean {
  return error instanceof Error && error.message.includes(MUX_SHUTDOWN_REFUSED_TEXT);
}

/** One open project taking part in an explicit shutdown. */
export interface MuxShutdownParticipant {
  projectId: string;
  /** Names the daemon the project's channel reaches: projects with the same key share one daemon. */
  muxDaemonKey(): string;
  shutdownMux(): Promise<MuxShutdownOutcome>;
  releaseMuxShutdown(): void;
  /** Latch as after a stop: the daemon this project uses was stopped by another project's shutdown. */
  latchMuxShutdown(): void;
}

/**
 * The Settings shutdown over every open project. Every participant's shutdown starts in the same synchronous pass, so
 * every latch is set before any request reaches a daemon. Then, per daemon (projects sharing a key), this decides,
 * whatever each project concluded on its own: when one of them stopped it, every other project of that daemon is
 * latched again (including one that released itself on a refusal) and drops its channel and terminals, so none
 * starts it again until it is connected again; otherwise (nothing was running, nothing was reached, or the daemon
 * refused) every project of that daemon is released, so a project is never left latched for a daemon nobody
 * stopped.
 */
export async function shutdownMuxDaemons(
  participants: MuxShutdownParticipant[],
): Promise<{ failedProjectIds: string[]; refusedProjectIds: string[]; stopped: boolean; unreached: boolean }> {
  const results = await Promise.all(
    participants.map(async (participant) => {
      const key = participant.muxDaemonKey();
      try {
        return { participant, key, outcome: await participant.shutdownMux() };
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        if (isLiveSessionsRefusal(error)) {
          logger.warn(`cockpit-mux shutdown refused for project ${participant.projectId}: ${detail}`, 'mux');
          return { participant, key, outcome: 'refused' as const };
        }
        logger.warn(`cockpit-mux shutdown failed for project ${participant.projectId}: ${detail}`, 'mux');
        return { participant, key, outcome: 'failed' as const };
      }
    }),
  );
  const stopped = new Set(results.filter((r) => r.outcome === 'stopped').map((r) => r.key));
  for (const r of results) {
    if (!stopped.has(r.key)) r.participant.releaseMuxShutdown();
    else if (r.outcome !== 'stopped') r.participant.latchMuxShutdown();
  }
  return {
    failedProjectIds: results.filter((r) => r.outcome === 'failed').map((r) => r.participant.projectId),
    // The daemon answered and kept running because it holds live sessions: not a failure to reach or stop it.
    refusedProjectIds: results.filter((r) => r.outcome === 'refused').map((r) => r.participant.projectId),
    stopped: stopped.size > 0,
    // Nothing stopped and nothing failed, but some project could not reach its daemon (remote, no channel).
    unreached: stopped.size === 0 && results.some((r) => r.outcome === 'not-open'),
  };
}
