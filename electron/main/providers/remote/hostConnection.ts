/**
 * HostConnection — the one connection owner of a remote host (step 3 of
 * docs/ARCHITECTURE.md "Shared SSH Connection per Host").
 *
 * Every remote project used to launch its own helper and run its own dev-env
 * ensure() over its own share of the host's SSH connections (`HostLink`, step 1).
 * Now N projects on one host share ONE `HostConnection`:
 *
 * - its own `SharedHostTransport` (a consumer of the host's `HostLink`), which
 *   carries the helper RPC stream, one-shot execs and the agent broker channels;
 * - ONE `ConnectionMachine`, the only source of the host's link status: `connected`
 *   means the helper RPC is proven and the dev environment ensured;
 * - ONE helper process (`LaunchedHelper`), whose callback events are demultiplexed
 *   by project (`demuxRemoteCallbacks`, registered BEFORE the handshake), and
 * - ONE `EnvLauncher` (the dev-environment cap and the terminal backend switch), and
 * - ONE mux bridge (`HostMuxBridge`, ./hostMux.ts, step 3b): one channel to the
 *   host's daemon for every project, each request naming its project; closed with
 *   the host, never reattached across a host loss.
 *
 * A project uses the host through `acquire()` (which subscribes it to the host's
 * status BEFORE anything connects) and `ensure()` (single flight: concurrent
 * projects share one SSH connect, one helper launch and one ensure()). The last
 * `release()` disconnects the host (the pool's linger still applies to the SSH
 * connection itself). A project's own status is a projection of this host status
 * and its own link (`projectStatus` in ./projectStatus.ts); a project never moves
 * the host.
 *
 * Failure domain: the helper is one process per host, so a helper that stops is
 * reported as the HOST disconnected (every project on it reports its own
 * disconnect), never as a stale `connected`. A pooled drop is a disconnect, never a
 * transparent reconnect (step 1); a reconnect is a new connect.
 */
import { tmuxServerOptionShell } from '@shared/tmux';
import { RemoteBrokerSpawn, type BrokerSpawn } from '../../agent/host/broker/spawn';
import {
  demuxRemoteCallbacks,
  type RemoteCallbackDemux,
  type RemoteCallbackHandler,
} from '../../callback/remoteBridge';
import type { HelperCallbackValues } from '../../callback/remoteEnvironment';
import { loadSettings } from '../../config';
import { tmuxSocket } from '../../instanceConfig';
import { logger } from '../../logger';
import { createConnectionMachine, type ConnectionMachine } from '../connectionMachine';
import type { ConnectionStatus, RemoteConnectionSpec } from '../types';
import {
  createEnvLauncher,
  DEV_ENV_SCOPE_UNIT,
  EnvLauncherError,
  type EnvLauncher,
} from './envLauncher';
import {
  RemoteHelperLauncher,
  type LaunchedHelper,
  type RemoteHelperLauncherOptions,
} from './helper';
import { backendForSetting, type BackendSwitchInfo } from './hostBackend';
import { hostLinkKey } from './hostLink';
import { HostMuxBridge } from './hostMux';
import { RemoteMuxLauncher } from './mux';
import type { HelperRpcClient } from './rpcClient';
import { createRemoteTransport } from './transportFactory';
import type { DuplexChannel, ExecOptions, ExecResult, RemoteTransport } from './transportTypes';

/** The detail a project reports when the host connection under it was lost. */
export const HOST_CONNECTION_LOST = 'host connection lost';

const LOG_CONTEXT = 'remote-host';

/** Asked before a connect ends the OTHER terminal backend running on the host. */
export type ConfirmBackendSwitch = (info: BackendSwitchInfo) => Promise<boolean>;

/** Something that provisions, launches and handshakes the host's helper. */
export interface HostHelperLauncher {
  launch(): Promise<LaunchedHelper>;
}

