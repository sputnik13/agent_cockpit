/**
 * ProviderBase — the part of a WorkspaceProvider that a local and a remote project share: the connection status (one
 * `ConnectionMachine` per project), the read surface (every read goes to the project's location reads), the mux
 * terminal pass-throughs, and the explicit mux shutdown latch with its channel and terminal manager.
 *
 * A subclass supplies three things: its location read surface (`reads`), how it builds its mux terminal manager
 * (`muxTerminalManager()`, which adopts its channel through `adoptMuxChannel`), and how an explicit shutdown with no
 * channel reaches a daemon that is already running (`muxShutdownProbe()`: local probes its socket, remote reaches
 * nothing). Everything that differs between the two (lifecycle, opening a terminal, harness windows, the data and exit
 * subscriptions, the daemon key, the watches) stays in the subclass. The contract both must keep is pinned by
 * providerBase.test.ts.
 */
import type {
  BeadsComment,
  BeadsCreateInput,
  BeadsIssue,
  BeadsTaskGraph,
  BranchPoint,
  Changeset,
  WorktreeRecord,
} from '@shared/ipc/channels';
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import type { LocationReads } from '../locations/types';
import type {
  ConnectionStatus,
  DiffBundle,
  DirEntry,
  FileBytesOptions,
  FileBytesResult,
  FileReadOptions,
  FileReadResult,
  MuxSessionInfo,
  MuxShutdownOutcome,
  MuxTopologySnapshot,
  ProjectKind,
  ResolvedPath,
  ResolvePathOptions,
  StatResult,
  TerminalHandle,
  TerminalScrollbackLine,
  TerminalWriteKind,
} from './types';
import type { ConnectionMachine } from './connectionMachine';
import {
  shutdownMuxLatched,
  wireMuxConnectionStatus,
  type MuxChannel,
  type MuxShutdownTarget,
} from './remote/muxConnection';
import type { MuxWindowMoved, RemoteMuxTerminalManager } from './remote/muxTerminal';

export abstract class ProviderBase<C extends MuxChannel> {
  abstract readonly kind: ProjectKind;
  readonly projectId: string;
  protected readonly machine: ConnectionMachine;
  /**
   * The project's mux channel: a channel manager of its own (local) or its view of its host's one mux bridge (remote).
   * Created on demand through {@link adoptMuxChannel}.
   */
  protected muxConnectionManager: C | null = null;
  protected muxTerminals: RemoteMuxTerminalManager | null = null;
  /** An explicit mux shutdown happened; nothing here starts the daemon again until the next connect(). */
  protected muxShutDown = false;

  /** This project's read surface: its home location (local or remote ./locationReads.ts). */
  protected abstract readonly reads: LocationReads;
  /** This project's mux terminal manager, created on demand over its channel (see {@link adoptMuxChannel}). */
  protected abstract muxTerminalManager(): RemoteMuxTerminalManager;
  /** What an explicit shutdown with no channel uses to reach a daemon already running, without starting one. */
  protected abstract muxShutdownProbe(): MuxShutdownTarget['probe'];

  protected constructor(projectId: string, machine: ConnectionMachine) {
    this.projectId = projectId;
    this.machine = machine;
  }

  /**
   * Make `channel` the project's mux channel: held at once when the project is latched (so an on-demand open refuses
   * instead of starting the daemon), and its reconnect cycle reported through the project's machine by the project's
   * kind (see {@link wireMuxConnectionStatus}).
   */
  protected adoptMuxChannel(channel: C): C {
    this.muxConnectionManager = channel;
    if (this.muxShutDown) channel.hold();
    wireMuxConnectionStatus(channel, this.machine, this.kind);
    return channel;
  }

  /** Close the mux terminals and the channel (each request is written before the channel closes), and forget both. */
  protected closeMux(): void {
    this.muxTerminals?.closeAll();
    this.muxTerminals = null;
    this.muxConnectionManager?.close();
    this.muxConnectionManager = null;
  }

  status(): ConnectionStatus {
    return this.machine.current();
  }
  onStatusChange(handler: (s: ConnectionStatus) => void): () => void {
    return this.machine.subscribe(handler);
  }

