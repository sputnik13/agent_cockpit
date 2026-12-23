/**
 * HostMuxBridge: the one mux bridge channel of a remote host, shared by every
 * project on it (docs/ARCHITECTURE.md "Remote mux bridge per host").
 *
 * A host runs one cockpit-mux daemon. Each remote project used to open its own
 * bridge to it (its own `RemoteMuxLauncher` and `RemoteMuxConnectionManager`):
 * N projects on a host meant N bridge channels, N launch sequences and N reattach
 * cycles after a daemon restart. Now the host's `HostConnection` owns ONE bridge
 * (this class: one `RemoteMuxConnectionManager` over the host's own transport) and
 * each project uses it through a {@link HostMuxView}:
 *
 * - **Requests carry their project.** Every mux request frame already names its
 *   project (`project_id`, the daemon's namespace boundary, `authorizeProject`), and
 *   replies are matched by request id, so one channel carries every project. A view
 *   stamps its own project id on each request it sends.
 * - **One launch, one epoch, one reattach cycle.** Concurrent projects on a cold host
 *   share one open in flight (the manager's single flight), so the daemon is
 *   launched once. Each attach raises the bridge's epoch once and is handed to every
 *   view, so every project's terminal manager reattaches its own panes.
 * - **A bridge drop is the host's.** The reattach cycle (`reconnecting`, `connected`,
 *   and `failed` when it gives up) is reported to every project using the bridge,
 *   through the same edges each project's own bridge used (`wireMuxConnectionStatus`):
 *   no new edge. A drop of the host's transport is the host's disconnect (P3a), which
 *   closes the bridge with nothing reattached.
 * - **A view is a project's share.** A project is on the bridge (a user of it) only
 *   from its own first open (connected, not latched), as with a channel of its own: a
 *   bridge another project keeps open is not used by a project that is not connected,
 *   and a view that never opened does not keep the bridge up. Closing the view (the
 *   project disconnects, is lost, or is evicted) rejects the requests it still has
 *   pending, drops any reply or event that arrives for it later, and leaves the bridge
 *   and the other projects' panes alone; a closed view never opens again. The last
 *   user to close closes the bridge.
 * - **The explicit shutdown latch stays per project.** A held view opens nothing and
 *   is not reattached; the bridge itself is held (no reattach) only while every user
 *   of it is held, so one latched project never stops another from using the daemon.
 *   A cycle is reported as starting only to projects that are not latched, and its end
 *   (reattached or exhausted) to every project it was reported to, latched since or
 *   not: a shutdown that latches every project while a reattach is in flight must not
 *   leave them `reconnecting` on a bridge that works.
 * - **A stolen pane does not stop the host.** The daemon closes the whole channel of
 *   the client it stole a pane from. The bridge reattaches as after any drop; the
 *   project whose pane was stolen keeps that pane stolen (its terminal manager never
 *   reattaches it), and every other pane on the host comes back.
 */
import type { MuxClient } from './muxClient';
import { MuxClientError } from './muxClient';
import {
  MuxShutDownError,
  RemoteMuxConnectionManager,
  type MuxChannel,
  type MuxChannelOpener,
} from './muxConnection';

type MuxRequester = Pick<MuxClient, 'request'>;

export class HostMuxBridge {
  private readonly manager: RemoteMuxConnectionManager;
  private readonly views = new Set<HostMuxView>();
  private latestEpoch = 0;

  /**
   * `openChannel` opens one bridge channel to the host's daemon (launching it when
   * needed). The project id of the channel's own client is empty: each request names
   * its project through the view that sends it.
   */
  constructor(
    openChannel: MuxChannelOpener,
    readonly label: string,
  ) {
    this.manager = new RemoteMuxConnectionManager(openChannel, '', { reattachAfterSteal: true });
    this.manager.onAttached.add((epoch) => {
      this.latestEpoch = epoch;
      for (const view of [...this.views]) view.deliverAttached(epoch);
    });
    this.manager.onStolen.add((sessionId, byKind) => {
      for (const view of [...this.views]) view.deliverStolen(sessionId, byKind);
    });
    // A cycle starts for every project attached on the bridge and not latched; it ends
    // (reattached or exhausted) for every project it started for, latched since or not.
    this.manager.onReconnecting = () => {
      for (const view of [...this.views]) view.deliverReconnecting();
    };
    this.manager.onReattached = () => {
      for (const view of [...this.views]) view.deliverCycleEnd('reattached');
    };
    this.manager.onReattachExhausted = () => {
      for (const view of [...this.views]) view.deliverCycleEnd('exhausted');
    };
  }

