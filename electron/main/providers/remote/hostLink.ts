/**
 * HostLink — the shared SSH connections of one host identity (step 1 of
 * docs/ARCHITECTURE.md "Shared SSH Connection per Host").
 *
 * Every remote project used to open its own SSH connection. A `HostLink` owns the
 * physical connections of one resolved `(user, host, port, identity file)` plus the
 * host-key policy, and hands out channels on them to its consumers
 * (`SharedHostTransport`, one per project). It never imports `ssh2`: each physical
 * connection is a plain `RemoteTransport` made by the injected factory
 * (`Ssh2Transport` in the app), so the single-ssh2-import boundary holds.
 *
 * Rules (each pinned by hostLink.test.ts):
 * - Single flight: concurrent connects coalesce into one handshake and one
 *   authentication; a failure rejects every waiter with the same error. The
 *   target is resolved once per link and every connection is opened to it.
 * - Budget: a connection carries at most `budget()` long-lived channels (helper
 *   RPC, mux bridge, agent attach, shells), leaving headroom for
 *   short-lived ones (exec probes, SFTP) under the server's session limit. When no
 *   live connection has room, another connection is opened.
 * - Refusal: a capacity refusal (reason administratively-prohibited, connect-failed or
 *   resource-shortage) marks THAT connection full at its current count and the
 *   open is retried elsewhere, at most `MAX_CHANNEL_OPEN_ATTEMPTS` opens in all.
 *   The link-wide limit is lowered only when two connections were refused, never
 *   below `LEARNED_SESSION_LIMIT_FLOOR`, and is forgotten when the link has no
 *   connection left. Any other refusal fails the open and teaches nothing.
 * - Liveness: a channel open that the server does not answer within
 *   `CHANNEL_OPEN_TIMEOUT_MS` retires its connection (it is never offered again,
 *   its dependents are told and its socket is destroyed). A connection reused by
 *   a connect is first probed unless it proved alive in the last
 *   `LIVENESS_FRESH_MS`; a failed probe only skips it for THAT connect (a new
 *   connection is opened instead), so a Reconnect never lands on a link that died
 *   silently, and a slow probe on a busy link never disconnects the projects on it.
 * - Dependencies: a consumer depends on its home connection (chosen at acquire)
 *   and on every connection that carried one of its long-lived channels since it
 *   connected. When one of them drops or is retired, the consumer is told once
 *   (`connectionLost`) and reports `disconnected`, exactly as a per-project
 *   connection drop did before pooling. A drop of a connection that only ran its
 *   short-lived operations fails those operations and nothing else.
 * - Release: a connection is closed after it has had no consumer and no channel
 *   for `lingerMs`, so a quick reconnect reuses it. An abandoned open (its
 *   consumer disconnected) gives its slot back at once and closes whatever opens late.
 */
import { logger } from '../../logger';
import type { RemoteConnectionSpec } from '../types';
import { resolveSshTarget, type ResolvedSshTarget } from './sshConfigResolve';
import {
  ChannelOpenRefusedError,
  RemoteTransportError,
  type RemoteConnectOptions,
  type RemoteTransport,
  type SshKeepalive,
} from './transportTypes';

/**
 * Long-lived channels per connection. OpenSSH allows 10 sessions per connection by
 * default (`MaxSessions`, an assumption about the user's hosts until measured on a
 * real host); 8 leaves room for short-lived exec and SFTP channels.
 */
export const LONG_LIVED_CHANNEL_BUDGET = 8;
/** Channels reserved for short-lived operations under the server's session limit. */
export const SHORT_LIVED_HEADROOM = 2;
/** The learned link-wide session limit never goes below this (budget 2). */
export const LEARNED_SESSION_LIMIT_FLOOR = 4;
/**
 * SSH keepalive for pooled connections: a dead link is detected once per host
 * instead of separately by each consumer's watchdog. Constants pending the
 * real-host measurement: 15 s x 3 declares a silent link dead after about 45-60 s.
 */
