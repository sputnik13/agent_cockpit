/**
 * RemoteProvider — WorkspaceProvider backed by an SSH connection to a remote
 * host. Connection lifecycle (br h7a.7.1) delegates to `SshTransport`; the
 * read surface (git/fs/beads + watch, br h7a.7.3) is served by the Go remote
 * helper over a length-prefixed JSON RPC stream (`HelperRpcClient`), which is
 * provisioned and launched by `RemoteHelperLauncher` (br h7a.7.2); the terminal
 * is the host's cockpit-mux daemon, reached through the host's one mux bridge
 * (`HostMuxView`, `RemoteMuxTerminalManager`).
 *
 * Mirrors LocalProvider's structure: status emitter and read methods adapting
 * transport-specific results into the shared WorkspaceProvider contract.
 */
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import { randomUUID } from 'node:crypto';
import type {
  ConnectionStatus,
  ProjectKind,
  RemoteConnectionSpec,
  TerminalDataHandler,
  TerminalExitHandler,
  TerminalHandle,
  HarnessTerminalInfo,
  HarnessTerminalSupport,
  ResumeExpectation,
  TerminalOpenOptions,
  WatchHandler,
  WatchSubscription,
  WorkspaceProvider,
} from '../types';
import { createRemoteTransport } from './transportFactory';
import { RemoteLocationReads, type LocationSftp } from './locationReads';
import type { RemoteTransport } from './transportTypes';
import type { BrokerSpawn } from '../../agent/host/broker/spawn';
import type { HelperRpcClient } from './rpcClient';
import { resolveSshConfig } from './sshConfigResolve';
import type { MuxShutdownTarget } from './muxConnection';
import type { HostMuxView } from './hostMux';
import { RemoteMuxTerminalManager } from './muxTerminal';
import { ProviderBase } from '../providerBase';
import {
  HostConnectionManager,
  HOST_CONNECTION_LOST,
  type HostCallbackBinding,
  type HostConnection,
  type HostUse,
} from './hostConnection';
import { applyProjectStatus, projectStatus, type ProjectPhase } from './projectStatus';
import { loadSettings } from '../../config';
import { logger } from '../../logger';
import { createConnectionMachine } from '../connectionMachine';
import type { ConnectionState } from '../types';
import { createWatchIngest } from '../../watch/ingest';
import { deriveWatchSpec } from '@shared/watch/policy';
import { shellQuote } from '@shared/shell/quote';
import { NO_CALLBACK_ENVIRONMENT, type CallbackEnvironmentSource } from '@shared/callback/env';
import type { CallbackReply } from '@shared/callback/protocol';
import { remoteCallbackEnvironmentSource, type HelperCallbackValues } from '../../callback/remoteEnvironment';

// The pure read adapters moved to ./locationReads.ts with the read methods; re-exported for existing importers.
export {
  assembleChangeset,
  mapGitStatus,
  readFileBytesOverTransport,
  toDiffBundle,
  toFileBytesResult,
  toFileReadResult,
  toTaskGraph,
} from './locationReads';

/**
 * The real path of an existing absolute directory on the host, or null. `sh -c` takes the path
 * as an argument, so no shell of the user's (csh, fish) parses it and no character in it is
 * interpreted.
 */
export async function resolveRemoteDirectory(transport: Pick<RemoteTransport, 'exec'>, dir: string): Promise<string | null> {
  return (await probeRemoteDirectory(transport, dir)).path;
}

/** As `resolveRemoteDirectory`, with the host's own words for why it is not a directory. */
export async function probeRemoteDirectory(
  transport: Pick<RemoteTransport, 'exec'>,
  dir: string,
): Promise<{ path: string | null; reason: string }> {
  if (typeof dir !== 'string' || !dir.startsWith('/')) return { path: null, reason: 'the path must be absolute' };
  const res = await transport.exec(`exec /bin/sh -c ${shellQuote('cd -- "$0" && pwd -P')} ${shellQuote(dir)}`, {
    timeoutMs: 15_000,
  });
  const out = res.stdout.trim();
  if (res.code === 0 && out.startsWith('/')) return { path: out, reason: '' };
  const said = (res.stderr || res.stdout).trim().split('\n').pop() ?? '';
  return { path: null, reason: said || `exit code ${String(res.code)}` };
}