  /**
   * A project's share of the bridge. It is not a user of the bridge until its first
   * open(): a view of a project that never opens (not connected, latched) neither
   * keeps the bridge up nor counts toward holding it.
   */
  view(projectId: string, canUse: () => boolean): HostMuxView {
    return new HostMuxView(this, projectId, canUse);
  }

  /** Close the channel (the host went down or was disconnected). A later open of a view opens a new one. */
  close(): void {
    this.manager.close();
  }

  /** Projects using the bridge: views opened and not closed (tests, diagnostics). */
  userCount(): number {
    return this.views.size;
  }

  /** The epoch of the last attach (0 before the first). */
  epoch(): number {
    return this.latestEpoch;
  }

  isOpen(): boolean {
    return this.manager.isOpen();
  }

  /** @internal */
  pendingOpen(): Promise<void> | null {
    return this.manager.pendingOpen();
  }

  /** @internal */
  open(): Promise<void> {
    return this.manager.open();
  }

  /** @internal The channel's client; throws while no channel is attached. */
  client(): MuxClient {
    return this.manager.current();
  }

  /** @internal A view's first open: it is a user from now on. */
  join(view: HostMuxView): void {
    this.views.add(view);
    this.settleHold();
  }

  /** @internal A view left: the last one closes the channel. */
  leave(view: HostMuxView): void {
    if (!this.views.delete(view)) return;
    if (this.views.size === 0) this.manager.close();
    else this.settleHold();
  }

  /** @internal Held (no open, no reattach) exactly while every user is held. */
  settleHold(): void {
    const views = [...this.views];
    if (views.length > 0 && views.every((v) => v.isHeld())) this.manager.hold();
    else this.manager.release();
  }
}

/**
 * One project's share of its host's {@link HostMuxBridge}: what the project's
 * terminal manager, its explicit shutdown and its status wiring use, in place of a
 * channel manager of its own.
 */
export class HostMuxView implements MuxChannel {
  readonly onAttached = new Set<(epoch: number) => void>();
  readonly onStolen = new Set<(sessionId: string, byKind?: 'cockpit' | 'tty') => void>();
  onReconnecting?: () => void;
  onReattached?: () => void;
  onReattachExhausted?: () => void;
  private held = false;
  /** A user of the bridge: from its first open() until close(). */
  private joined = false;
  /** Closed for good: the provider builds a new view for its next use. */
  private closed = false;
  /**
   * Told `reconnecting` for the bridge's current cycle: the end of that cycle
   * (reattached or exhausted) is reported to it even if it was latched since, or
   * its machine would stay `reconnecting` with the bridge working again.
   */
  private toldReconnecting = false;
  /**
   * The bridge epoch this project is attached on (null: it has not opened the bridge
   * since it joined). As with a channel of its own, a project uses the bridge only
   * once it opened it: a bridge another project keeps open is not this project's
   * until it asks (and may: connected, not latched).
   */
  private attachedEpoch: number | null = null;
  /** The open this project is waiting on (its own, or the bridge's that it joined). */
  private ownOpen: Promise<void> | null = null;
  /** Requests this project sent that are not answered yet: rejected when the view closes. */
  private readonly pending = new Set<(error: Error) => void>();

  constructor(
    private readonly bridge: HostMuxBridge,
    readonly projectId: string,
    /** Whether the project may use the bridge now (connected, on a live host). */
    private readonly canUse: () => boolean,
  ) {}

  open(): Promise<void> {
    // As a channel of its own: one this project is attached on (or attaching) is
    // used even while held (an explicit shutdown is sent on it); only a new open is
    // refused.
    if (this.closed) return Promise.reject(new MuxClientError('mux channel is closed'));
    if (this.isOpen()) return Promise.resolve();
    if (this.ownOpen) return this.ownOpen;
    if (this.held) return Promise.reject(new MuxShutDownError());
    if (!this.canUse())
      return Promise.reject(
        new Error(
          `project ${this.projectId} is not connected (no mux bridge on ${this.bridge.label})`,
        ),
      );
    if (!this.joined) {
      this.joined = true;
      this.bridge.join(this);
    }
    return this.waitOn(this.bridge.open());
  }

  isOpen(): boolean {
    return this.bridge.isOpen() && this.onCurrentChannel();
  }