export const SSH_KEEPALIVE: SshKeepalive = { intervalMs: 15_000, countMax: 3 };
/** How long an unused connection stays open so a quick reconnect reuses it. */
export const CONNECTION_LINGER_MS = 10_000;
/** Opens of one channel, counting the first, before a refusal is given up on. */
export const MAX_CHANNEL_OPEN_ATTEMPTS = 3;
/** A channel open the server has not answered in this time retires its connection. */
export const CHANNEL_OPEN_TIMEOUT_MS = 20_000;
/** How long the liveness probe of a reused connection may wait for its channel. */
export const LIVENESS_PROBE_TIMEOUT_MS = 5_000;
/** A connection that answered a channel open this recently is reused without a probe. */
export const LIVENESS_FRESH_MS = 5_000;

/** SSH_MSG_CHANNEL_OPEN_FAILURE reasons that mean "no more sessions here". */
const CAPACITY_REFUSAL_REASONS: ReadonlySet<number> = new Set([
  1, // SSH_OPEN_ADMINISTRATIVELY_PROHIBITED
  2, // SSH_OPEN_CONNECT_FAILED (what OpenSSH's sshd sends for a session channel at MaxSessions)
  4, // SSH_OPEN_RESOURCE_SHORTAGE
]);

/** Long-lived channels count against the budget; short-lived ones only against the session limit. */
export type ChannelKind = 'long' | 'short';

/** What the pool tells a consumer. */
export interface LinkConsumer {
  /** A connection this consumer depends on dropped or was retired. Called at most once per loss. */
  connectionLost(): void;
}

/** A channel the pool has counted. `release()` is idempotent and must run when the channel ends. */
export interface ChannelSlot {
  release(): void;
}

/** One channel open requested by a consumer. */
export interface ChannelOpenRequest<T> {
  consumer: LinkConsumer;
  kind: ChannelKind;
  /**
   * Open the channel on `transport`. `opened` may be called when the channel is
   * open before the promise settles (an exec that keeps running); otherwise the
   * promise settling is the answer.
   */
  open: (transport: RemoteTransport, opened: () => void) => Promise<T>;
  /** Close a value that arrived after the request was abandoned. */
  discard: (value: T) => void;
  /** Aborting abandons the request: its slot is released and it rejects with the reason. */
  signal?: AbortSignal;
}

export interface HostLinkDeps {
  /** Makes one physical connection (an unconnected transport). */
  createConnection(): RemoteTransport;
  /** Long-lived channels per connection (defaults to {@link LONG_LIVED_CHANNEL_BUDGET}). */
  budget?: number;
  /** Defaults to {@link CONNECTION_LINGER_MS}. */
  lingerMs?: number;
  /** Defaults to {@link SSH_KEEPALIVE}. */
  keepalive?: SshKeepalive;
  /** Defaults to {@link CHANNEL_OPEN_TIMEOUT_MS}. */
  openTimeoutMs?: number;
  /** Defaults to {@link LIVENESS_PROBE_TIMEOUT_MS}. */
  probeTimeoutMs?: number;
  /** Injected clock (tests). */
  now?: () => number;
}

/** One physical connection and what is counted on it. */
class PooledConnection {
  phase: 'connecting' | 'up' | 'closed' = 'connecting';
  longLived = 0;
  shortLived = 0;
  /** Channels this connection holds at most, once the server refused one more. */
  cap = Number.POSITIVE_INFINITY;
  /** When the server last answered a channel open here (or the handshake finished). */
  lastAliveAt = 0;
  /** The liveness probe in flight, shared by concurrent connects. */
  probing: Promise<boolean> | null = null;
  /** Consumers whose home this is. */
  readonly homes = new Set<LinkConsumer>();
  /**
   * Consumers that have had a long-lived channel here since they connected. Sticky
   * until the consumer releases the link: when a connection dies, its channels'
   * close events and the connection's own close can arrive in either order, so a
   * dependency dropped on channel close could hide the consumer from the loss.
   */
  readonly dependents = new Set<LinkConsumer>();
  lingerTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    readonly id: number,
    readonly transport: RemoteTransport,
  ) {}

  get total(): number {
    return this.longLived + this.shortLived;
  }

  idle(): boolean {
    return this.homes.size === 0 && this.total === 0;
  }

  dependsOn(consumer: LinkConsumer): boolean {
    return this.homes.has(consumer) || this.dependents.has(consumer);
  }
}

/**
 * The pool key: the resolved connection target plus the host-key policy. Two
 * projects that use different keys (or verify the host differently) for one host
 * get different links, so no project gains a credential or a trust decision it did
 * not have. Two aliases resolving to the same account share one link.
 */
