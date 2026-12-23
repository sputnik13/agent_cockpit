/**
 * SharedHostTransport — one project's `RemoteTransport` over its host's shared SSH
 * connections (`HostLink`, docs/ARCHITECTURE.md "Shared SSH Connection per Host").
 *
 * It implements the same interface as `Ssh2Transport`, so nothing above the
 * transport changes: each project keeps its own `ConnectionMachine`, helper, control
 * manager and mux bridge, and its status is still driven only by this object's
 * `onStateChange`.
 *
 * - `connect()` acquires the host's link (one handshake for every project that
 *   connects at the same time); `disconnect()` closes only the channels THIS
 *   consumer opened and releases it. The physical connection closes after its last
 *   user, after a linger.
 * - State mirrors the connections this consumer depends on: when its home
 *   connection, or one that carried any of its long-lived channels, drops, it closes
 *   its remaining channels and reports `disconnected`, as a per-project connection
 *   drop did before pooling. It never revives itself: only its own `connect()` does.
 * - Every channel operation requires this consumer to be connected, even when the
 *   link is up for other projects, and a channel that finishes opening after this
 *   consumer disconnected is closed at once. A dropped project's pending reattach
 *   can therefore never obtain a channel on a connection another project
 *   re-established.
 * - Operations still in flight (an exec that has not returned, an open the server
 *   has not answered) are abandoned by a disconnect or loss: they reject at once and
 *   give their slot back, so a hung command never keeps a connection from closing.
 */
import type { Readable } from 'node:stream';
import type { ConnectionState, RemoteConnectionSpec, StatResult } from '../types';
import type { ChannelKind, ChannelSlot, HostLink, HostLinkPool, LinkConsumer } from './hostLink';
import {
  RemoteTransportError,
  type DuplexChannel,
  type ExecOptions,
  type ExecResult,
  type OpenPtyOptions,
  type OpenShellOptions,
  type ProvisionSession,
  type PtyChannel,
  type RemoteConnectOptions,
  type RemoteTransport,
} from './transportTypes';

/** How long a disconnect waits for a stream to close after EOF before forcing it. */
const STREAM_CLOSE_GRACE_MS = 1_000;

/** Something this consumer opened and must close on disconnect. */
interface Owned {
  teardown(): Promise<void> | void;
}

function notConnected(): RemoteTransportError {
  return new RemoteTransportError('SSH client is not connected', '', 'connect');
}

/** Whether a readable has already closed (or was destroyed). */
function isClosed(stream: Readable): boolean {
  return stream.destroyed || (stream as Readable & { closed?: boolean }).closed === true;
}

/**
 * End a stream channel gracefully (EOF, so a helper exits and releases its socket),
 * then force-close it if it has not closed within the grace period.
 */
function closeDuplex(channel: DuplexChannel): Promise<void> {
  if (isClosed(channel.stdout)) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = (): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve();
    };
    channel.stdout.once('close', finish);
    channel.stdout.once('error', finish);
    const timer = setTimeout(() => {
      try {
        channel.close?.();
      } catch {
        // already closed
      }
      finish();
    }, STREAM_CLOSE_GRACE_MS);
    timer.unref?.();
    try {
      channel.stdin.end();
    } catch {
      finish();
    }
  });
}

/**
 * Close a terminal channel; a channel whose connection already died may throw on
 * close, and that must not skip releasing its slot (or reject a teardown).
 */
function closePtyQuietly(channel: PtyChannel): void {
  try {
    channel.close();
  } catch {
    // the channel is gone with its connection
  }
}

export class SharedHostTransport implements RemoteTransport, LinkConsumer {
  private stateValue: ConnectionState = 'disconnected';
  private readonly stateHandlers = new Set<(s: ConnectionState) => void>();
  private link: HostLink | null = null;
  /** Bumped by every connect, disconnect and loss; a stale continuation compares it. */
  private generation = 0;
  private readonly owned = new Set<Owned>();
  /** Operations not yet settled; a disconnect or loss abandons them. */
  private readonly inflight = new Set<AbortController>();

  constructor(private readonly pool: HostLinkPool) {}

  state(): ConnectionState {
    return this.stateValue;
  }

  onStateChange(cb: (state: ConnectionState) => void): () => void {
    this.stateHandlers.add(cb);
    return () => this.stateHandlers.delete(cb);
  }

  private setState(state: ConnectionState): void {
    this.stateValue = state;
    for (const cb of this.stateHandlers) cb(state);
  }

  async connect(spec: RemoteConnectionSpec, opts?: RemoteConnectOptions): Promise<void> {
    if (this.link || this.stateValue === 'connecting') await this.disconnect();
    const generation = ++this.generation;
    this.setState('connecting');
    const link = this.pool.linkFor(spec, opts);
    try {
      await link.acquire(this);
    } catch (err) {
      if (generation === this.generation) this.setState('failed');
      throw err;
    }
    if (generation !== this.generation) {
      // Disconnected (or the new connection dropped) while connecting.
      link.release(this);
      throw new RemoteTransportError('SSH connect did not complete: disconnected while connecting', spec.host, 'connect');
    }
    this.link = link;
    this.setState('connected');
  }

  /** Close this consumer's channels and release the link. Idempotent. */
  async disconnect(): Promise<void> {
    this.generation += 1;
    const link = this.link;
    this.link = null;
    this.abandonInflight();
    await this.closeOwned();
    link?.release(this);
    this.setState('disconnected');
  }