export interface HostConnectionDeps {
  /** The host's own transport (default: a `SharedHostTransport` over the app's pool). */
  createTransport?: () => RemoteTransport;
  /** The helper launcher (default: `RemoteHelperLauncher`). */
  createLauncher?: (
    transport: RemoteTransport,
    options: RemoteHelperLauncherOptions,
  ) => HostHelperLauncher;
  /** The dev-environment launcher factory (default: `createEnvLauncher`). */
  createEnvLauncher?: typeof createEnvLauncher;
  /** The identity two specs must share to share a host (default: the pool key, `hostLinkKey`). */
  hostKey?: (spec: RemoteConnectionSpec) => string;
  /** The mux launcher of the host's one bridge (default: `RemoteMuxLauncher` over the host's transport). */
  createMuxLauncher?: (
    transport: RemoteTransport,
    wrapDaemonStart: (command: string) => string,
    hostLabel: string,
  ) => HostMuxLauncher;
}

/** Something that brings the host's mux daemon up and opens one bridge channel to it. */
export interface HostMuxLauncher {
  launch(): Promise<{ channel: DuplexChannel }>;
}

/** A project's use of the host. `release()` is idempotent. */
export interface HostUse {
  release(): void;
}

/** One project's callback socket bound on the host's helper. */
export interface HostCallbackBinding {
  /** What the helper reported for the socket; null when it could not serve one. */
  readonly values: HelperCallbackValues | null;
  /** Whether the helper that bound it is still the host's live helper. */
  live(): boolean;
  /** Stop answering the project's requests and retire its socket on the helper (best-effort). Idempotent. */
  unbind(): void;
}

/** Shared tmux socket of the cockpit server on every host (same as local). */
const CONTROL_SOCKET = tmuxSocket();

/** The settings a dev-environment ensure() was run for; a change runs it again. */
function ensureSettingsKey(): string {
  const settings = loadSettings();
  return JSON.stringify([settings.devEnv, backendForSetting(settings.terminalBackend)]);
}

/** The message of a transport or launch failure, as the project used to report it. */
function failureDetail(err: unknown, fallbackPhase: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  const phase = (err as { phase?: string }).phase ?? fallbackPhase;
  return phase !== 'connect' ? `[${phase}] ${msg}` : msg;
}

class StaleHostConnect extends Error {
  constructor(label: string) {
    super(`the connection to ${label} ended while connecting`);
    this.name = 'StaleHostConnect';
  }
}

export class HostConnection {
  readonly key: string;
  /** `user@host:port` of the spec that first named the host (logs, dev-env host label). */
  readonly label: string;
  private readonly spec: RemoteConnectionSpec;
  private readonly machine: ConnectionMachine;
  private readonly transport: RemoteTransport;
  private helper: LaunchedHelper | null = null;
  private offHelperClosed: (() => void) | null = null;
  private demux: RemoteCallbackDemux | null = null;
  private envLauncher: EnvLauncher | null = null;
  /** The settings the running dev environment was ensured for (null: not ensured). */
  private ensuredWith: string | null = null;
  private readonly users = new Set<symbol>();
  /** The ensure() run in flight, and whether a disconnect or loss since made it stale. */
  private ensuring: { run: Promise<void>; stale: boolean } | null = null;
  /** The latest bind per project: an unbind of an older bind of that project sends nothing. */
  private readonly binds = new Map<string, symbol>();
  private closing: Promise<void> | null = null;
  /** Bumped by every connect, loss and disconnect; a stale continuation compares it. */
  private generation = 0;
  /** Disconnects of the transport this object runs on purpose (their transport event is not a loss). */
  private disconnecting = 0;
  /** The host's one mux bridge (created on first use, kept across connects). */
  private mux: HostMuxBridge | null = null;
  /** Rises with every helper this host launched (names the helper a listing came from). */
  private helpers = 0;

  constructor(
    key: string,
    spec: RemoteConnectionSpec,
    private readonly deps: HostConnectionDeps = {},
  ) {
    this.key = key;
    this.spec = { ...spec };
    this.label = `${spec.user}@${spec.host}:${spec.port}`;
    this.machine = createConnectionMachine(`host ${this.label}`);
    this.transport = (deps.createTransport ?? createRemoteTransport)();
    this.transport.onStateChange((state) => {
      switch (state) {
        case 'connecting':
        case 'connected':
          // Socket-up is not `connected`: that waits for the helper RPC and the
          // dev environment (FR6). No-op once the machine left `disconnected`/`failed`.
          {
            const now = this.machine.current().state;
            if (now === 'disconnected' || now === 'failed') this.machine.toConnecting();
          }
          break;
        case 'disconnected':
          this.transportDown();
          break;
        // `failed` is reported by ensure() itself, with the detail of what failed.
        default:
          break;
      }
    });
  }

