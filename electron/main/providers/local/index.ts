/**
 * LocalProvider — WorkspaceProvider backed by direct local filesystem/git/beads
 * access and (later) a node-pty terminal and chokidar watch.
 *
 * This module implements the read surface (br h7a.2.2). The terminal methods
 * are implemented by the PTY host task (br h7a.3.1) and watch by the chokidar
 * task (br h7a.2.3); until then they throw a clear NotImplemented error.
 */
import type {
  BeadsComment,
  BeadsCreateInput,
  BeadsIssue,
  BeadsTaskGraph,
  Changeset,
  WorktreeRecord,
} from '@shared/ipc/channels';
import type {
  DiffBundle,
  DirEntry,
  ConnectionStatus,
  FileBytesOptions,
  FileBytesResult,
  FileReadOptions,
  FileReadResult,
  MuxAgentPaneApi,
  MuxSessionInfo,
  MuxShutdownOutcome,
  MuxTopologySnapshot,
  ProjectKind,
  ResolvedPath,
  ResolvePathOptions,
  StatResult,
  TerminalDataHandler,
  TerminalExitHandler,
  HarnessTerminalInfo,
  ResumeExpectation,
  HarnessTerminalSupport,
  TerminalHandle,
  TerminalOpenOptions,
  TerminalPaneState,
  TerminalScrollbackLine,
  TerminalWriteKind,
  WatchHandler,
  WatchSubscription,
  WorkspaceProvider,
} from '../types';
import { LocalLocationReads } from './locationReads';
import { LocalWatchManager } from './watch';
import { LocalTerminalManager, hasTmux } from './terminal';
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import { LocalMuxLauncher, localMuxHome } from './mux';
import {
  RemoteMuxConnectionManager,
  shutdownMuxLatched,
  wireMuxConnectionStatus,
} from '../remote/muxConnection';
import { RemoteMuxTerminalManager, type MuxWindowMoved } from '../remote/muxTerminal';
import { sessionNameToken } from '../sessionKey';
import { loadSettings } from '../../config';
import { createConnectionMachine, type ConnectionMachine } from '../connectionMachine';
import type { BranchPoint } from '@shared/ipc/channels';
import { NO_CALLBACK_ENVIRONMENT, type CallbackEnvironmentSource } from '@shared/callback/env';
import { noteCallbackDisabledForSharedSessions } from '../../callback/sharedSessions';

export interface LocalProviderDeps {
  /**
   * This project's callback environment (the broker's live socket plus the CLI
   * the app links). Absent means nothing is injected into any of its terminals.
   */
  callbackEnvironment?: CallbackEnvironmentSource;
}

export class LocalProvider implements WorkspaceProvider {
  readonly kind: ProjectKind = 'local';
  readonly projectId: string;
  private readonly rootPath: string;
  // Local access has no real transport: a local project is always considered
  // connected once the provider is instantiated. The machine short-circuits to
  // connected immediately so disconnect/reconnect intents from the UI are
  // guarded no-ops (illegal transitions are rejected by the machine).
  private readonly machine: ConnectionMachine;
  private readonly watch: LocalWatchManager;
  /** This project's read surface: its home location (./locationReads.ts). */
  private readonly reads: LocalLocationReads;
  private readonly terminals: LocalTerminalManager;
  private readonly callbackEnvironment: CallbackEnvironmentSource | undefined;
  private muxConnectionManager: RemoteMuxConnectionManager | null = null;
  private muxTerminals: RemoteMuxTerminalManager | null = null;
  /** An explicit mux shutdown happened; nothing here starts the daemon again until the next connect(). */
  private muxShutDown = false;

  constructor(projectId: string, rootPath: string, deps: LocalProviderDeps = {}) {
    this.projectId = projectId;
    this.rootPath = rootPath;
    this.machine = createConnectionMachine(projectId, 'connected');
    this.watch = new LocalWatchManager(rootPath);
    this.reads = new LocalLocationReads(rootPath);
    this.callbackEnvironment = deps.callbackEnvironment;
    // ONE settings read both NAMES the session-per-tab sessions and decides whether
    // callback injection may write to them (requirement 12): with shared session
    // names the sockets of different installs would collide, so this provider's
    // session-per-tab terminals get no injection and no `update-environment` entry
    // of their own, whatever the setting says later. Mux sessions are namespaced by
    // the raw project id and are not gated.
    const sharedSessionNames = loadSettings().deterministicSessionNames;
    const token = sessionNameToken(sharedSessionNames, projectId, rootPath);
    if (sharedSessionNames && deps.callbackEnvironment) {
      noteCallbackDisabledForSharedSessions(projectId, 'session-per-tab');
    }
    this.terminals = new LocalTerminalManager(rootPath, token, {
      ...(deps.callbackEnvironment && !sharedSessionNames
        ? { callbackEnvironment: deps.callbackEnvironment }
        : {}),
    });
  }

  private muxTerminalManager(): RemoteMuxTerminalManager {
    if (!this.muxTerminals) {
      const launcher = new LocalMuxLauncher();
      this.muxConnectionManager = new RemoteMuxConnectionManager(
        () => launcher.launch(),
        this.projectId,
      );
      if (this.muxShutDown) this.muxConnectionManager.hold();
      // The local project has no transport lifecycle, but its mux daemon can
      // still disappear. Surface that sub-resource outage through the shared
      // machine without ever treating the project itself as disconnected.
      wireMuxConnectionStatus(this.muxConnectionManager, this.machine, 'local');
      this.muxTerminals = new RemoteMuxTerminalManager(
        this.muxConnectionManager,
        this.rootPath,
        this.projectId,
        () => loadSettings().muxPersistScrollback,
        () => loadSettings().muxScrollbackLines,
        this.callbackEnvironment ?? NO_CALLBACK_ENVIRONMENT,
      );
    }
    return this.muxTerminals;
  }