  /** Every read goes to this project's location read surface, rooted at its home: behaviour is exactly that surface's. */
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

  // Terminal — the project's cockpit-mux daemon (this computer's, or the host's through its one bridge).
  async splitMuxTerminal(
    sourceId: string,
    id: string,
    direction?: 'horizontal' | 'vertical',
  ): Promise<TerminalHandle> {
    return this.muxTerminalManager().split(sourceId, id, direction);
  }
  /** A new terminal window in `cwd`, made by main with no view attached yet (`windows:create`). */
  async createMuxWindow(id: string, cwd: string, harness?: HarnessTerminalSpec): Promise<TerminalHandle> {
    return this.muxTerminalManager().createWindow(id, cwd, harness);
  }
  // A write, resize or broadcast change for a terminal this provider does not hold (closed, or never opened) is a no-op.
  async writeTerminal(id: string, data: string, kind?: TerminalWriteKind): Promise<void> {
    if (this.muxTerminals?.has(id)) await this.muxTerminals.write(id, data, kind);
  }
  async resizeTerminal(id: string, cols: number, rows: number): Promise<void> {
    if (this.muxTerminals?.has(id)) await this.muxTerminals.resize(id, cols, rows);
  }
  async scrollbackTerminal(
    id: string,
    before: number,
    count: number,
  ): Promise<TerminalScrollbackLine[]> {
    return this.muxTerminalManager().scrollback(id, before, count);
  }
  async setTerminalBroadcast(id: string, enabled: boolean): Promise<void> {
    if (this.muxTerminals?.has(id)) await this.muxTerminals.setBroadcast(id, enabled);
  }
  async setTerminalBroadcastScope(id: string, scope: 'window' | 'session'): Promise<void> {
    if (this.muxTerminals?.has(id)) await this.muxTerminals.setBroadcastScope(id, scope);
  }
  async closeTerminal(id: string, opts?: { kill?: boolean }): Promise<void> {
    await this.muxTerminalManager().close(id, opts);
  }
  async listTerminals(): Promise<string[]> {
    return this.muxTerminalManager().listSessions();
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
  /** Move one mux window to another project on the same daemon (step 4; `window.move`). */
  async moveMuxWindow(windowId: string, targetProjectId: string): Promise<MuxWindowMoved> {
    return this.muxTerminalManager().moveWindow(windowId, targetProjectId);
  }
  async destroyMuxSession(sessionId: string): Promise<void> {
    await this.muxTerminalManager().destroySession(sessionId);
  }
  async pinMuxSession(sessionId: string, pinned: boolean): Promise<void> {
    await this.muxTerminalManager().pinSession(sessionId, pinned);
  }

  /**
   * See {@link shutdownMuxLatched}; with no channel, a daemon already running is reached only through
   * {@link muxShutdownProbe} (local: its socket, without launching; remote: nothing, `not-open`).
   */
  async shutdownMux(): Promise<MuxShutdownOutcome> {
    const terminals = this.muxTerminals;
    const connection = this.muxConnectionManager;
    const outcome = await shutdownMuxLatched({
      connection,
      terminals,
      setLatched: (latched) => {
        this.muxShutDown = latched;
      },
      probe: this.muxShutdownProbe(),
      projectId: this.projectId,
    });
    // A disconnect or connect during the await may have replaced them: only the instances that were shut down go.
    if (outcome === 'stopped') {
      if (this.muxTerminals === terminals) this.muxTerminals = null;
      if (this.muxConnectionManager === connection) this.muxConnectionManager = null;
    }
    return outcome;
  }
  /** Lift the latch (the per-daemon settlement, and every explicit connect()): the daemon may start on demand again. */
  releaseMuxShutdown(): void {
    this.muxShutDown = false;
    this.muxConnectionManager?.release();
  }
  /** Another project stopped the daemon this one uses: latch, and drop the channel and terminals of the gone daemon. */
  latchMuxShutdown(): void {
    this.muxShutDown = true;
    this.closeMux();
  }
}