  /** `LinkConsumer`: a connection this consumer depends on dropped. */
  connectionLost(): void {
    if (!this.link && this.stateValue !== 'connecting') return;
    this.generation += 1;
    const link = this.link;
    this.link = null;
    // State first, as ssh2 orders a dead connection (the client's 'close', then its
    // channels): a channel manager whose channel closes below reports
    // `reconnecting` to a machine that is already `disconnected` (an illegal edge,
    // so a no-op). The other order strands the machine in `reconnecting`, which has
    // no edge to `disconnected`.
    this.setState('disconnected');
    this.abandonInflight();
    // Channels on the dropped connection are already gone; the rest are closed so
    // nothing of this consumer outlives its status (a helper on another connection
    // gets EOF and exits).
    void this.closeOwned();
    link?.release(this);
  }

  private abandonInflight(): void {
    const pending = [...this.inflight];
    this.inflight.clear();
    for (const controller of pending) controller.abort(notConnected());
  }

  private async closeOwned(): Promise<void> {
    const items = [...this.owned];
    this.owned.clear();
    await Promise.all(items.map(async (item) => item.teardown()));
  }

  /**
   * Open one channel through the link. Rejects when this consumer is not
   * connected; a channel that opens after this consumer disconnected is closed
   * and the call rejects, so it is never handed out.
   */
  private async open<T>(
    kind: ChannelKind,
    opener: (transport: RemoteTransport, opened: () => void) => Promise<T>,
    discard: (value: T) => void,
  ): Promise<{ value: T; slot: ChannelSlot }> {
    const link = this.link;
    if (!link || this.stateValue !== 'connected') throw notConnected();
    const generation = this.generation;
    const controller = new AbortController();
    this.inflight.add(controller);
    try {
      const result = await link.openChannel({
        consumer: this,
        kind,
        open: opener,
        discard,
        signal: controller.signal,
      });
      if (generation !== this.generation) {
        result.slot.release();
        discard(result.value);
        throw notConnected();
      }
      return result;
    } finally {
      this.inflight.delete(controller);
    }
  }

  async exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    const { value, slot } = await this.open(
      'short',
      (t, opened) =>
        t.exec(command, {
          ...opts,
          onChannelOpen: () => {
            opened();
            opts?.onChannelOpen?.();
          },
        }),
      () => undefined,
    );
    slot.release();
    return value;
  }

  async execStream(command: string): Promise<DuplexChannel> {
    const { value: channel, slot } = await this.open(
      'long',
      (t) => t.execStream(command),
      (ch) => void closeDuplex(ch),
    );
    const owned: Owned = { teardown: () => closeDuplex(channel) };
    const ended = (): void => {
      slot.release();
      this.owned.delete(owned);
    };
    if (isClosed(channel.stdout)) {
      ended();
      return channel;
    }
    this.owned.add(owned);
    channel.stdout.once('close', ended);
    channel.stdout.once('error', ended);
    return channel;
  }

  openPty(command: string, opts: OpenPtyOptions): Promise<PtyChannel> {
    return this.openTerminalChannel((t) => t.openPty(command, opts));
  }

  openShell(opts: OpenShellOptions): Promise<PtyChannel> {
    return this.openTerminalChannel((t) => t.openShell(opts));
  }

  private async openTerminalChannel(
    opener: (transport: RemoteTransport) => Promise<PtyChannel>,
  ): Promise<PtyChannel> {
    const { value: channel, slot } = await this.open('long', opener, closePtyQuietly);
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      slot.release();
      this.owned.delete(owned);
    };
    const close = (): void => {
      closePtyQuietly(channel);
      end();
    };
    const owned: Owned = { teardown: close };
    this.owned.add(owned);
    channel.onClose(end);
    return {
      write: (data) => channel.write(data),
      onData: (cb) => channel.onData(cb),
      onClose: (cb) => channel.onClose(cb),
      close,
      resize: (cols, rows) => channel.resize(cols, rows),
    };
  }

  async beginProvision(): Promise<ProvisionSession> {
    const { value: session, slot } = await this.open(
      'short',
      (t) => t.beginProvision(),
      (s) => s.end(),
    );
    let ended = false;
    const end = (): void => {
      if (ended) return;
      ended = true;
      session.end();
      slot.release();
      this.owned.delete(owned);
    };
    const owned: Owned = { teardown: end };
    this.owned.add(owned);
    return {
      exists: (path) => session.exists(path),
      mkdirp: (dir) => session.mkdirp(dir),
      uploadExecutable: (local, remote, mode) => session.uploadExecutable(local, remote, mode),
      replaceExecutable: (local, remote, mode) => session.replaceExecutable(local, remote, mode),
      end,
    };
  }

  async stat(remotePath: string): Promise<StatResult> {
    const { value, slot } = await this.open(
      'short',
      (t) => t.stat(remotePath),
      () => undefined,
    );
    slot.release();
    return value;
  }

  async createReadStream(
    remotePath: string,
    opts?: { start?: number; end?: number },
  ): Promise<Readable> {
    const { value: stream, slot } = await this.open(
      'short',
      (t) => t.createReadStream(remotePath, opts),
      (s) => s.destroy(),
    );
    const owned: Owned = { teardown: () => void stream.destroy() };
    const ended = (): void => {
      slot.release();
      this.owned.delete(owned);
    };
    if (isClosed(stream)) {
      ended();
      return stream;
    }
    this.owned.add(owned);
    stream.once('close', ended);
    stream.once('error', ended);
    return stream;
  }
}