  // ---- Status ---------------------------------------------------------------

  status(): ConnectionStatus {
    return this.machine.current();
  }

  onStatusChange(handler: (status: ConnectionStatus) => void): () => void {
    return this.machine.subscribe(handler);
  }

  /** Connected, with a live helper. */
  isUp(): boolean {
    return (
      this.machine.current().state === 'connected' &&
      this.helper !== null &&
      !this.helper.client.isClosed
    );
  }

  /** Projects using the host right now (tests, diagnostics). */
  userCount(): number {
    return this.users.size;
  }

  // ---- Use ------------------------------------------------------------------

  /**
   * Become a user of the host. `onStatus` hears every host transition from now on
   * (wired BEFORE the caller's `ensure()`, so no edge of this connect is missed).
   * The last release disconnects the host.
   */
  acquire(projectId: string, onStatus: (status: ConnectionStatus) => void): HostUse {
    const token = Symbol(projectId);
    this.users.add(token);
    const off = this.machine.subscribe(onStatus);
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        off();
        this.users.delete(token);
        if (this.users.size === 0) void this.disconnect();
      },
    };
  }

  /**
   * Make the host connected: one SSH connect, one helper launch and one dev-env
   * ensure() however many projects ask at once (a failure rejects them all with
   * the same error). On a connected host this is a no-op, unless the dev-env or
   * terminal backend settings changed since the last ensure(), which is then run
   * again (a declined backend switch rejects only this call; the host stays up).
   */
  ensure(confirmBackendSwitch?: ConfirmBackendSwitch): Promise<void> {
    const current = this.ensuring;
    if (current && !current.stale) return current.run;
    // A run a disconnect or loss made stale is never handed out: it can only fail
    // (its SSH connect may still be completing). A fresh run waits for it to settle,
    // so the host's transport never has two connects in flight, then starts over.
    const prior = current?.run;
    const entry: { run: Promise<void>; stale: boolean } = { run: Promise.resolve(), stale: false };
    entry.run = (async () => {
      if (prior) await prior.catch(() => undefined);
      await this.runEnsure(confirmBackendSwitch);
    })().finally(() => {
      if (this.ensuring === entry) this.ensuring = null;
    });
    this.ensuring = entry;
    return entry.run;
  }

  /** A disconnect or loss: the ensure() in flight (if any) must not be handed to a new caller. */
  private invalidateEnsure(): void {
    if (this.ensuring) this.ensuring.stale = true;
  }

  private async runEnsure(confirmBackendSwitch: ConfirmBackendSwitch | undefined): Promise<void> {
    if (this.closing) await this.closing;
    if (!this.isUp()) {
      await this.connectHost(confirmBackendSwitch);
      return;
    }
    const want = ensureSettingsKey();
    if (want !== this.ensuredWith)
      await this.ensureEnvironment(confirmBackendSwitch, want, this.generation);
  }

  private current(generation: number): void {
    if (generation !== this.generation) throw new StaleHostConnect(this.label);
  }

  private async connectHost(confirmBackendSwitch: ConfirmBackendSwitch | undefined): Promise<void> {
    const generation = ++this.generation;
    logger.info(`SSH connect start: ${this.label}`, LOG_CONTEXT);
    try {
      await this.transport.connect(this.spec);
    } catch (err) {
      const cause = (err as { cause?: unknown }).cause;
      const causeMsg = cause instanceof Error ? cause.message : cause != null ? String(cause) : '';
      const detail = failureDetail(err, 'connect');
      logger.error(
        `SSH connect failed: ${detail}${causeMsg ? ` (cause: ${causeMsg})` : ''}`,
        LOG_CONTEXT,
      );
      await this.fail(generation, detail);
      throw err;
    }
    this.current(generation);
    logger.info(`SSH connect ok: ${this.label}`, LOG_CONTEXT);

    logger.info(`Helper provision start: ${this.label}`, LOG_CONTEXT);
    // The callback demultiplexer is registered on the helper's client BEFORE the
    // handshake (`onClient`): a listener serves from the moment it is bound, so a
    // request from a surviving pane can reach main ahead of any reply. A retry
    // after a protocol mismatch builds another client, which replaces it.
    const options: RemoteHelperLauncherOptions = {
      onClient: (client) => {
        this.demux?.stop();
        this.demux = demuxRemoteCallbacks(client);
      },
    };
    const launcher = (
      this.deps.createLauncher ?? ((t, o) => new RemoteHelperLauncher(t, undefined, o))
    )(this.transport, options);
    let helper: LaunchedHelper;
    try {
      helper = await launcher.launch();
    } catch (err) {
      const detail = failureDetail(err, 'launch');
      logger.error(`Helper provision failed: ${detail}`, LOG_CONTEXT);
      await this.fail(generation, detail);
      throw err;
    }
    if (generation !== this.generation) {
      helper.channel.close();
      throw new StaleHostConnect(this.label);
    }
    this.helper = helper;
    this.helpers += 1;
    this.offHelperClosed = helper.client.onClosed(() => this.helperStopped(helper));
    logger.info(`Helper provision ok: ${this.label} (version=${helper.version})`, LOG_CONTEXT);

    await this.ensureEnvironment(confirmBackendSwitch, ensureSettingsKey(), generation);
    this.current(generation);
    // `connected` means the helper RPC is proven: a read issued on this edge works.
    this.machine.toConnected();
  }

  /**
   * Dev-environment cap and terminal backend (per host): resolve the launcher from
   * the settings and ensure() it. systemd-scope self-degrades to uncapped with a
   * WARN; only a declined backend switch fails (nothing killed).
   */
  private async ensureEnvironment(
    confirmBackendSwitch: ConfirmBackendSwitch | undefined,
    want: string,
    generation: number,
  ): Promise<void> {
    const settings = loadSettings();
    const launcher = (this.deps.createEnvLauncher ?? createEnvLauncher)(settings.devEnv, {
      transport: this.transport,
      scopeUnit: DEV_ENV_SCOPE_UNIT,
      hostLabel: `${this.spec.user}@${this.spec.host}`,
      serverStartCmd: `tmux -L ${CONTROL_SOCKET} start-server \\; ${tmuxServerOptionShell()}`,
      backend: backendForSetting(settings.terminalBackend),
      tmuxSocket: CONTROL_SOCKET,
      confirmBackendSwitch,
    });
    try {
      await launcher.ensure();
    } catch (err) {
      if (err instanceof EnvLauncherError && err.phase === 'backend-switch-declined') {
        // The user declined ending the other backend's panes: nothing was killed.
        // A host already up for other projects stays up; only this connect fails.
        if (this.machine.current().state !== 'connected') await this.fail(generation, err.message);
        throw err;
      }
      // Shipped modes never throw from ensure(). A throw here is the reserved
      // devcontainer / unexpected mode: log and run uncapped rather than block.
      logger.warn(`dev-env ensure failed, running uncapped: ${String(err)}`, 'dev-env');
      this.current(generation);
      this.envLauncher = null;
      this.ensuredWith = want;
      return;
    }
    this.current(generation);
    this.envLauncher = launcher;
    this.ensuredWith = want;
  }

  /** A connect of this generation failed: report it, then let go of everything it opened. */
  private async fail(generation: number, detail: string): Promise<void> {
    if (generation !== this.generation) return;
    this.generation += 1;
    // Failed first: the transport's own `disconnected` below is then not an edge
    // (failed -> disconnected is not legal), so the detail stays.
    this.machine.toFailed(detail);
    this.dropResources();
    await this.disconnectTransport();
  }

  /** Disconnect the host's transport on purpose. */
  private async disconnectTransport(): Promise<void> {
    this.disconnecting += 1;
    try {
      await this.transport.disconnect();
    } finally {
      this.disconnecting -= 1;
    }
  }

  // ---- What projects use ------------------------------------------------------

  /** The host's live helper RPC client; throws when the host is not up. */
  rpc(): HelperRpcClient {
    if (!this.isUp())
      throw new Error(`the host ${this.label} is not connected (helper RPC unavailable)`);
    return this.helper!.client;
  }

  /** How agent subcommands reach this host's helper (H13); null when the host is not up. */
  brokerSpawn(): BrokerSpawn | null {
    return this.isUp() ? new RemoteBrokerSpawn(this.transport, this.helper!.remotePath) : null;
  }

  /** A one-shot command on the host, over the host's own transport. */
  exec(command: string, opts?: ExecOptions): Promise<ExecResult> {
    return this.transport.exec(command, opts);
  }

  /** The dev-env wrap of a control opener (identity for the shipped modes). */
  wrapExec(command: string): string {
    return this.envLauncher?.wrapExec(command) ?? command;
  }

  /** The dev-env wrap of a mux daemon start (the cap scope when capped). */
  wrapDaemonStart(command: string): string {
    return this.envLauncher?.wrapDaemonStart(command) ?? command;
  }

  /**
   * Which helper of this host is live: rises with every helper launch. Two reads
   * that see the same value were answered by the same helper process.
   */
  helperEpoch(): number {
    return this.helpers;
  }

  /**
   * The host's one mux bridge (./hostMux.ts), shared by every project on the host:
   * one channel over the host's own transport, one launch, one reattach cycle. Its
   * channel opens only while the host is up; the daemon start goes through the
   * host's dev-environment wrap (the one cap scope), evaluated at every launch.
   */
  muxBridge(): HostMuxBridge {
    if (!this.mux) {
      const launcher = (
        this.deps.createMuxLauncher ??
        ((t, wrap, hostLabel) => new RemoteMuxLauncher(t, undefined, wrap, hostLabel))
      )(this.transport, (cmd) => this.wrapDaemonStart(cmd), `${this.spec.user}@${this.spec.host}`);
      this.mux = new HostMuxBridge(async () => {
        if (!this.isUp()) throw new Error(`the host ${this.label} is not connected (no mux bridge)`);
        const generation = this.generation;
        const { channel } = await launcher.launch();
        // The host went down (or reconnected) while the bridge was opening: that
        // channel belongs to a connection nobody uses any more.
        if (generation !== this.generation || !this.isUp()) {
          channel.stdin.end();
          throw new StaleHostConnect(this.label);
        }
        return channel;
      }, this.label);
    }
    return this.mux;
  }

  /**
   * Bind `projectId`'s callback socket on the host's helper. Its handler is
   * registered on the demultiplexer FIRST (the helper serves the socket before it
   * answers). A helper that cannot serve one (or refuses the call) yields null
   * values and nothing registered; throws only when the host is not up.
   */
  async bindCallback(
    projectId: string,
    handle: RemoteCallbackHandler,
  ): Promise<HostCallbackBinding> {
    const helper = this.helper;
    const demux = this.demux;
    if (!this.isUp() || !helper || !demux)
      throw new Error(`the host ${this.label} is not connected`);
    // A wrapper per bind, so unregistering an older bind of the same provider (same
    // `handle`) never removes a newer registration.
    const unregister = demux.register(projectId, (request) => handle(request));
    // The helper keeps one listener per project: only the latest bind may retire it.
    const token = Symbol(projectId);
    this.binds.set(projectId, token);
    const latest = (): boolean => this.binds.get(projectId) === token;
    let values: HelperCallbackValues | null = null;
    try {
      const res = await helper.client.callbackBind(projectId);
      values =
        res.callbackSock && res.cliPath
          ? { callbackSock: res.callbackSock, cliPath: res.cliPath }
          : null;
    } catch (err) {
      logger.warn(
        `callback unavailable project=${projectId} reason=bind-failed detail=${JSON.stringify(
          err instanceof Error ? err.message : String(err),
        )}`,
        'callback',
      );
    }
    let bound = true;
    const live = (): boolean =>
      bound && latest() && this.helper === helper && !helper.client.isClosed;
    return {
      values,
      live,
      unbind: () => {
        if (!bound) return;
        bound = false;
        unregister();
        // A newer bind of this project (a reconnect that overtook this teardown)
        // owns the helper's listener now: a late unbind here would retire it.
        if (!latest()) return;
        this.binds.delete(projectId);
        if (this.helper !== helper || helper.client.isClosed) return;
        helper.client.callbackUnbind(projectId).catch((err: unknown) => {
          logger.warn(
            `callback unbind not delivered project=${projectId} detail=${JSON.stringify(
              err instanceof Error ? err.message : String(err),
            )}`,
            'callback',
          );
        });
      },
    };
  }

  // ---- Teardown ---------------------------------------------------------------

  /** Close the helper and forget everything tied to it. */
  private dropResources(): void {
    // The bridge's channel ran over the host's transport: close it, nothing reattaches
    // (the projects on the host see the host's own edge, not a bridge cycle).
    this.mux?.close();
    this.demux?.stop();
    this.demux = null;
    this.binds.clear();
    this.offHelperClosed?.();
    this.offHelperClosed = null;
    const helper = this.helper;
    this.helper = null;
    helper?.channel.close();
    this.envLauncher = null;
    this.ensuredWith = null;
  }

  /** The host's transport went down: on purpose (a disconnect) or a loss. */
  private transportDown(): void {
    if (this.disconnecting > 0) return;
    const state = this.machine.current().state;
    if (state === 'disconnected' || state === 'failed') return;
    this.generation += 1;
    this.invalidateEnsure();
    this.dropResources();
    logger.warn(
      `the connection to ${this.label} was lost; every project on it is disconnected`,
      LOG_CONTEXT,
    );
    this.machine.toDisconnected(HOST_CONNECTION_LOST);
  }

  /** The helper process ended while the transport may still be up: the host is down. */
  private helperStopped(helper: LaunchedHelper): void {
    if (this.helper !== helper) return;
    logger.warn(
      `the helper on ${this.label} stopped; every project on the host is disconnected`,
      LOG_CONTEXT,
    );
    this.generation += 1;
    this.invalidateEnsure();
    this.dropResources();
    const state = this.machine.current().state;
    if (state === 'connected' || state === 'connecting')
      this.machine.toDisconnected(HOST_CONNECTION_LOST);
    void this.disconnectTransport();
  }

  /** Disconnect the host (its last user released it). */
  private disconnect(): Promise<void> {
    if (this.closing) return this.closing;
    // The edge goes out synchronously, while the host has no user: a project that
    // acquires the host during the close below hears only its own connect's edges.
    this.generation += 1;
    this.invalidateEnsure();
    const state = this.machine.current().state;
    if (state === 'connected' || state === 'connecting') this.machine.toDisconnected();
    this.dropResources();
    const run = (async () => {
      await this.disconnectTransport();
      logger.info(`host disconnected: ${this.label} (no project uses it)`, LOG_CONTEXT);
    })().finally(() => {
      if (this.closing === run) this.closing = null;
    });
    this.closing = run;
    return run;
  }
}