  /**
   * Attached on the bridge's current channel. A latched project is not reattached:
   * after a reattach for the others it is on no channel, as its own channel would be
   * gone, and sends nothing on theirs.
   */
  private onCurrentChannel(): boolean {
    return this.joined && this.attachedEpoch !== null && this.attachedEpoch === this.bridge.epoch();
  }

  pendingOpen(): Promise<void> | null {
    return this.ownOpen;
  }

  hold(): void {
    this.held = true;
    if (!this.joined) return;
    // A reattach of the bridge this project was on, already in flight: it completes
    // for this project too (the shutdown is then sent on it), as an attach already in
    // flight on a channel of its own did.
    const reattaching = this.bridge.pendingOpen();
    if (reattaching && !this.ownOpen && this.attachedEpoch !== null)
      void this.waitOn(reattaching).catch(() => undefined);
    this.bridge.settleHold();
  }

  release(): void {
    this.held = false;
    if (this.joined) this.bridge.settleHold();
  }

  isHeld(): boolean {
    return this.held;
  }

  /** Attached on the bridge (the bridge's reconnect cycle is reported to it). */
  isAttached(): boolean {
    return this.joined && this.attachedEpoch !== null;
  }

  /**
   * A requester naming this project on the bridge's current channel; throws while
   * none is attached, for a project that has not opened the bridge itself, and for a
   * latched one the bridge reattached without.
   */
  current(): MuxRequester {
    if (!this.onCurrentChannel()) throw new Error('mux channel is not open');
    const client = this.bridge.client();
    return {
      request: <T>(method: string, data: unknown): Promise<T> =>
        this.track(client.request<T>(method, data, this.projectId)),
    };
  }

  /** Wait on an open of the bridge as this project's own: once it attached, this project is on it. */
  private waitOn(open: Promise<void>): Promise<void> {
    const run = open.then(() => {
      if (this.ownOpen === run && this.joined) this.attachedEpoch = this.bridge.epoch();
    });
    this.ownOpen = run;
    const clear = (): void => {
      if (this.ownOpen === run) this.ownOpen = null;
    };
    run.then(clear, clear);
    return run;
  }

  /**
   * Leave the bridge for good: this project's pending requests are rejected, and
   * nothing that arrives for it afterwards (a reply, an attach, a stolen pane, a
   * cycle report) reaches it. The bridge and the other projects' panes stay as they
   * are. Idempotent; a later open() rejects (the provider uses a new view).
   */
  close(): void {
    this.closed = true;
    if (!this.joined) return;
    this.joined = false;
    this.toldReconnecting = false;
    this.attachedEpoch = null;
    this.ownOpen = null;
    const pending = [...this.pending];
    this.pending.clear();
    for (const reject of pending) reject(new MuxClientError('mux channel is closed'));
    this.bridge.leave(this);
  }

  /** @internal The bridge dropped and reattaches: reported to an attached project that is not latched. */
  deliverReconnecting(): void {
    if (!this.isAttached() || this.held) return;
    this.toldReconnecting = true;
    this.onReconnecting?.();
  }

  /** @internal The bridge's cycle ended: reported to every project it was reported to, latched since or not. */
  deliverCycleEnd(end: 'reattached' | 'exhausted'): void {
    if (!this.joined || !this.toldReconnecting) return;
    this.toldReconnecting = false;
    if (end === 'reattached') this.onReattached?.();
    else this.onReattachExhausted?.();
  }

  /** @internal */
  deliverAttached(epoch: number): void {
    if (!this.joined) return;
    // Its own open, or a reattach of the bridge it was on (never while latched: a
    // latched project's channel is not reattached).
    const mine = this.ownOpen !== null || (!this.held && this.attachedEpoch !== null);
    if (!mine) return;
    this.attachedEpoch = epoch;
    for (const handler of [...this.onAttached]) handler(epoch);
  }

  /** @internal */
  deliverStolen(sessionId: string, byKind?: 'cockpit' | 'tty'): void {
    if (!this.isAttached()) return;
    for (const handler of [...this.onStolen]) handler(sessionId, byKind);
  }

  private track<T>(request: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const fail = (error: Error): void => reject(error);
      this.pending.add(fail);
      request.then(
        (value) => {
          // A reply for a view that closed meanwhile is dropped (already rejected).
          if (this.pending.delete(fail)) resolve(value);
        },
        (error: unknown) => {
          if (this.pending.delete(fail))
            reject(error instanceof Error ? error : new MuxClientError(String(error)));
        },
      );
    });
  }
}