function keyOf(target: ResolvedSshTarget, opts?: RemoteConnectOptions): string {
  return JSON.stringify([
    target.user,
    target.host,
    target.port,
    target.identityPath ?? null,
    opts?.hostKeyPolicy?.knownHostsPath ?? null,
    opts?.hostKeyPolicy?.tofu ?? true,
  ]);
}

export function hostLinkKey(spec: RemoteConnectionSpec, opts?: RemoteConnectOptions): string {
  return keyOf(resolveSshTarget(spec), opts);
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new RemoteTransportError('SSH client is not connected', '', 'connect');
}

export class HostLink {
  private readonly connections: PooledConnection[] = [];
  private connecting: Promise<PooledConnection> | null = null;
  private nextId = 1;
  private readonly maxBudget: number;
  private readonly defaultLimit: number;
  /** The server's session limit per connection, lowered only by corroborated refusals. */
  private sessionLimit: number;
  /** Capacity refusals seen since the link last had no connection: connection id -> channels open then. */
  private readonly refusals = new Map<number, number>();
  private readonly lingerMs: number;
  private readonly keepalive: SshKeepalive;
  private readonly openTimeoutMs: number;
  private readonly probeTimeoutMs: number;
  private readonly now: () => number;

  constructor(
    readonly label: string,
    private readonly deps: HostLinkDeps,
    /** The spec, options and resolved target every connection of this link is opened with. */
    private readonly connectWith: {
      spec: RemoteConnectionSpec;
      opts: RemoteConnectOptions | undefined;
      target: ResolvedSshTarget;
    },
  ) {
    this.maxBudget = Math.max(1, deps.budget ?? LONG_LIVED_CHANNEL_BUDGET);
    this.defaultLimit = this.maxBudget + SHORT_LIVED_HEADROOM;
    this.sessionLimit = this.defaultLimit;
    this.lingerMs = deps.lingerMs ?? CONNECTION_LINGER_MS;
    this.keepalive = deps.keepalive ?? SSH_KEEPALIVE;
    this.openTimeoutMs = deps.openTimeoutMs ?? CHANNEL_OPEN_TIMEOUT_MS;
    this.probeTimeoutMs = deps.probeTimeoutMs ?? LIVENESS_PROBE_TIMEOUT_MS;
    this.now = deps.now ?? Date.now;
  }

  /** Long-lived channels allowed per connection right now. */
  budget(): number {
    return Math.max(1, Math.min(this.maxBudget, this.sessionLimit - SHORT_LIVED_HEADROOM));
  }

  /** Physical connections that are up (diagnostics and tests). */
  liveConnections(): number {
    return this.connections.filter((c) => c.phase === 'up').length;
  }

  /**
   * Make `consumer` a user of this link: reuse a live connection with room for a
   * long-lived channel once it proved alive (cancelling its linger), else join or
   * start the single in-flight connect. Rejects with the connect's error.
   */
  async acquire(consumer: LinkConsumer): Promise<void> {
    let home: PooledConnection | undefined;
    // Connections that failed the probe for this connect. They stay up for the
    // projects already on them: keepalive, the socket close and the channel-open
    // timeout decide whether they are dead, not one slow answer.
    const suspect = new Set<PooledConnection>();
    while (!home) {
      const reuse = this.live(suspect).find((c) => this.hasRoom(c, 'long'));
      if (!reuse) {
        home = await this.connectOnce();
      } else if (await this.verifyAlive(reuse)) {
        home = reuse;
      } else {
        suspect.add(reuse);
      }
    }
    if (home.phase !== 'up') {
      throw new RemoteTransportError('SSH connection closed while connecting', this.connectWith.spec.host, 'connect');
    }
    home.homes.add(consumer);
    this.cancelLinger(home);
  }

  /** `consumer` stops using this link. Its channels must already be closed or released. */
  release(consumer: LinkConsumer): void {
    for (const conn of [...this.connections]) {
      conn.homes.delete(consumer);
      conn.dependents.delete(consumer);
      this.lingerIfIdle(conn);
    }
  }