  // Lifecycle — local access has no transport; always connected.
  async connect(): Promise<void> {
    // The explicit connect is what lifts an explicit mux shutdown: the daemon may be started on demand again.
    this.muxShutDown = false;
    this.muxConnectionManager?.release();
    // Local is always connected; machine was initialized to 'connected'.
    // Re-emit via shortCircuit so any late subscriber gets the current status.
    this.machine.shortCircuitConnected();
  }
  async disconnect(): Promise<void> {
    this.terminals.closeAll();
    this.muxTerminals?.closeAll();
    this.muxTerminals = null;
    this.muxConnectionManager?.close();
    this.muxConnectionManager = null;
    await this.watch.closeAll();
    // Local disconnect/reconnect intents are no-ops at the machine level
    // (connected->disconnected is a legal transition but local should not flow
    // remote transitions). We honor the teardown for resource cleanup but do
    // not change the connection status: the machine's guard will reject any
    // illegal follow-on transition anyway.
  }
  status(): ConnectionStatus {
    return this.machine.current();
  }
  onStatusChange(handler: (s: ConnectionStatus) => void): () => void {
    return this.machine.subscribe(handler);
  }

  /**
   * Every read goes to this project's location read surface (./locationReads.ts), rooted at `rootPath`: behaviour is
   * exactly that of the code moved there.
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

  // Terminal (node-pty)
  async openTerminal(opts: TerminalOpenOptions): Promise<TerminalHandle> {
    if (loadSettings().terminalBackend === 'cockpit-mux') {
      return this.muxTerminalManager().open({ ...opts, cwd: opts.cwd ?? this.rootPath });
    }
    return this.terminals.open(opts);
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
    return this.muxTerminalManager().newWindow(sourceId, id, cwd, harness);
  }
  async harnessTerminalSupport(): Promise<HarnessTerminalSupport> {
    const backend = loadSettings().terminalBackend;
    if (backend === 'cockpit-mux') {
      // The window itself needs only the create operations every daemon has; Resume needs `pane.respawn`.
      const resume = await this.muxTerminalManager().canRespawn().catch(() => null);
      return resume === null ? { open: true, resume: false, resumeUnknown: true } : { open: true, resume };
    }
    if (backend === 'session-per-tab') return { open: hasTmux(), resume: false };
    return { open: false, resume: false };
  }
  async harnessTerminalInfo(id: string): Promise<HarnessTerminalInfo | null> {
    // Not only an attached pane: after an app restart a background window is just listed by the daemon.
    if (loadSettings().terminalBackend !== 'cockpit-mux') return null;
    const info = await this.muxTerminalManager().harnessInfo(id);
    return info
      ? { harness: info.harness, sessionId: info.resume ?? '', cwd: info.cwd, recovered: info.recovered }
      : null;
  }
  async resumeHarnessTerminal(id: string, expected?: ResumeExpectation): Promise<void> {
    if (!this.muxTerminals?.has(id)) throw new Error('only a cockpit-mux terminal can be resumed');
    await this.muxTerminals.resumeHarness(id, expected);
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
  async terminalPaneState(id: string): Promise<TerminalPaneState | null> {
    // Mux terminals have their own (broadcast) check; only a session-per-tab tmux session is asked.
    if (this.muxTerminals?.has(id) || loadSettings().terminalBackend === 'cockpit-mux') return null;
    return this.terminals.paneState(id);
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
  /**
   * The agent-pane surface of this project's cockpit mux; null for any other terminal backend (tmux and
   * session-per-tab projects never place agent panes).
   */
  muxAgentPanes(): MuxAgentPaneApi | null {
    if (loadSettings().terminalBackend !== 'cockpit-mux') return null;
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
  /** See {@link shutdownMuxLatched}; with no channel the daemon's socket is probed without launching. */
  async shutdownMux(): Promise<MuxShutdownOutcome> {
    const terminals = this.muxTerminals;
    const connection = this.muxConnectionManager;
    const outcome = await shutdownMuxLatched({
      connection,
      terminals,
      setLatched: (latched) => {
        this.muxShutDown = latched;
      },
      probe: () => new LocalMuxLauncher().connectExisting(),
      projectId: this.projectId,
    });
    // A disconnect or connect during the await may have replaced them: only the instances that were shut down go.
    if (outcome === 'stopped') {
      if (this.muxTerminals === terminals) this.muxTerminals = null;
      if (this.muxConnectionManager === connection) this.muxConnectionManager = null;
    }
    return outcome;
  }
  releaseMuxShutdown(): void {
    this.muxShutDown = false;
    this.muxConnectionManager?.release();
  }
  /** Another project stopped the daemon this one uses: latch, and drop the channel and terminals of the gone daemon. */
  latchMuxShutdown(): void {
    this.muxShutDown = true;
    this.muxTerminals?.closeAll();
    this.muxTerminals = null;
    this.muxConnectionManager?.close();
    this.muxConnectionManager = null;
  }
  muxDaemonKey(): string {
    return `local:${localMuxHome()}`;
  }

  // Watch (chokidar, debounced)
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
