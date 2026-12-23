/**
 * RemoteProvider — WorkspaceProvider backed by an SSH connection to a remote
 * host. Connection lifecycle (br h7a.7.1) delegates to `SshTransport`; the
 * read surface (git/fs/beads + watch, br h7a.7.3) is served by the Go remote
 * helper over a length-prefixed JSON RPC stream (`HelperRpcClient`), which is
 * provisioned and launched by `RemoteHelperLauncher` (br h7a.7.2); the terminal
 * (br h7a.7.4) is a persistent tmux session over an ssh2 PTY shell channel
 * (`RemoteTerminalManager`).
 *
 * Mirrors LocalProvider's structure: status emitter and read methods adapting
 * transport-specific results into the shared WorkspaceProvider contract.
 */
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import { randomUUID } from 'node:crypto';
import { tmuxSocket } from '../../instanceConfig';
import type {
  BeadsComment,
  BeadsCreateInput,
  BeadsIssue,
  BeadsTaskGraph,
  BranchPoint,
  Changeset,
  WorktreeRecord,
} from '@shared/ipc/channels';
import type {
  ConnectionStatus,
  DirEntry,
  DiffBundle,
  FileBytesOptions,
  FileBytesResult,
  FileReadOptions,
  FileReadResult,
  MuxSessionInfo,
  MuxShutdownOutcome,
  MuxTopologySnapshot,
  ProjectKind,
  RemoteConnectionSpec,
  ResolvedPath,
  ResolvePathOptions,
  StatResult,
  TerminalDataHandler,
  TerminalExitHandler,
  TerminalHandle,
  HarnessTerminalSupport,
  TerminalOpenOptions,
  TerminalScrollbackLine,
  TerminalWriteKind,
  WatchHandler,
  WatchSubscription,
  WorkspaceProvider,
} from '../types';
import { createRemoteTransport } from './transportFactory';
import { RemoteLocationReads, type LocationSftp } from './locationReads';
import type { RemoteTransport } from './transportTypes';
import type { BrokerSpawn } from '../../agent/host/broker/spawn';
import type { HelperRpcClient } from './rpcClient';
import { RemoteTerminalManager } from './tmux';
import {
  acceptFirstPaneLimitation,
  RemoteTmuxControlManager,
  type ControlChannel,
} from './tmuxControl';
import { resolveSshConfig } from './sshConfigResolve';
import { shutdownMuxLatched, wireMuxConnectionStatus } from './muxConnection';
import type { HostMuxView } from './hostMux';
import { RemoteMuxTerminalManager, type MuxWindowMoved } from './muxTerminal';
import type { BackendSwitchInfo } from './hostBackend';
import {
  HostConnectionManager,
  HOST_CONNECTION_LOST,
  type HostCallbackBinding,
  type HostConnection,
  type HostUse,
} from './hostConnection';
import { applyProjectStatus, projectStatus, type ProjectPhase } from './projectStatus';
import { sessionNameToken } from '../sessionKey';
import { loadSettings } from '../../config';
import { logger } from '../../logger';
import { createConnectionMachine, type ConnectionMachine } from '../connectionMachine';
import type { ConnectionState } from '../types';
import { createWatchIngest } from '../../watch/ingest';
import { deriveWatchSpec } from '@shared/watch/policy';
import { TERMINAL_COLORTERM, escapeFormat, tmuxServerOptionShell } from '@shared/tmux';
import { NO_CALLBACK_ENVIRONMENT, type CallbackEnvironmentSource } from '@shared/callback/env';
import type { CallbackReply } from '@shared/callback/protocol';
import { remoteCallbackEnvironmentSource, type HelperCallbackValues } from '../../callback/remoteEnvironment';
import { noteCallbackDisabledForSharedSessions } from '../../callback/sharedSessions';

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


/** tmux session names cannot contain '.' or ':'. */
const sanitize = (s: string): string => s.replace(/[.:\s]/g, '-');

/** The dedicated control-mode session name for a project (mirrors local naming). */
export function controlSessionName(projectId: string): string {
  return `agent-cockpit-${sanitize(projectId)}`;
}

/** Shared tmux socket for control-mode sessions (same as local). */
const CONTROL_SOCKET = tmuxSocket();

