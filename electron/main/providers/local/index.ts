/**
 * LocalProvider — WorkspaceProvider backed by direct local filesystem/git/beads
 * access, this computer's cockpit-mux daemon for terminals, and a working-tree
 * watch. The reads, the mux pass-throughs and the explicit mux shutdown latch
 * are shared with RemoteProvider (../providerBase.ts).
 */
import type {
  MuxAgentPaneApi,
  ProjectKind,
  TerminalDataHandler,
  TerminalExitHandler,
  HarnessTerminalInfo,
  ResumeExpectation,
  HarnessTerminalSupport,
  TerminalHandle,
  TerminalOpenOptions,
  WatchHandler,
  WatchSubscription,
  WorkspaceProvider,
} from '../types';
import { ProviderBase } from '../providerBase';
import { LocalLocationReads } from './locationReads';
import { LocalWatchManager } from './watch';
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import { LocalMuxLauncher, localMuxHome } from './mux';
import { RemoteMuxConnectionManager, type MuxShutdownTarget } from '../remote/muxConnection';
import { RemoteMuxTerminalManager } from '../remote/muxTerminal';
import { loadSettings } from '../../config';
import { createConnectionMachine } from '../connectionMachine';
import { NO_CALLBACK_ENVIRONMENT, type CallbackEnvironmentSource } from '@shared/callback/env';

export interface LocalProviderDeps {
  /**
   * This project's callback environment (the broker's live socket plus the CLI
   * the app links). Absent means nothing is injected into any of its terminals.
   */
  callbackEnvironment?: CallbackEnvironmentSource;
}