  /**
   * Open one channel for a consumer on a connection with room, opening another
   * connection when none has any. The slot is counted from the decision on, so
   * concurrent opens never overshoot the budget. A capacity refusal retries
   * elsewhere; an unanswered open retires its connection. The caller owns the
   * returned slot.
   */
  async openChannel<T>(req: ChannelOpenRequest<T>): Promise<{ value: T; slot: ChannelSlot }> {
    const refused = new Set<PooledConnection>();
    let lastRefusal: unknown;
    for (let attempt = 0; attempt < MAX_CHANNEL_OPEN_ATTEMPTS; attempt += 1) {
      const { conn, slot } = await this.reserve(req, refused);
      try {
        return { value: await this.runOpen(conn, req, this.openTimeoutMs, true), slot };
      } catch (err) {
        slot.release();
        if (!this.isCapacityRefusal(err) || conn.phase !== 'up') throw err;
        this.noteCapacityRefusal(conn, req.kind);
        refused.add(conn);
        lastRefusal = err;
      }
    }
    throw lastRefusal;
  }

  private isCapacityRefusal(err: unknown): boolean {
    return (
      err instanceof ChannelOpenRefusedError &&
      err.reason !== undefined &&
      CAPACITY_REFUSAL_REASONS.has(err.reason)
    );
  }

  private live(exclude?: ReadonlySet<PooledConnection>): PooledConnection[] {
    return this.connections.filter((c) => c.phase === 'up' && !exclude?.has(c));
  }

  private hasRoom(conn: PooledConnection, kind: ChannelKind): boolean {
    if (conn.total >= Math.min(conn.cap, this.sessionLimit)) return false;
    return kind === 'short' || conn.longLived < this.budget();
  }

  /** Pick a connection and count the slot in the same synchronous step. */
  private async reserve<T>(
    req: ChannelOpenRequest<T>,
    exclude: ReadonlySet<PooledConnection>,
  ): Promise<{ conn: PooledConnection; slot: ChannelSlot }> {
    // Bounded: a connection that has no room as soon as it is up (others filled it
    // during the handshake, or a learned limit leaves none) must not loop forever.
    for (let fresh = 0; ; fresh += 1) {
      if (req.signal?.aborted) throw abortReason(req.signal);
      const conn = this.choose(req.consumer, req.kind, exclude);
      if (conn) return { conn, slot: this.count(conn, req.consumer, req.kind) };
      if (fresh >= MAX_CHANNEL_OPEN_ATTEMPTS) {
        throw new RemoteTransportError(
          `no SSH connection to ${this.label} has room for another channel`,
          this.connectWith.spec.host,
          'connect',
        );
      }
      const opened = await this.connectOnce();
      // The consumer may have disconnected while the connection handshook: it must
      // not be counted (or become a dependent) on it.
      if (req.signal?.aborted) throw abortReason(req.signal);
      // Others may have filled the new connection while it handshook; choose again.
      if (opened.phase === 'up' && !exclude.has(opened) && this.hasRoom(opened, req.kind)) {
        return { conn: opened, slot: this.count(opened, req.consumer, req.kind) };
      }
    }
  }

  /**
   * Prefer the consumer's home, then a connection it already depends on (a drop
   * of either already disconnects it, so no new dependency is added), then the
   * oldest connection with room (packing keeps the connection count low).
   */
  private choose(
    consumer: LinkConsumer,
    kind: ChannelKind,
    exclude: ReadonlySet<PooledConnection>,
  ): PooledConnection | undefined {
    const candidates = this.live(exclude).filter((c) => this.hasRoom(c, kind));
    return (
      candidates.find((c) => c.homes.has(consumer)) ??
      candidates.find((c) => c.dependsOn(consumer)) ??
      candidates[0]
    );
  }