/** Shell-quote a value for a remote command. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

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
   * Asked before a connect kills the OTHER terminal backend running on the host
   * (ends every pane there). Absent ⇒ a needed switch is declined and the connect
   * fails with nothing killed.
   */
  confirmBackendSwitch?: (info: BackendSwitchInfo) => Promise<boolean>;
  /**
   * Override for this project's callback environment on its host (tests). By
   * default it is derived from the project's bind on the host's helper, evaluated
   * at every control-channel attach and every mux spawn.
   */
  callbackEnvironment?: CallbackEnvironmentSource;
}

/** A failed connect step's message, as `[phase] message` unless the phase is the plain connect. */
function connectFailureDetail(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  const phase = (err as { phase?: string }).phase;
  return phase && phase !== 'connect' ? `[${phase}] ${msg}` : msg;
}

const HARNESS_TERMINAL_LOCAL_ONLY = 'a harness terminal window is available for local projects only';

export class RemoteProvider implements WorkspaceProvider {
  readonly kind: ProjectKind = 'remote';
  readonly projectId: string;
  private readonly spec: RemoteConnectionSpec;
  private readonly transport: RemoteTransport;
  /** This project's read surface: its home location over its own RPC and transport (./locationReads.ts). */
  private readonly reads: RemoteLocationReads;
  private readonly terminals: RemoteTerminalManager;
  private readonly machine: ConnectionMachine;
  /** Token embedded in this project's tmux session names — the project id
   *  (default) or a sha of the remote repo path when deterministic session
   *  names are enabled. Resolved once at construction so two clients opening the
   *  same remote repo (deterministic mode) share the session. */
  private readonly nameToken: string;
  /** The `deterministicSessionNames` value that produced {@link nameToken}, kept
   *  with it: the sessions are shared across installs exactly when it is true, and
   *  callback injection must then never touch them (requirement 12). */
  private readonly sharedSessionNames: boolean;
  private readonly callbackEnvironment: CallbackEnvironmentSource | undefined;
  private readonly handleCallback: ((request: unknown) => CallbackReply) | undefined;
  private readonly confirmBackendSwitch: RemoteProviderDeps['confirmBackendSwitch'];
  /**
   * The host this project runs on: it owns the link status, the helper, the
   * dev environment and the broker access, shared with every project on the host.
   * This project keeps only its own transport (its long-lived channels: control
   * PTY, mux bridge, session-per-tab shells) and its own machine, which stores the
   * projection of the host's status (`projectStatus`) plus the channel overlay.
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
  private controlMgr: RemoteTmuxControlManager | null = null;
  /** This project's share of its host's one mux bridge (see ./hostMux.ts). */
  private muxMgr: HostMuxView | null = null;
  private muxTerminals: RemoteMuxTerminalManager | null = null;
  /** An explicit mux shutdown happened; nothing here starts the host's daemon again until the next connect(). */
  private muxShutDown = false;

  /**
   * How agent subcommands reach this host's helper (H13): the host's one helper, over the host's
   * transport. Null unless this project is connected; each call to the result opens its own
   * channel, so nothing here holds a session.
   */
  agentBrokerSpawn(): BrokerSpawn | null {
    return this.phase === 'ready' ? this.host.brokerSpawn() : null;
  }