/** The connection owner of every remote host, keyed by host identity. */
export class HostConnectionManager {
  private readonly hosts = new Map<string, HostConnection>();
  /** Hear every host's transitions (the Hosts dialog, step 3c), including hosts created later. */
  private readonly statusListeners = new Set<(key: string, status: ConnectionStatus) => void>();

  constructor(private readonly deps: HostConnectionDeps = {}) {}

  /** The host with this identity, if one was created; asking never creates one. */
  peek(key: string): HostConnection | undefined {
    return this.hosts.get(key);
  }

  /** Every accepted transition of every host, now and created later. Returns an unsubscribe. */
  onHostStatus(listener: (key: string, status: ConnectionStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  /**
   * The host a project spec names. Two specs share a host exactly when they share
   * the SSH pool key (resolved user, host, port, identity file and host-key
   * policy): two aliases of one account share one; one account under two identity
   * files gets two (as two SSH pools). Kept once created (one per host identity used).
   */
  hostFor(spec: RemoteConnectionSpec): HostConnection {
    const key = (this.deps.hostKey ?? ((s: RemoteConnectionSpec) => hostLinkKey(s)))(spec);
    let host = this.hosts.get(key);
    if (!host) {
      host = new HostConnection(key, spec, this.deps);
      this.hosts.set(key, host);
      // Observers only: wired on creation, so no transition of this host is missed. A
      // throwing observer is logged and never stops the host's other subscribers.
      host.onStatusChange((status) => {
        for (const listener of this.statusListeners) {
          try {
            listener(key, status);
          } catch (err) {
            logger.warn(`host status observer failed: ${String(err)}`, LOG_CONTEXT);
          }
        }
      });
    }
    return host;
  }

  /** Hosts created so far (tests, diagnostics). */
  size(): number {
    return this.hosts.size;
  }
}