export interface RemoteProviderDeps {
  /**
   * Main's decision function for a callback request that arrived on THIS project's
   * remote socket (`CallbackBroker.handle` bound to the project id): the host's
   * helper forwards each request as a `callback` event naming the project and main
   * answers with the `callback.reply` RPC. Its presence is what turns the feature
   * on for the project: the project binds its socket on the host's helper
   * (`callback.bind`) and the bind's `callbackSock`/`cliPath` become the project's
   * injected environment. Absent, the provider behaves exactly as it did before
   * the callback socket existed.
   */
  handleCallback?: (request: unknown) => CallbackReply;
  /**
   * The app's host connection owners (one `HostConnection` per host identity,
   * shared by every project on it). Absent (tests), the provider gets a private
   * manager, so it alone uses its host.
   */
  hosts?: HostConnectionManager;
  /**
   * Override for this project's callback environment on its host (tests). By
   * default it is derived from the project's bind on the host's helper, evaluated
   * at every mux spawn.
   */
  callbackEnvironment?: CallbackEnvironmentSource;
}

/** A failed connect step's message, as `[phase] message` unless the phase is the plain connect. */
function connectFailureDetail(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const phase = (err as { phase?: string }).phase;
  return phase && phase !== 'connect' ? `[${phase}] ${msg}` : msg;
}

/**
 * A harness window on this host runs only the executable main resolved there (`guardHarnessSpec`, `agent-which`):
 * the pane starts with the daemon's environment, and a bare name is never run.
 */
const HARNESS_NEEDS_HOST_PATH = 'the harness was not started: its path on this host is not known';

export class RemoteProvider extends ProviderBase<HostMuxView> implements WorkspaceProvider {
  readonly kind: ProjectKind = 'remote';
  private readonly spec: RemoteConnectionSpec;
  private readonly transport: RemoteTransport;
  /** This project's read surface: its home location over its own RPC and transport (./locationReads.ts). */
  protected override readonly reads: RemoteLocationReads;
  private readonly callbackEnvironment: CallbackEnvironmentSource | undefined;
  private readonly handleCallback: ((request: unknown) => CallbackReply) | undefined;
  /**
   * The host this project runs on: it owns the link status, the helper, the
   * dev environment and the broker access, shared with every project on the host.
   * This project keeps only its own transport (its byte-exact reads over SFTP and
   * its one-shot execs) and its own machine, which stores the projection of the
   * host's status (`projectStatus`) plus the mux bridge's `reconnecting` overlay.
   */
  private readonly host: HostConnection;
  /** This project's use of the host (subscribed to its status before anything connects). */
  private hostUse: HostUse | null = null;
  private phase: ProjectPhase = 'idle';
  private phaseDetail: string | undefined;
  /** The project's own transport state, as last reported. */
  private link: ConnectionState = 'disconnected';
  /** Bumped by every connect, disconnect and loss; a stale connect step compares it. */
  private connectGen = 0;
  /** This project's callback socket bound on the host's helper (while connected). */
  private callbackBinding: HostCallbackBinding | null = null;
  /** This project's live watch subscriptions on the host's helper, by token. */
  private readonly watches = new Map<string, HelperRpcClient>();

  /**
   * How agent subcommands reach this host's helper (H13): the host's one helper, over the host's
   * transport. Null unless this project is connected; each call to the result opens its own
   * channel, so nothing here holds a session.
   */
  agentBrokerSpawn(): BrokerSpawn | null {
    return this.phase === 'ready' ? this.host.brokerSpawn() : null;
  }

  /**
   * SFTP for a byte-exact read of a LOCATION on this project's host (binary preview and Download by
   * location): this project's own transport, while the project is connected and its host is `hostKey`; else null.
   * The host's own transport stays private to `HostConnection`; a location read borrows a connected project's, which
   * reaches the same account on the same machine.
   */
  locationSftp(hostKey: string): LocationSftp | null {
    return this.phase === 'ready' && this.host.isUp() && this.host.key === hostKey ? this.transport : null;
  }

  /** The harness windows of this host's running daemon (every project's); rejects unless this project is connected. */
  async harnessWindowSessions(): Promise<Array<{ harness: string; sessionId: string; projectId: string; paneId: string }>> {
    if (this.phase !== 'ready') throw new Error(`the project is not connected to ${this.agentHostKey()}`);
    return this.host.harnessWindows();
  }