  /**
   * SFTP for a byte-exact read of a LOCATION on this project's host (step 4, P4.3: binary preview and Download by
   * location): this project's own transport, while the project is connected and its host is `hostKey`; else null.
   * The host's own transport stays private to `HostConnection`; a location read borrows a connected project's, which
   * reaches the same account on the same machine.
   */
  locationSftp(hostKey: string): LocationSftp | null {
    return this.phase === 'ready' && this.host.isUp() && this.host.key === hostKey ? this.transport : null;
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
    this.projectId = projectId;
    this.spec = spec;
    // ONE settings read both names the sessions and decides whether callback
    // injection may write to them.
    this.sharedSessionNames = loadSettings().deterministicSessionNames;
    this.handleCallback = deps.handleCallback;
    this.confirmBackendSwitch = deps.confirmBackendSwitch;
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
    this.nameToken = sessionNameToken(this.sharedSessionNames, projectId, spec.remotePath);
    if (this.sharedSessionNames && this.callbackEnvironment) {
      noteCallbackDisabledForSharedSessions(projectId, 'control-mode');
    }
    this.machine = createConnectionMachine(projectId);
    // Without the app's manager (tests) the project has a host of its own.
    this.host = (deps.hosts ?? new HostConnectionManager({ hostKey: () => projectId })).hostFor(spec);
    this.transport = createRemoteTransport();
    this.reads = new RemoteLocationReads(spec.remotePath, () => this.rpc(), this.transport);
    this.terminals = new RemoteTerminalManager(this.transport, this.nameToken);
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
   * status goes first, as a pooled drop is ordered (a channel manager whose channel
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
    const mux = this.muxMgr;
    this.muxMgr = null;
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
   * The per-project remote tmux control-mode manager. Created lazily on first
   * access so it can be used even before the SSH transport is connected.
   * The opener is evaluated at open-time, ensuring the transport is live.
   */
  tmuxControl(): RemoteTmuxControlManager {
    if (!this.controlMgr) {
      const sessionName = controlSessionName(this.nameToken);
      const cwd = this.spec.remotePath;
      const transport = this.transport;
      const opener = async (): Promise<ControlChannel> => {
        // byobu-safe channel: exec (non-login, no profile.d), explicit PTY,
        // BYOBU_DISABLE=1 belt-and-suspenders. The dedicated cockpit session
        // is created/attached via `new-session -A -s <name>`.
        //
        // Set the GLOBAL history-limit on the socket BEFORE the `-CC
        // new-session`: `new-session -A` creates the initial pane during session
        // creation and `set-option` does NOT resize existing panes, so the option
        // must precede pane creation for the auto-created pane (and later panes)
        // to inherit it.
        //
        // CRITICAL: `set -g` requires a RUNNING server — it does NOT start one.
        // On a fresh host it fails with "error connecting to <socket> (No such
        // file or directory)" and, because these two tmux invocations are chained
        // with `&&` in ONE remote shell command, the failure short-circuits so the
        // `-CC new-session` never runs (the remote control-mode connect bug). So
        // `start-server` first (same invocation via `\;` — the remote shell turns
        // `\;` into a literal `;` arg, tmux's command separator) creates the empty
        // server `set -g` can target. `set -g exit-empty off` then keeps that
        // sessionless server ALIVE so the `history-limit` survives to the
        // `&&`-chained `-CC new-session`, whose pane is created afterwards and so
        // inherits it (without it, the empty server exits between the two
        // invocations and the first cold-start pane falls back to tmux's default
        // scrollback). The `-CC` step creates-or-attaches in control mode. See FR3.
        const baseCmd = [
          `COLORTERM=${TERMINAL_COLORTERM} BYOBU_DISABLE=1 tmux -L ${CONTROL_SOCKET} start-server \\; ${tmuxServerOptionShell()}`,
          '&&',
          'BYOBU_DISABLE=1',
          'tmux',
          '-L',
          CONTROL_SOCKET,
          '-CC',
          'new-session',
          '-A',
          '-s',
          shellQuote(sessionName),
          '-c',
          shellQuote(escapeFormat(cwd)),
        ].join(' ');
        // The dev-env launcher (systemd-scope cap is applied to the shared server
        // by ensure() in connect(); wrapExec is identity for the shipped modes,
        // so the opener is byte-for-byte unchanged). The reserved devcontainer
        // mode would inject its exec wrapper here.
        const cmd = this.host.wrapExec(baseCmd);
        const channel = await transport.openPty(cmd, { cols: 220, rows: 50 });
        // Wrap the transport PtyChannel into a ControlChannel.
        // The transport delivers raw bytes (Uint8Array) with no encoding,
        // preserving the CLAUDE.md raw-byte invariant. The manager's ingest()
        // feeds the parser as Uint8Array (Buffer is a Uint8Array subclass), so
        // we hand each chunk through as a Buffer view without copying or decoding.
        const ctrl: ControlChannel = {
          write: (data: string) => channel.write(data),
          onData: (handler: (chunk: Buffer) => void) => {
            channel.onData((chunk) =>
              handler(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)),
            );
          },
          onClose: (handler: () => void) => {
            channel.onClose(handler);
          },
          close: () => channel.close(),
        };
        return ctrl;
      };
      // Callback injection is applied to THIS manager's session on every attach,
      // unless the session is shared across installs (value captured with
      // `nameToken` at construction, never re-read) or this provider has no source
      // of values yet (until the helper handshake exists the attach path is exactly
      // what it always was). The first pane of a brand-new session is the open
      // decision `acceptFirstPaneLimitation` isolates.
      this.controlMgr = new RemoteTmuxControlManager(
        opener,
        this.sharedSessionNames || !this.callbackEnvironment
          ? undefined
          : {
              projectId: this.projectId,
              sessionName,
              environment: this.callbackEnvironment,
              firstPane: acceptFirstPaneLimitation,
            },
        // Cockpit mux never runs tmux control mode: no open and no reattach may run
        // the opener (`start-server` + `new-session -A`) on the host under it.
        { canAttach: () => loadSettings().terminalBackend !== 'cockpit-mux' },
      );
      // Surface the control-channel reattach cycle in the connection status. The
      // `-CC` channel reconnects independently of the SSH transport, so without
      // this the machine would stay `connected` through a silent flap. This is
      // observability only — the renderer re-init is driven by the `attached`
      // epoch, not by these transitions. Machine guards make illegal transitions
      // (e.g. a hook firing outside the connected/reconnecting window) safe no-ops.
      this.controlMgr.onReconnecting = () => this.machine.toReconnecting();
      this.controlMgr.onReattached = () => this.machine.toConnected();
      // The manager gave up reattaching. From `reconnecting` this fails directly. A channel that flaps (opens, then
      // drops) brings the machine back to `connected` on every successful reattach, and connected->failed is not a
      // legal edge, so the status would stay `connected` over a dead terminal: pass through `reconnecting` (the
      // channel did drop). Any other state (disconnected, connecting, failed) already says the link is not up. The
      // renderer gets no control-mode `exit` for a remote project, so this status is how the panel learns of it.
      // A reattach stopped because the backend is now Cockpit mux: undo the
      // `reconnecting` this manager surfaced for the drop (see restoreAfterControlDrop).
      this.controlMgr.onAbandoned = () => this.restoreAfterControlDrop();
      this.controlMgr.onReattachExhausted = () => {
        const state = this.machine.current().state;
        if (state === 'connected') this.machine.toReconnecting();
        if (state === 'connected' || state === 'reconnecting') this.machine.toFailed('tmux control channel lost');
      };
    }
    return this.controlMgr;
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
    if (!this.muxMgr) {
      this.muxMgr = this.host
        .muxBridge()
        .view(this.projectId, () => this.phase === 'ready' && this.host.isUp());
      if (this.muxShutDown) this.muxMgr.hold();
      wireMuxConnectionStatus(this.muxMgr, this.machine, 'remote');
    }
    return this.muxMgr;
  }

  private muxTerminalManager(): RemoteMuxTerminalManager {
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

  /**
   * The tmux control manager surfaced `reconnecting` for a channel drop and will not
   * reattach (it was closed or stopped for a backend change). When the link itself
   * is up (the helper channel is alive), the project is connected again; otherwise
   * the transport's own transitions own the status.
   */
  private restoreAfterControlDrop(): void {
    if (this.machine.current().state !== 'reconnecting') return;
    if (this.phase === 'ready' && this.host.isUp()) this.machine.toConnected();
  }

  /**
   * End this project's use of tmux control mode for a terminal backend change
   * (docs/ARCHITECTURE.md "Terminal backend switch"): close the manager (its
   * channel, a pending reattach, its timers) and drop it, so a later control-mode
   * use builds a fresh one. With `kill`, also end the project's control session on
   * the host (switching to Cockpit mux: the session would otherwise keep running
   * outside the backend in use). Never touches the tmux SERVER or another project's
   * session: ending the whole backend on a host stays behind the per-host confirm
   * at connect (envLauncher). Best-effort: the kill is bounded and a failure is logged.
   */
  async closeTmuxControl(opts: { kill: boolean }): Promise<void> {
    const mgr = this.controlMgr;
    this.controlMgr = null;
    if (mgr) {
      mgr.close();
      // Whatever the manager was doing (a scheduled reattach, or one already inside
      // its channel open), it put a `reconnecting` here that nothing will now end.
      // The restore itself checks the state and that the helper is alive.
      this.restoreAfterControlDrop();
    }
    if (!opts.kill || this.phase !== 'ready' || !this.host.isUp()) return;
    const cmd = `tmux -L ${CONTROL_SOCKET} kill-session -t ${shellQuote(`=${controlSessionName(this.nameToken)}`)} 2>/dev/null; true`;
    const res = await this.host.exec(cmd, { timeoutMs: 10_000 }).catch((e: unknown) => {
      logger.warn(
        `could not end the tmux control session of ${this.projectId} on ${this.spec.user}@${this.spec.host}: ${String(e)}`,
        'remote-tmux-control',
      );
      return null;
    });
    if (res) {
      logger.info(
        `ended the tmux control session of ${this.projectId} on ${this.spec.user}@${this.spec.host} (terminal backend changed)`,
        'remote-tmux-control',
      );
    }
  }

  /** The control-mode session name for use in IPC responses. */
  tmuxControlSessionName(): string {
    return controlSessionName(this.nameToken);
  }

  /**
   * Kill the dedicated control-mode tmux session on the host (ends all its
   * panes). Mirrors {@link RemoteTerminalManager.close}'s kill path: a one-shot
   * `kill-session` over a non-pty exec channel on the same `agent-cockpit`
   * socket. Best-effort — failures (already gone, transport down) are swallowed.
   */
  async killControlSession(): Promise<void> {
    const cmd = `tmux -L ${CONTROL_SOCKET} kill-session -t ${shellQuote(controlSessionName(this.nameToken))}`;
    // Best-effort: a one-shot exec on the control socket. `exec` rejects when not
    // connected and is lenient on non-zero exit; swallow both (already gone /
    // transport down) as before.
    await this.transport.exec(cmd).catch(() => undefined);
  }

  // Lifecycle — the host first (one SSH connect, one helper, one dev-env ensure per
  // host), then this project's own transport, then this project's callback socket.
  async connect(): Promise<void> {
    const ctx = 'remote-connect';
    // The explicit connect is what lifts an explicit mux shutdown: the daemon may be started on demand again.
    this.muxShutDown = false;
    this.muxMgr?.release();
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
      await this.host.ensure(this.confirmBackendSwitch);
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
    // Channels first, while the project is still up: closing the control manager
    // ends a `reconnecting` it surfaced (restoreAfterControlDrop).
    this.terminals.closeAll();
    this.muxTerminals?.closeAll();
    this.muxTerminals = null;
    this.controlMgr?.close();
    this.controlMgr = null;
    this.muxMgr?.close();
    this.muxMgr = null;
    // Then the status (the host's helper still answers the watch teardown this
    // edge starts), then the socket, the watches, the channels and the host.
    // A project that last failed stays `failed` (failed -> disconnected is not an edge).
    this.phase = 'idle';
    this.phaseDetail = undefined;
    this.recompute();
    await this.releaseProject();
    logger.info(`project disconnect ok: ${this.projectId}`, ctx);
  }

  status(): ConnectionStatus {
    return this.machine.current();
  }

  onStatusChange(handler: (s: ConnectionStatus) => void): () => void {
    return this.machine.subscribe(handler);
  }

  /** The host's live helper RPC client; throws if this project is not connected. */
  private rpc(): HelperRpcClient {
    if (this.phase !== 'ready') {
      throw new Error('RemoteProvider: not connected (helper RPC unavailable)');
    }
    return this.host.rpc();
  }

  /**
   * Every read goes to this project's location read surface (./locationReads.ts), rooted at `remotePath`, over this
   * project's phase-gated helper RPC and its own transport (SFTP): behaviour is exactly that of the code moved there.
   */
  listWorktrees(): Promise<WorktreeRecord[]> {
    return this.reads.listWorktrees();
  }
  getChangeset(worktreePath: string, baseline?: string): Promise<Changeset> {
    return this.reads.getChangeset(worktreePath, baseline);
  }
  getFileDiff(worktreePath: string, filePath: string, baseline?: string): Promise<string> {
    return this.reads.getFileDiff(worktreePath, filePath, baseline);
  }
  getDiffBundle(worktreePath: string, filePath: string, baseline?: string): Promise<DiffBundle> {
    return this.reads.getDiffBundle(worktreePath, filePath, baseline);
  }
  resolveBranchPoint(worktreePath: string): Promise<BranchPoint | null> {
    return this.reads.resolveBranchPoint(worktreePath);
  }
  readFile(path: string, opts?: FileReadOptions): Promise<FileReadResult> {
    return this.reads.readFile(path, opts);
  }
  stat(path: string): Promise<StatResult> {
    return this.reads.stat(path);
  }
  listDir(dirPath: string, worktreePath?: string): Promise<DirEntry[]> {
    return this.reads.listDir(dirPath, worktreePath);
  }
  resolvePath(input: string, opts?: ResolvePathOptions): Promise<ResolvedPath> {
    return this.reads.resolvePath(input, opts);
  }
  readFileBytes(path: string, opts?: FileBytesOptions): Promise<FileBytesResult> {
    return this.reads.readFileBytes(path, opts);
  }
  exportFile(path: string, destAbsPath: string, opts?: { worktreePath?: string }): Promise<void> {
    return this.reads.exportFile(path, destAbsPath, opts);
  }
  detectBeads(base?: string): Promise<boolean> {
    return this.reads.detectBeads(base);
  }
  getTaskGraph(base?: string): Promise<BeadsTaskGraph> {
    return this.reads.getTaskGraph(base);
  }
  getTask(issueId: string, base?: string): Promise<BeadsIssue | null> {
    return this.reads.getTask(issueId, base);
  }
  beadsClose(issueId: string, reason?: string, base?: string): Promise<void> {
    return this.reads.beadsClose(issueId, reason, base);
  }
  beadsReopen(issueId: string, base?: string): Promise<void> {
    return this.reads.beadsReopen(issueId, base);
  }
  beadsComment(issueId: string, message: string, base?: string): Promise<void> {
    return this.reads.beadsComment(issueId, message, base);
  }
  beadsCreate(input: BeadsCreateInput, base?: string): Promise<string | null> {
    return this.reads.beadsCreate(input, base);
  }
  beadsListComments(issueId: string, base?: string): Promise<BeadsComment[]> {
    return this.reads.beadsListComments(issueId, base);
  }

  // Terminal — tmux by default; cockpit-mux uses the raw MessagePack bridge.
  async openTerminal(opts: TerminalOpenOptions): Promise<TerminalHandle> {
    if (opts.harness) throw new Error(HARNESS_TERMINAL_LOCAL_ONLY);
    const cwd = opts.cwd ?? this.spec.remotePath;
    if (loadSettings().terminalBackend === 'cockpit-mux') {
      return this.muxTerminalManager().open({ ...opts, cwd });
    }
    return this.terminals.open({ ...opts, cwd });
  }
  async splitMuxTerminal(
    sourceId: string,
    id: string,
    direction?: 'horizontal' | 'vertical',
  ): Promise<TerminalHandle> {
    return this.muxTerminalManager().split(sourceId, id, direction);
  }
  async newMuxWindow(
    sourceId: string,
    id: string,
    cwd?: string,
    harness?: HarnessTerminalSpec,
  ): Promise<TerminalHandle> {
    if (harness) throw new Error(HARNESS_TERMINAL_LOCAL_ONLY);
    return this.muxTerminalManager().newWindow(sourceId, id, cwd);
  }
  // Agent sessions are local-only, so a remote project never offers a harness window.
  async harnessTerminalSupport(): Promise<HarnessTerminalSupport> {
    return { open: false, resume: false };
  }
  async harnessTerminalInfo(): Promise<null> {
    return null;
  }
  async resumeHarnessTerminal(): Promise<void> {
    throw new Error(HARNESS_TERMINAL_LOCAL_ONLY);
  }
  async writeTerminal(id: string, data: string, kind?: TerminalWriteKind): Promise<void> {
    if (this.muxTerminals?.has(id)) {
      await this.muxTerminals.write(id, data, kind);
      return;
    }
    this.terminals.write(id, data);
  }
  async resizeTerminal(id: string, cols: number, rows: number): Promise<void> {
    if (this.muxTerminals?.has(id)) {
      await this.muxTerminals.resize(id, cols, rows);
      return;
    }
    this.terminals.resize(id, cols, rows);
  }
  async scrollbackTerminal(
    id: string,
    before: number,
    count: number,
  ): Promise<TerminalScrollbackLine[]> {
    if (loadSettings().terminalBackend !== 'cockpit-mux') return [];
    return this.muxTerminalManager().scrollback(id, before, count);
  }
  /** Not asked of a remote host's tmux (hand-offs refuse on unknown). */
  async terminalPaneState(): Promise<null> {
    return null;
  }
  async setTerminalBroadcast(id: string, enabled: boolean): Promise<void> {
    if (this.muxTerminals?.has(id)) await this.muxTerminals.setBroadcast(id, enabled);
  }
  async setTerminalBroadcastScope(id: string, scope: 'window' | 'session'): Promise<void> {
    if (this.muxTerminals?.has(id)) await this.muxTerminals.setBroadcastScope(id, scope);
  }
  onTerminalData(id: string, handler: TerminalDataHandler): () => void {
    if (this.muxTerminals?.has(id)) return this.muxTerminals.onData(id, handler);
    return this.terminals.onData(id, handler);
  }
  onTerminalExit(id: string, handler: TerminalExitHandler): () => void {
    if (this.muxTerminals?.has(id)) return this.muxTerminals.onExit(id, handler);
    return this.terminals.onExit(id, handler);
  }
  async closeTerminal(id: string, opts?: { kill?: boolean }): Promise<void> {
    if (
      loadSettings().terminalBackend === 'cockpit-mux' ||
      this.muxTerminals?.has(id) ||
      this.muxTerminals?.hasDetached(id)
    ) {
      await this.muxTerminalManager().close(id, opts);
      return;
    }
    this.terminals.close(id, opts);
  }
  async listTerminals(): Promise<string[]> {
    if (loadSettings().terminalBackend === 'cockpit-mux')
      return this.muxTerminalManager().listSessions();
    return this.terminals.listSessions();
  }
  async listMuxSessions(): Promise<MuxSessionInfo[]> {
    return this.muxTerminals?.listMuxSessions() ?? [];
  }
  async listMuxTopology(): Promise<MuxTopologySnapshot> {
    return this.muxTerminalManager().listMuxTopology();
  }
  async selectMuxWindow(sessionId: string, windowId: string): Promise<MuxTopologySnapshot> {
    return this.muxTerminalManager().selectMuxWindow(sessionId, windowId);
  }
  async selectMuxPane(
    sessionId: string,
    windowId: string,
    paneId: string,
  ): Promise<MuxTopologySnapshot> {
    return this.muxTerminalManager().selectMuxPane(sessionId, windowId, paneId);
  }
  async zoomMuxPane(
    sessionId: string,
    windowId: string,
    paneId: string | null,
  ): Promise<MuxTopologySnapshot> {
    return this.muxTerminalManager().zoomMuxPane(sessionId, windowId, paneId);
  }
  async resizeMuxSplit(
    sessionId: string,
    windowId: string,
    paneId: string,
    ratio: number,
  ): Promise<MuxTopologySnapshot> {
    return this.muxTerminalManager().resizeMuxSplit(sessionId, windowId, paneId, ratio);
  }
  async destroyMuxWindow(sessionId: string, windowId: string): Promise<MuxTopologySnapshot> {
    return this.muxTerminalManager().destroyWindow(sessionId, windowId);
  }
  /** Move one mux window to another project on the same daemon (step 4, P4.6; `window.move`). */
  async moveMuxWindow(windowId: string, targetProjectId: string): Promise<MuxWindowMoved> {
    return this.muxTerminalManager().moveWindow(windowId, targetProjectId);
  }
  async destroyMuxSession(sessionId: string): Promise<void> {
    await this.muxTerminalManager().destroySession(sessionId);
  }
  async pinMuxSession(sessionId: string, pinned: boolean): Promise<void> {
    await this.muxTerminalManager().pinSession(sessionId, pinned);
  }
  /** See {@link shutdownMuxLatched}; with no channel nothing is reached (`not-open`). */
  async shutdownMux(): Promise<MuxShutdownOutcome> {
    const terminals = this.muxTerminals;
    const connection = this.muxMgr;
    const outcome = await shutdownMuxLatched({
      connection,
      terminals,
      setLatched: (latched) => {
        this.muxShutDown = latched;
      },
      projectId: this.projectId,
    });
    // A disconnect or connect during the await may have replaced them: only the instances that were shut down go.
    if (outcome === 'stopped') {
      if (this.muxTerminals === terminals) this.muxTerminals = null;
      if (this.muxMgr === connection) this.muxMgr = null;
    }
    return outcome;
  }
  releaseMuxShutdown(): void {
    this.muxShutDown = false;
    this.muxMgr?.release();
  }
  /** Another project stopped the daemon this one uses: latch, and drop the channel and terminals of the gone daemon. */
  latchMuxShutdown(): void {
    this.muxShutDown = true;
    this.muxTerminals?.closeAll();
    this.muxTerminals = null;
    this.muxMgr?.close();
    this.muxMgr = null;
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