export class LocalProvider
  extends ProviderBase<RemoteMuxConnectionManager>
  implements WorkspaceProvider
{
  readonly kind: ProjectKind = 'local';
  private readonly rootPath: string;
  private readonly watch: LocalWatchManager;
  /** This project's read surface: its home location (./locationReads.ts), rooted at `rootPath`. */
  protected override readonly reads: LocalLocationReads;
  private readonly callbackEnvironment: CallbackEnvironmentSource | undefined;

  constructor(projectId: string, rootPath: string, deps: LocalProviderDeps = {}) {
    // Local access has no real transport: a local project is always considered
    // connected once the provider is instantiated. The machine short-circuits to
    // connected immediately so disconnect/reconnect intents from the UI are
    // guarded no-ops (illegal transitions are rejected by the machine).
    super(projectId, createConnectionMachine(projectId, 'connected'));
    this.rootPath = rootPath;
    this.watch = new LocalWatchManager(rootPath);
    this.reads = new LocalLocationReads(rootPath);
    this.callbackEnvironment = deps.callbackEnvironment;
  }

  protected override muxTerminalManager(): RemoteMuxTerminalManager {
    if (!this.muxTerminals) {
      const launcher = new LocalMuxLauncher();
      // The local project has no transport lifecycle, but its mux daemon can
      // still disappear. Surface that sub-resource outage through the shared
      // machine without ever treating the project itself as disconnected
      // (adoptMuxChannel wires it with the local scope).
      const connection = this.adoptMuxChannel(
        new RemoteMuxConnectionManager(() => launcher.launch(), this.projectId),
      );
      this.muxTerminals = new RemoteMuxTerminalManager(
        connection,
        this.rootPath,
        this.projectId,
        () => loadSettings().muxPersistScrollback,
        () => loadSettings().muxScrollbackLines,
        this.callbackEnvironment ?? NO_CALLBACK_ENVIRONMENT,
      );
    }
    return this.muxTerminals;
  }

  /** With no channel, the daemon's socket is probed without launching. */
  protected override muxShutdownProbe(): MuxShutdownTarget['probe'] {
    return () => new LocalMuxLauncher().connectExisting();
  }

  // Lifecycle — local access has no transport; always connected.
  async connect(): Promise<void> {
    // The explicit connect is what lifts an explicit mux shutdown: the daemon may be started on demand again.
    this.releaseMuxShutdown();
    // Local is always connected; machine was initialized to 'connected'.
    // Re-emit via shortCircuit so any late subscriber gets the current status.
    this.machine.shortCircuitConnected();
  }
  async disconnect(): Promise<void> {
    this.closeMux();
    await this.watch.closeAll();
    // Local disconnect/reconnect intents are no-ops at the machine level
    // (connected->disconnected is a legal transition but local should not flow
    // remote transitions). We honor the teardown for resource cleanup but do
    // not change the connection status: the machine's guard will reject any
    // illegal follow-on transition anyway.
  }

  // Terminal (this computer's cockpit-mux daemon); the pass-throughs shared with remote are in ProviderBase.
  async openTerminal(opts: TerminalOpenOptions): Promise<TerminalHandle> {
    return this.muxTerminalManager().open({ ...opts, cwd: opts.cwd ?? this.rootPath });
  }
  async newMuxWindow(
    sourceId: string,
    id: string,
    cwd?: string,
    harness?: HarnessTerminalSpec,
  ): Promise<TerminalHandle> {
    return this.muxTerminalManager().newWindow(sourceId, id, cwd, harness);
  }
  async harnessTerminalSupport(): Promise<HarnessTerminalSupport> {
    // The window itself needs only the create operations every daemon has; Resume needs `pane.respawn`.
    const resume = await this.muxTerminalManager().canRespawn().catch(() => null);
    return resume === null ? { open: true, resume: false, resumeUnknown: true } : { open: true, resume };
  }
  async harnessTerminalInfo(id: string): Promise<HarnessTerminalInfo | null> {
    // Not only an attached pane: after an app restart a background window is just listed by the daemon.
    const info = await this.muxTerminalManager().harnessInfo(id);
    return info
      ? { harness: info.harness, sessionId: info.resume ?? '', cwd: info.cwd, recovered: info.recovered }
      : null;
  }
  async resumeHarnessTerminal(id: string, expected?: ResumeExpectation): Promise<void> {
    if (!this.muxTerminals?.has(id)) throw new Error('only a cockpit-mux terminal can be resumed');
    await this.muxTerminals.resumeHarness(id, expected);
  }
  // Not shared with remote: here a subscription for a terminal this provider does not hold is a no-op (it never
  // creates the manager); RemoteProvider subscribes through its manager, creating it on demand.
  onTerminalData(id: string, handler: TerminalDataHandler): () => void {
    return this.muxTerminals?.has(id) ? this.muxTerminals.onData(id, handler) : () => undefined;
  }
  onTerminalExit(id: string, handler: TerminalExitHandler): () => void {
    return this.muxTerminals?.has(id) ? this.muxTerminals.onExit(id, handler) : () => undefined;
  }
  /** The agent-pane surface of this project's cockpit mux. */
  muxAgentPanes(): MuxAgentPaneApi {
    const mux = this.muxTerminalManager();
    return {
      supported: () => mux.agentPanesKnown() !== false,
      created: () => mux.agentPanesKnown() === true,
      topology: () => mux.listMuxTopology(),
      createAgentPane: (req) => mux.createAgentPane(req),
      destroyPane: (paneSessionId) => mux.destroySession(paneSessionId),
      selectWindow: (logicalSessionId, windowId) => mux.selectMuxWindow(logicalSessionId, windowId),
    };
  }
  muxDaemonKey(): string {
    return `local:${localMuxHome()}`;
  }

  // Watch (debounced)
  async subscribeWatch(globs: string[], handler: WatchHandler): Promise<WatchSubscription> {
    return this.watch.subscribe(globs, handler);
  }
  async subscribeWorktreeWatch(
    worktreePath: string,
    handler: WatchHandler,
  ): Promise<WatchSubscription> {
    return this.watch.subscribeWorktree(worktreePath, handler);
  }
}