  /** No daemon answers on this host but its store is kept; rejects unless this project is connected. */
  async harnessWindowsStopped(): Promise<boolean> {
    if (this.phase !== 'ready') throw new Error(`the project is not connected to ${this.agentHostKey()}`);
    return this.host.muxStoppedWithStore();
  }

  /** Names this host in a stored record (consent), the same for every project on it. */
  agentHostKey(): string {
    return `${this.spec.user}@${this.spec.host}:${this.spec.port}`;
  }

  /**
   * Names the helper that answers this project's agent listing: the host, and which
   * of its helpers is live. Projects with the same value are listed by one `agent-list`
   * (each keeps only its own sessions), so concurrent restore passes on one host can
   * share one listing.
   */
  agentListScope(): string {
    return `remote:${this.host.key}#${this.host.helperEpoch()}`;
  }

  /** The real path of an existing absolute directory on the host, or null. */
  async resolveAgentDirectory(dir: string): Promise<string | null> {
    const { path, reason } = await probeRemoteDirectory(this.transport, dir);
    if (path === null) throw new Error(`not a directory on ${this.agentHostKey()}: ${dir} (${reason})`);
    return path;
  }

  constructor(projectId: string, spec: RemoteConnectionSpec, deps: RemoteProviderDeps = {}) {
    super(projectId, createConnectionMachine(projectId));
    this.spec = spec;
    this.handleCallback = deps.handleCallback;
    // The feature is on for this project iff something can answer its callback
    // requests (or a source was injected). Its values then come from the project's
    // bind on the host's helper, only while that helper's stream is alive: a dead
    // helper serves nothing, so a new terminal must not be pointed at it.
    this.callbackEnvironment =
      deps.callbackEnvironment ??
      (deps.handleCallback
        ? remoteCallbackEnvironmentSource(projectId, {
            boundValues: () => this.boundCallbackValues(),
          })
        : undefined);
    // Without the app's manager (tests) the project has a host of its own.
    this.host = (deps.hosts ?? new HostConnectionManager({ hostKey: () => projectId })).hostFor(spec);
    this.transport = createRemoteTransport();
    this.reads = new RemoteLocationReads(spec.remotePath, () => this.rpc(), this.transport);
    // The project's own transport carries only its long-lived channels. Its state
    // is an INPUT of the projection, never a direct machine edge: socket-up is not
    // `connected` (FR6: that waits for the host's helper and this project's bind).
    this.transport.onStateChange((state) => this.onLinkState(state));
  }

  /** Recompute this project's status from the host's status and its own link. */
  private recompute(): void {
    applyProjectStatus(
      this.machine,
      projectStatus({ phase: this.phase, detail: this.phaseDetail, host: this.host.status(), link: this.link }),
    );
  }

  /** The host's status changed (subscribed in connect(), before anything connects). */
  private onHostStatus(status: ConnectionStatus): void {
    // A host that goes down under a project that uses it takes the project down:
    // its edge reaches THIS project's machine, so its watch, callback and
    // agent teardown runs like any disconnect.
    if (status.state === 'disconnected' && (this.phase === 'ready' || this.phase === 'connecting')) {
      this.lose(HOST_CONNECTION_LOST);
      return;
    }
    this.recompute();
  }

  /** The project's own transport changed state. */
  private onLinkState(state: ConnectionState): void {
    const wasUp = this.link === 'connected';
    this.link = state;
    if (state === 'disconnected' && wasUp && (this.phase === 'ready' || this.phase === 'connecting')) {
      // A connection carrying this project's own channels dropped while the host
      // may still be up for others: only this project goes down.
      this.lose(HOST_CONNECTION_LOST);
      return;
    }
    this.recompute();
  }

  /**
   * This project lost its link (the host, or its own channels' connection). The
   * status goes first, as a pooled drop is ordered (a channel owner whose channel
   * closes below then reports `reconnecting` to a machine already down); then the
   * project lets go of its socket, its watches, its own channels and the host.
   */
  private lose(detail: string): void {
    logger.warn(
      `project ${this.projectId} on ${this.spec.user}@${this.spec.host} lost its connection (${detail})`,
      'remote-connect',
    );
    this.connectGen += 1;
    this.phase = 'idle';
    this.phaseDetail = detail;
    this.recompute();
    void this.releaseProject();
  }

  /** The bind's values while its helper is the host's live one. */
  private boundCallbackValues(): HelperCallbackValues | undefined {
    const binding = this.callbackBinding;
    return binding?.live() && binding.values ? binding.values : undefined;
  }