  private count(conn: PooledConnection, consumer: LinkConsumer | null, kind: ChannelKind): ChannelSlot {
    this.cancelLinger(conn);
    if (kind === 'long') {
      conn.longLived += 1;
      if (consumer) conn.dependents.add(consumer);
    } else {
      conn.shortLived += 1;
    }
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        if (kind === 'long') conn.longLived -= 1;
        else conn.shortLived -= 1;
        this.lingerIfIdle(conn);
      },
    };
  }

  /**
   * Run one open on `conn`, bounded: an open the server has not answered within
   * `timeoutMs` rejects with phase `timeout` and, when `retireOnTimeout`, retires
   * the connection. An abort rejects at once. A value that arrives after either is
   * discarded.
   */
  private runOpen<T>(
    conn: PooledConnection,
    req: Pick<ChannelOpenRequest<T>, 'open' | 'discard' | 'signal'>,
    timeoutMs: number,
    retireOnTimeout: boolean,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const alive = (): void => {
        conn.lastAliveAt = this.now();
      };
      const finish = (): void => {
        settled = true;
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        if (settled) return;
        finish();
        reject(abortReason(req.signal!));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        finish();
        if (retireOnTimeout) this.retire(conn, `a channel open was not answered within ${timeoutMs} ms`);
        reject(
          new RemoteTransportError(
            `SSH channel open on ${this.label} was not answered within ${timeoutMs} ms` +
              (retireOnTimeout ? '; the connection was retired' : ''),
            this.connectWith.spec.host,
            'timeout',
          ),
        );
      }, timeoutMs);
      timer.unref?.();
      if (req.signal?.aborted) {
        onAbort();
        return;
      }
      req.signal?.addEventListener('abort', onAbort, { once: true });
      const opened = (): void => {
        alive();
        clearTimeout(timer);
      };
      let pending: Promise<T>;
      try {
        pending = req.open(conn.transport, opened);
      } catch (err) {
        pending = Promise.reject(err);
      }
      pending.then(
        (value) => {
          if (settled) {
            req.discard(value);
            return;
          }
          alive();
          finish();
          resolve(value);
        },
        (err: unknown) => {
          if (settled) return;
          // A refusal is an answer: the connection is alive.
          if (err instanceof ChannelOpenRefusedError) alive();
          finish();
          reject(err);
        },
      );
    });
  }

  /**
   * Whether a connection about to be reused still answers. Fresh evidence skips
   * the probe; otherwise one exec of `true` (shared by concurrent connects) must
   * open its channel in time. Any answer, a refusal included, proves the link. An
   * unanswered or failed probe returns false and leaves the connection as it is.
   */
  private async verifyAlive(conn: PooledConnection): Promise<boolean> {
    if (this.now() - conn.lastAliveAt < LIVENESS_FRESH_MS) return true;
    if (!conn.probing) {
      const probe = (async (): Promise<boolean> => {
        const slot = this.count(conn, null, 'short');
        try {
          await this.runOpen(
            conn,
            {
              open: (t, opened) => t.exec('true', { timeoutMs: this.probeTimeoutMs, onChannelOpen: opened }),
              discard: () => undefined,
            },
            this.probeTimeoutMs,
            false,
          );
          return true;
        } catch (err) {
          if (err instanceof ChannelOpenRefusedError) return true;
          logger.warn(
            `ssh pool ${this.label}: connection ${conn.id} did not answer the liveness probe ` +
              `(${err instanceof Error ? err.message : String(err)}); a new connection is opened for this connect`,
            'remote-connect',
          );
          return false;
        } finally {
          slot.release();
          conn.probing = null;
        }
      })();
      conn.probing = probe;
    }
    return conn.probing;
  }

  /**
   * A capacity refusal: this connection holds no more than it holds now. The
   * link-wide limit is lowered only when a second connection was refused too
   * (to the larger of the counts seen, never below the floor).
   */
  private noteCapacityRefusal(conn: PooledConnection, kind: ChannelKind): void {
    conn.cap = Math.min(conn.cap, conn.total);
    this.refusals.set(conn.id, Math.max(this.refusals.get(conn.id) ?? 0, conn.total));
    const before = this.budget();
    if (this.refusals.size >= 2) {
      const observed = Math.max(...this.refusals.values());
      this.sessionLimit = Math.max(LEARNED_SESSION_LIMIT_FLOOR, Math.min(this.sessionLimit, observed));
    }
    logger.warn(
      `ssh pool ${this.label}: connection ${conn.id} refused a ${kind}-lived channel with ` +
        `${conn.longLived} long-lived and ${conn.shortLived} short-lived open; that connection is full; ` +
        `budget ${before} -> ${this.budget()} (${this.refusals.size} connection(s) refused); retrying elsewhere`,
      'remote-connect',
    );
  }

  /** Join the in-flight connect, or start one. */
  private connectOnce(): Promise<PooledConnection> {
    if (this.connecting) return this.connecting;
    const attempt = (async (): Promise<PooledConnection> => {
      try {
        return await this.openConnection();
      } finally {
        this.connecting = null;
        this.forgetIfEmpty();
      }
    })();
    this.connecting = attempt;
    return attempt;
  }

  private async openConnection(): Promise<PooledConnection> {
    const conn = new PooledConnection(this.nextId++, this.deps.createConnection());
    this.connections.push(conn);
    conn.transport.onStateChange((state) => {
      if ((state === 'disconnected' || state === 'failed') && conn.phase === 'up') {
        this.lose(conn, 'dropped');
      }
    });
    const { spec, opts, target } = this.connectWith;
    try {
      await conn.transport.connect(spec, {
        ...opts,
        keepalive: opts?.keepalive ?? this.keepalive,
        target,
      });
    } catch (err) {
      conn.phase = 'closed';
      this.remove(conn);
      throw err;
    }
    conn.phase = 'up';
    conn.lastAliveAt = this.now();
    logger.info(
      `ssh pool ${this.label}: connection ${conn.id} up (${this.liveConnections()} live)`,
      'remote-connect',
    );
    // A connect nobody is waiting for any more (every waiter released) still lingers.
    this.lingerIfIdle(conn);
    return conn;
  }

  /**
   * Stop offering a connection that does not answer, tell its dependents, and drop
   * its socket at once (a graceful close would wait on the dead link).
   */
  private retire(conn: PooledConnection, why: string): void {
    if (conn.phase !== 'up') return;
    this.lose(conn, `retired (${why})`);
    if (conn.transport.destroy) {
      conn.transport.destroy();
    } else {
      void conn.transport.disconnect().catch(() => undefined);
    }
  }

  /** The connection is gone: every consumer that depends on it is told once. */
  private lose(conn: PooledConnection, how: string): void {
    conn.phase = 'closed';
    this.cancelLinger(conn);
    this.remove(conn);
    const affected = new Set<LinkConsumer>([...conn.homes, ...conn.dependents]);
    conn.homes.clear();
    conn.dependents.clear();
    logger.warn(
      `ssh pool ${this.label}: connection ${conn.id} ${how}; ${affected.size} consumer(s) disconnected`,
      'remote-connect',
    );
    // Each consumer on its own: the others are told whatever one of them throws
    // (a consumer closes channels of the dead connection while it handles this).
    for (const consumer of affected) {
      try {
        consumer.connectionLost();
      } catch (err) {
        logger.error(
          `ssh pool ${this.label}: a consumer of connection ${conn.id} failed while handling its loss: ` +
            `${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
          'remote-connect',
        );
      }
    }
  }

  private lingerIfIdle(conn: PooledConnection): void {
    if (conn.phase !== 'up' || !conn.idle() || conn.lingerTimer) return;
    conn.lingerTimer = setTimeout(() => {
      conn.lingerTimer = null;
      if (conn.phase !== 'up' || !conn.idle()) return;
      conn.phase = 'closed';
      this.remove(conn);
      logger.info(`ssh pool ${this.label}: connection ${conn.id} closed after linger`, 'remote-connect');
      void conn.transport.disconnect().catch(() => undefined);
    }, this.lingerMs);
    conn.lingerTimer.unref?.();
  }

  private cancelLinger(conn: PooledConnection): void {
    if (conn.lingerTimer) clearTimeout(conn.lingerTimer);
    conn.lingerTimer = null;
  }

  private remove(conn: PooledConnection): void {
    const index = this.connections.indexOf(conn);
    if (index !== -1) this.connections.splice(index, 1);
    this.forgetIfEmpty();
  }

  /** With no connection left, what was learned from refusals no longer applies. */
  private forgetIfEmpty(): void {
    if (this.connections.length > 0 || this.connecting) return;
    this.sessionLimit = this.defaultLimit;
    this.refusals.clear();
  }
}

/** The links of every host identity, created on first use. */
export class HostLinkPool {
  private readonly links = new Map<string, HostLink>();

  constructor(private readonly deps: HostLinkDeps) {}

  /**
   * The link for a spec. `~/.ssh/config` is resolved here, once per link: every
   * connection of the link goes to that target. A link with no connection keeps no
   * learned state, so links are kept (one per distinct host identity used).
   */
  linkFor(spec: RemoteConnectionSpec, opts?: RemoteConnectOptions): HostLink {
    const target = resolveSshTarget(spec);
    const key = keyOf(target, opts);
    let link = this.links.get(key);
    if (!link) {
      link = new HostLink(`${target.user}@${target.host}:${target.port}`, this.deps, { spec, opts, target });
      this.links.set(key, link);
    }
    return link;
  }
}