  /**
   * Let go of everything this project holds on its host: its callback socket (only
   * its own), its mux terminals and its share of the host's mux bridge, its watches
   * on the host's helper, its own channels, and its use of the host (the last one
   * disconnects the host). Idempotent.
   */
  private async releaseProject(): Promise<void> {
    // The mux terminals detach (each request is written before the view closes);
    // the view then rejects what is still pending for this project and drops what
    // arrives for it later. The bridge stays up for the other projects on the host;
    // its last view closes it.
    const muxTerminals = this.muxTerminals;
    this.muxTerminals = null;
    muxTerminals?.closeAll();
    const mux = this.muxConnectionManager;
    this.muxConnectionManager = null;
    mux?.close();
    const binding = this.callbackBinding;
    this.callbackBinding = null;
    // Taken synchronously: a connect() that starts while the transport below is
    // still closing acquires a use of its own, which this release must not end.
    const use = this.hostUse;
    this.hostUse = null;
    binding?.unbind();
    this.dropWatches();
    await this.transport.disconnect();
    use?.release();
  }

  /** Stop this project's watches on the host's helper (best-effort; the helper outlives the project). */
  private dropWatches(): void {
    const watches = [...this.watches];
    this.watches.clear();
    for (const [token, rpc] of watches) {
      if (!rpc.isClosed) void rpc.watchUnsubscribe(token).catch(() => undefined);
    }
  }

  /**
   * This project's share of its host's ONE mux bridge (step 3b: one channel, one
   * launch and one reattach cycle per host; each request names this project).
   * Created lazily; usable only while the project is connected on a live host. The
   * bridge's reconnect cycle is observable through this project's machine (the same
   * edges as before), while the consumer-facing re-initialization contract remains
   * the bridge's monotonic mux epoch.
   */
  muxConnection(): HostMuxView {
    return (
      this.muxConnectionManager ??
      this.adoptMuxChannel(
        this.host.muxBridge().view(this.projectId, () => this.phase === 'ready' && this.host.isUp()),
      )
    );
  }

  protected override muxTerminalManager(): RemoteMuxTerminalManager {
    if (!this.muxTerminals) {
      this.muxTerminals = new RemoteMuxTerminalManager(
        this.muxConnection(),
        this.spec.remotePath,
        this.projectId,
        () => loadSettings().muxPersistScrollback,
        () => loadSettings().muxScrollbackLines,
        this.callbackEnvironment ?? NO_CALLBACK_ENVIRONMENT,
      );
    }
    return this.muxTerminals;
  }

  /** With no channel nothing is reached (`not-open`): a remote daemon is never probed. */
  protected override muxShutdownProbe(): MuxShutdownTarget['probe'] {
    return undefined;
  }

  // Lifecycle — the host first (one SSH connect, one helper, one dev-env ensure per
  // host), then this project's own transport, then this project's callback socket.
  async connect(): Promise<void> {
    const ctx = 'remote-connect';
    // The explicit connect is what lifts an explicit mux shutdown: the daemon may be started on demand again.
    this.releaseMuxShutdown();
    if (this.phase === 'connecting' || this.phase === 'ready') {
      this.connectGen += 1;
      this.phase = 'idle';
      await this.releaseProject();
    }
    const gen = ++this.connectGen;
    this.phase = 'connecting';
    this.phaseDetail = undefined;
    // Wired BEFORE the host connects, so every host edge of this connect (and a
    // drop at any step of it) reaches this project.
    this.hostUse ??= this.host.acquire(this.projectId, (status) => this.onHostStatus(status));
    this.recompute();
    const stillConnecting = (): void => {
      if (gen !== this.connectGen) throw new Error(`the connection of ${this.projectId} ended while connecting`);
    };
    logger.info(`project connect start: ${this.projectId} on ${this.spec.user}@${this.spec.host}:${this.spec.port}`, ctx);
    try {
      await this.host.ensure();
      stillConnecting();
      await this.transport.connect(this.spec);
      stillConnecting();
      if (this.handleCallback) {
        // The handler is registered before the helper binds the socket, so a
        // request from a pane that outlived the previous app run cannot be missed.
        const binding = await this.host.bindCallback(this.projectId, this.handleCallback);
        if (gen !== this.connectGen) {
          binding.unbind();
          stillConnecting();
        }
        this.callbackBinding = binding;
        this.reportCallbackAvailability(binding.values);
      }
      // `connected` now means: the host's helper RPC is proven AND this project's
      // callback bind settled, so a terminal created on the edge carries its values.
      this.phase = 'ready';
      this.recompute();
    } catch (err) {
      if (gen === this.connectGen) {
        this.connectGen += 1;
        const host = this.host.status();
        this.phase = 'failed';
        // A host failure is reported with the host's own detail; anything else
        // (this project's transport) as the transport phase reported it.
        this.phaseDetail = host.state === 'failed' && host.detail ? host.detail : connectFailureDetail(err);
        logger.error(`project connect failed: ${this.projectId}: ${this.phaseDetail}`, ctx);
        this.recompute();
        await this.releaseProject();
      }
      throw err;
    }
    logger.info(`project connect ok: ${this.projectId}`, ctx);
  }

  /** Say, once the bind has answered, whether the host's helper serves this project's callback socket. */
  private reportCallbackAvailability(values: HelperCallbackValues | null): void {
    if (!this.handleCallback) return;
    if (values?.callbackSock && values.cliPath) {
      logger.info(
        `callback listening project=${this.projectId} host-socket=${JSON.stringify(values.callbackSock)}`,
        'callback',
      );
    } else {
      logger.warn(
        `callback unavailable project=${this.projectId} reason=helper-reported-none ` +
          'detail="the remote helper reported no callback socket; terminals carry no callback variables (see its stderr line)"',
        'callback',
      );
    }
  }

  async disconnect(): Promise<void> {
    const ctx = 'remote-disconnect';
    logger.info(`project disconnect start: ${this.projectId} on ${this.spec.user}@${this.spec.host}`, ctx);
    this.connectGen += 1;
    // Channels first, while the project is still up.
    this.closeMux();
    // Then the status (the host's helper still answers the watch teardown this
    // edge starts), then the socket, the watches, the channels and the host.
    // A project that last failed stays `failed` (failed -> disconnected is not an edge).
    this.phase = 'idle';
    this.phaseDetail = undefined;
    this.recompute();
    await this.releaseProject();
    logger.info(`project disconnect ok: ${this.projectId}`, ctx);
  }

  /** The host's live helper RPC client; throws if this project is not connected. */
  private rpc(): HelperRpcClient {
    if (this.phase !== 'ready') {
      throw new Error('RemoteProvider: not connected (helper RPC unavailable)');
    }
    return this.host.rpc();
  }

  // Terminal — the host's cockpit-mux daemon over the raw MessagePack bridge; the pass-throughs shared with local are
  // in ProviderBase.
  async openTerminal(opts: TerminalOpenOptions): Promise<TerminalHandle> {
    if (opts.harness && opts.harness.exe === undefined) throw new Error(HARNESS_NEEDS_HOST_PATH);
    return this.muxTerminalManager().open({ ...opts, cwd: opts.cwd ?? this.spec.remotePath });
  }
  override async createMuxWindow(id: string, cwd: string, harness?: HarnessTerminalSpec): Promise<TerminalHandle> {
    if (harness && harness.exe === undefined) throw new Error(HARNESS_NEEDS_HOST_PATH);
    return super.createMuxWindow(id, cwd, ...(harness ? [harness] : []));
  }
  async newMuxWindow(
    sourceId: string,
    id: string,
    cwd?: string,
    harness?: HarnessTerminalSpec,
  ): Promise<TerminalHandle> {
    if (harness && harness.exe === undefined) throw new Error(HARNESS_NEEDS_HOST_PATH);
    return this.muxTerminalManager().newWindow(sourceId, id, cwd, ...(harness ? [harness] : []));
  }
  /**
   * A harness window is offered only where this host's daemon has `pane.respawn`: a daemon older than that does not
   * keep a pane's spec either, so a session in its window would be held by nothing the gates can read.
   */
  async harnessTerminalSupport(): Promise<HarnessTerminalSupport> {
    if (this.phase !== 'ready') return { open: false, resume: false };
    const respawn = await this.muxTerminalManager().canRespawn().catch(() => null);
    if (respawn === null) return { open: false, resume: false, resumeUnknown: true };
    return { open: respawn, resume: respawn };
  }
  async harnessTerminalInfo(id: string): Promise<HarnessTerminalInfo | null> {
    // Not "a plain terminal": a caller that could not ask must be able to ask again.
    if (this.phase !== 'ready') throw new Error(`the project is not connected to ${this.agentHostKey()}`);
    const info = await this.muxTerminalManager().harnessInfo(id);
    return info
      ? { harness: info.harness, sessionId: info.resume ?? '', cwd: info.cwd, recovered: info.recovered }
      : null;
  }
  async resumeHarnessTerminal(id: string, expected?: ResumeExpectation): Promise<void> {
    if (expected?.exe === undefined) throw new Error(HARNESS_NEEDS_HOST_PATH);
    await this.muxTerminalManager().resumeHarness(id, expected);
  }
  // Not shared with local: here a subscription goes through the manager, creating it on demand (LocalProvider's is a
  // no-op for a terminal it does not hold).
  onTerminalData(id: string, handler: TerminalDataHandler): () => void {
    return this.muxTerminalManager().onData(id, handler);
  }
  onTerminalExit(id: string, handler: TerminalExitHandler): () => void {
    return this.muxTerminalManager().onExit(id, handler);
  }
  /**
   * One daemon per SSH account on a host (its mux home lives in that account's home directory). An alias is resolved
   * through `~/.ssh/config` as the transport resolves it, so two aliases of one account name one daemon.
   */
  muxDaemonKey(): string {
    const resolved = resolveSshConfig(this.spec.host);
    const host = resolved.hostName ?? this.spec.host;
    const port = this.spec.port === 22 ? (resolved.port ?? this.spec.port) : this.spec.port;
    const user = this.spec.user || resolved.user || '';
    return `remote:${user}@${host}:${port}`;
  }

  // Watch — helper watch.subscribe push events (br h7a.7.3). The helper applies
  // the shared watch policy (deriveWatchSpec) and pushes raw signal paths; we
  // feed them through the same ingest pipeline as the local provider so both
  // transports emit identical canonical events.
  /**
   * Shared implementation for both `subscribeWatch` (rooted at the project's
   * `remotePath`) and `subscribeWorktreeWatch` (rooted at an arbitrary
   * worktree path) — the Go helper's `watch.subscribe` RPC already supports
   * multiple concurrent subscriptions, each with its own `Cwd` and `token`
   * (see `remote-helper/watch.go`'s `watchSubscribeParams`), so a second,
   * independently-rooted subscription needs no helper changes at all.
   */
  private async subscribeAt(cwd: string, handler: WatchHandler): Promise<WatchSubscription> {
    const rpc = this.rpc();
    const token = randomUUID();
    const ingest = createWatchIngest((canonical) => {
      handler({ token, paths: canonical.paths.map((p) => p.rel), at: canonical.at });
    });
    // Tracked per project: the host's helper outlives this project, so a project
    // that disconnects or loses its link stops its own watches (releaseProject).
    this.watches.set(token, rpc);
    try {
      await rpc.watchSubscribe(cwd, token, deriveWatchSpec(), (data) => {
        ingest.feed(data.paths);
      });
    } catch (err) {
      this.watches.delete(token);
      ingest.dispose();
      throw err;
    }
    return {
      token,
      unsubscribe: async () => {
        ingest.dispose();
        // Already stopped by this project's teardown: nothing left on the helper.
        if (!this.watches.delete(token)) return;
        await rpc.watchUnsubscribe(token);
      },
    };
  }

  async subscribeWatch(_globs: string[], handler: WatchHandler): Promise<WatchSubscription> {
    return this.subscribeAt(this.spec.remotePath, handler);
  }

  /**
   * See `WorkspaceProvider.subscribeWorktreeWatch`'s doc comment for the
   * working-tree-only contract. The helper applies the SAME derived
   * `WatchSpec` regardless of root — there is no `.git`/`.beads` special-
   * casing to add or omit on the Go side. The "no signal events for a
   * worktree checkout" property falls out naturally rather than needing one:
   * `watch.go`'s `shouldEmit` only classifies a path as a git-state/beads
   * signal when it matches an EXACT signal path/prefix (`.git/HEAD`,
   * `.git/refs`, `.beads/beads.db`, …), and a linked worktree's own `.git`
   * is a plain pointer FILE (not a directory), so those nested paths never
   * exist under a worktree root at all — there is nothing for
   * `matchesSignal` to ever match.
   */
  async subscribeWorktreeWatch(
    worktreePath: string,
    handler: WatchHandler,
  ): Promise<WatchSubscription> {
    return this.subscribeAt(worktreePath, handler);
  }
}
