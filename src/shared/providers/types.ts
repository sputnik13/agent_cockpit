/**
 * WorkspaceProvider — the transport-agnostic seam between renderer panels and a
 * project's data/terminal, regardless of whether the project is local or
 * accessed over SSH. `LocalProvider` and `RemoteProvider` implement this; the
 * renderer consumes it through a provider-client proxy. Panels never know which
 * transport backs the active provider.
 *
 * Repository access is read-only — the embedded terminal is the only write
 * path INTO a project. One deliberate, bounded exception: `exportFile` copies
 * a file OUT of the repository to a user-chosen destination on the app host
 * (the Download capability), at explicit user request. It never writes into
 * the repository, local or remote, and it is not license to reopen the
 * read-only model. Methods are async because the renderer always reaches a
 * provider over IPC (and, for remote, over SSH).
 *
 * See docs/ARCHITECTURE.md "System Overview and Boundaries".
 */
import type { HarnessTerminalSpec } from '../agent/terminalCommand';
import type {
  BeadsComment,
  BeadsCreateInput,
  BeadsIssue,
  BeadsTaskGraph,
  BranchPoint,
  Changeset,
  WorktreeRecord,
} from '../ipc/channels';

export type ProjectKind = 'local' | 'remote';

export interface LocalConnectionSpec {
  kind: 'local';
  /** Absolute path to the repository root on this machine. */
  rootPath: string;
}

export interface RemoteConnectionSpec {
  kind: 'remote';
  host: string;
  user: string;
  port: number;
  /** Optional explicit identity file; otherwise the SSH agent/default keys. */
  identityPath?: string;
  /** Absolute path to the repository root on the remote host. */
  remotePath: string;
}

export type ConnectionSpec = LocalConnectionSpec | RemoteConnectionSpec;

export type ConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'failed';

export interface ConnectionStatus {
  state: ConnectionState;
  /** Human-readable detail (e.g. "uploading helper", an error message). */
  detail?: string;
  /** ISO timestamp of the last state transition. */
  since: string;
}

// ---- Terminal --------------------------------------------------------------

/**
 * Terminal kind:
 * - `terminal`: a pane of the project's terminal workspace (many per project)
 * - `run`: the Run panel's private terminal (one per project, its own one-pane mux session, never a workspace tab)
 */
export type TerminalKind = 'terminal' | 'run';

/**
 * What the caller checked before asking for a resume: the stored spec read a second time inside the provider must
 * name the same harness and session, and the process starts in `cwd` (the consent-resolved real path), never in
 * the stored, unchecked directory.
 */
export interface ResumeExpectation {
  harness: HarnessTerminalSpec['harness'];
  sessionId: string;
  cwd: string;
  /** Pi: the session's recorded tool level, read by main (the window never stores it). */
  toolAccess?: HarnessTerminalSpec['toolAccess'];
  /** A remote host only: the harness executable as that host resolved it now (a local resume runs by bare name). */
  exe?: string;
  /** The PATH for it, as resolved on a remote host now. */
  path?: string;
}

/**
 * What a project's terminal backend can do for a harness session as a terminal window. `open`: the backend can
 * run the harness TUI in a window (cockpit-mux; a remote host's only when its daemon has `pane.respawn`). `resume`: a recovered window
 * can be started again (the mux daemon has `pane.respawn`). Both false hides every harness-terminal affordance.
 */
export interface HarnessTerminalSupport {
  /** True when whether the daemon can resume could not be told (a transient failure): `resume` is false but not a verdict. */
  resumeUnknown?: boolean;
  open: boolean;
  resume: boolean;
}

/** The recorded harness session of a terminal window, re-validated by main. */
export interface HarnessTerminalInfo {
  harness: HarnessTerminalSpec['harness'];
  sessionId: string;
  cwd: string;
  /** The process is gone (the mux recovered the pane after a restart): Resume applies. */
  recovered: boolean;
}

export interface TerminalOpenOptions {
  /** Working directory; defaults to the project root. */
  cwd?: string;
  /** Run a harness session in this window instead of the shell (mux only); main builds and validates the command. */
  harness?: HarnessTerminalSpec;
  cols: number;
  rows: number;
  /**
   * Stable per-terminal key: the mux pane's key, so the terminal persists across
   * restarts and multiple terminals can coexist per project. Omitted = provider
   * generates one.
   */
  key?: string;
  /** Session namespace. Defaults to `terminal`. See {@link TerminalKind}. */
  kind?: TerminalKind;
  /**
   * Hydrate daemon-owned history before the active-screen seed. Set only when
   * opening a brand-new renderer for an existing mux pane; transport
   * reconnects retain their renderer state and must not replay history.
   */
  hydrateScrollback?: boolean;
  /**
   * Explicitly allow creating a daemon terminal when this stable key is absent.
   * Reattach and history-replay paths leave this false so a late renderer
   * cannot recreate a pane that was deliberately closed.
   */
  createIfMissing?: boolean;
  /** Renderer capabilities negotiated for this attachment. The mux uses this
   * only to select compatible rehydration data; it never trusts a client to
   * change the raw PTY stream. */
  rendererFeatures?: string[];
  /** Physical cell dimensions from a graphical renderer. They let the daemon
   * resolve Kitty images which specify pixels but omit a grid span. */
  cellWidth?: number;
  cellHeight?: number;
}

export interface TerminalHandle {
  /** The terminal key (the mux pane's key). */
  id: string;
}

export interface TerminalCloseOptions {
  /** End the underlying mux pane (kills what runs in it). Default: detach only. */
  kill?: boolean;
}

export interface TerminalExitInfo {
  code: number | null;
  signal: string | null;
}

/** Origin of bytes written to a terminal. Mux broadcast forwards only input. */
export type TerminalWriteKind = 'input' | 'reply';

/** PTY output: text (a fake or test provider) or raw bytes (cockpit-mux). */
export type TerminalData = string | Uint8Array;
export type TerminalDataHandler = (data: TerminalData) => void;
export type TerminalExitHandler = (info: TerminalExitInfo) => void;

/** One styled renderer-copy row supplied by cockpit-mux history. */
export interface TerminalScrollbackRun {
  text: string;
  sgr: string;
}
export interface TerminalScrollbackLine {
  line: number;
  runs: TerminalScrollbackRun[];
}
export interface MuxSessionInfo {
  sessionId: string;
  paneId: string;
  key: string;
  exited: boolean;
  broadcast: boolean;
  /** Daemon-owned marker for retaining a session in the Sessions manager. */
  pinned: boolean;
  attachedKind: 'cockpit' | 'tty' | null;
  logicalSessionId: string;
  windowId: string;
  broadcastScope: 'window' | 'session';
  /** Recovery import failed; the exited pane remains available for explicit cleanup. */
  recoveryDiagnostic: string | null;
  /** `agent`: an identity placed in the topology, no pty (an older daemon answers `terminal`). */
  kind: MuxPaneKind;
  /** The app's reference to an agent pane's session host; null for a terminal pane. */
  hostRef: string | null;
}

export type MuxPaneKind = 'terminal' | 'agent';

/** Content-free daemon snapshot for Cockpit's native mux window/pane surface. */
export interface MuxTopologyPane {
	  sessionId: string;
	  paneId: string;
	  key: string;
	  exited: boolean;
	  cols: number;
	  rows: number;
	  /** Kernel-reported live PTY size; distinct from the persisted requested geometry. */
	  actualCols: number;
	  actualRows: number;
	  /** `agent`: an identity placed in the topology, no pty; an older daemon answers `terminal`. */
	  kind: MuxPaneKind;
	  /** The app's reference to an agent pane's session host; null for a terminal pane. */
	  hostRef: string | null;
  /** Set for a pane whose stored spec names a grok session: never a typing target for a hand-off. */
  vendor?: 'grok';
}

export interface MuxTopologyLayoutNode {
  paneId: string | null;
  direction: 'horizontal' | 'vertical' | null;
  ratio: number | null;
  first: MuxTopologyLayoutNode | null;
  second: MuxTopologyLayoutNode | null;
}

export interface MuxTopologyWindow {
  windowId: string;
  panes: MuxTopologyPane[];
  activePaneId: string | null;
  zoomedPaneId: string | null;
  layout: MuxTopologyLayoutNode | null;
}

export interface MuxTopologySession {
  sessionId: string;
  /** Session-local window placement; IDs identify windows but never imply order. */
  windowOrder: string[];
  windows: MuxTopologyWindow[];
  activeWindowId: string | null;
}

/**
 * One daemon-authoritative topology read. `epoch` changes on every daemon
 * start; `revision` is allocated while it holds the topology lock. Consumers
 * compare revisions only within one epoch, so recovery cannot freeze a view
 * behind the previous daemon's counter.
 */
export interface MuxTopologySnapshot {
  epoch: string;
  revision: number;
  /** The daemon-selected logical session for this project, if one exists. */
  activeSessionId?: string | null;
  sessions: MuxTopologySession[];
}

/** The outcome of one project's explicit mux shutdown (see `WorkspaceProvider.shutdownMux`). */
export type MuxShutdownOutcome = 'stopped' | 'not-running' | 'not-open';

/** Where `pane.createAgent` placed an agent pane. */
export interface AgentPanePlacement {
  sessionId: string;
  paneId: string;
  logicalSessionId: string;
  windowId: string;
}

/**
 * The slice of a local cockpit-mux project main uses to place agent panes (the daemon owns placement; this is
 * the only way an agent pane is created or destroyed). `createAgentPane` rejects with an
 * `AgentPanesUnsupportedError` (remembered per connection) when the daemon predates the operation.
 */
export interface MuxAgentPaneApi {
  /** False once the daemon is known not to support agent panes on this connection. */
  supported(): boolean;
  /** True once the daemon created an agent pane on this connection (it is known to have the operation). */
  created(): boolean;
  topology(): Promise<MuxTopologySnapshot>;
  createAgentPane(req: {
    key: string;
    hostRef: string;
    /** A new window of this logical session; with `paneId`, ignored. Neither: the project's active session. */
    sessionId?: string;
    /** A split of this pane. */
    paneId?: string;
    direction?: 'horizontal' | 'vertical';
    ratio?: number;
  }): Promise<AgentPanePlacement>;
  /** Destroy one pane (by its own session id); its neighbour takes the space. */
  destroyPane(paneSessionId: string): Promise<void>;
  selectWindow(logicalSessionId: string, windowId: string): Promise<unknown>;
}

// ---- Filesystem (read-only) ------------------------------------------------

export interface FileReadOptions {
  maxBytes?: number;
  /** Read the file content at a git ref instead of the working tree. */
  ref?: string;
  /** Resolve the path against this worktree root instead of the project root;
   *  empty/absent = project root. */
  worktreePath?: string;
}

/** One-round-trip diff bundle (see WorkspaceProvider.getDiffBundle). `newContent`
 *  / `oldContent` are null when that side should not be highlighted (absent,
 *  binary, too large, or unreadable). */
export interface DiffBundle {
  patch: string;
  newContent: string | null;
  oldContent: string | null;
}

export interface FileReadResult {
  content: string | null;
  truncated: boolean;
  isBinary: boolean;
  sizeBytes: number;
  /**
   * The path exists but is not a regular file (after following links): a device, a named pipe, a socket or a
   * directory. Such a path is never opened (a FIFO or `/dev/zero` read never ends). Optional and additive: an
   * older renderer or helper never sets or reads it, and a renderer that ignores it shows "not found".
   */
  notRegular?: boolean;
}

/** Why `readFileBytes` returned no bytes for an existing path (or `missing`
 *  when the path itself does not exist). */
export type FileBytesUnavailableReason = 'missing' | 'too-large' | 'is-dir' | 'not-regular';

/** Options for `readFileBytes`. `ref`, added by local_repo_explorer-bn8a, is
 *  the byte-safe counterpart to `FileReadOptions.ref` — see the method's doc
 *  comment for the full byte-source/routing rationale. */
export interface FileBytesOptions {
  /** Check that the image's canonical path is inside the worktree before reading. */
  confineToWorktree?: boolean;
  /** Resolve the path against this worktree root instead of the project root;
   *  empty/absent = project root. Also selects the git context (cwd) a `ref`
   *  read resolves against, so a linked worktree on another branch reads that
   *  branch's ref — mirrors every other worktree-aware provider read. */
  worktreePath?: string;
  /** Read the file's bytes AT this git ref instead of the working tree —
   *  serves the image-diff baseline preview (ImageCompare's "before" pane).
   *  Local: `simpleGit.binaryCatFile`, the same plumbing `getFile`'s text-
   *  preview ref branch already uses (electron/main/git/files.ts). Remote:
   *  the helper's dedicated `readFileBytes` RPC (`git show ref:path`,
   *  base64-encoded via a Go `[]byte` field — byte-faithful, unlike the
   *  text-only `readFile` RPC's `string` field, which corrupts invalid UTF-8
   *  to U+FFFD at the JSON boundary); NEVER SFTP (SFTP is filesystem-only —
   *  it cannot serve a git-object read). A path absent at `ref` (e.g. an
   *  added file, which has no baseline version) resolves
   *  `{ exists: false, reason: 'missing' }`, exactly like a missing
   *  working-tree path, rather than rejecting. */
  ref?: string;
}

/**
 * Result of `readFileBytes`. `bytesBase64` is the file's WHOLE bytes,
 * base64-encoded; `null` when bytes are refused/absent (see `reason`).
 * NOTE: an existing 0-byte file yields `''` (empty string) — falsy but valid.
 * Consumers MUST branch on `reason === null` to detect "bytes are present",
 * never on the truthiness of `bytesBase64`.
 */
export interface FileBytesResult {
  bytesBase64: string | null;
  sizeBytes: number;
  exists: boolean;
  reason: FileBytesUnavailableReason | null;
}

export interface StatResult {
  exists: boolean;
  size: number;
  isDir: boolean;
  mtime: string | null;
  /** False for an existing path that is not a regular file (device, FIFO, socket, directory). Absent: not reported
   *  (an older source); readers then fall back to `isDir`. */
  isFile?: boolean;
}

export interface DirEntry {
  /** Base name. */
  name: string;
  /** Path relative to the project root (for further listDir / readFile). */
  path: string;
  isDir: boolean;
}

/** Resolution + existence + project-membership of a clicked link target. The
 *  renderer never stats the filesystem itself; the provider resolves on the
 *  correct host (local vs remote). */
export interface ResolvedPath {
  exists: boolean;
  isDir: boolean;
  /** True when the resolved path is inside the project root. */
  insideProject: boolean;
  /** Path relative to the project root (POSIX separators) when inside; else null. */
  relPath: string | null;
  /** Canonical absolute path on the provider host. */
  absPath: string;
}

/** Options for resolvePath. `base` is the directory context a relative link is
 *  resolved against (absolute, or relative to the project root); omitted → root. */
export interface ResolvePathOptions {
  base?: string;
}

// ---- Watch -----------------------------------------------------------------

export interface WatchEvent {
  token: string;
  paths: string[];
  at: string;
}

export type WatchHandler = (event: WatchEvent) => void;

export interface WatchSubscription {
  token: string;
  unsubscribe(): Promise<void>;
}

// ---- The provider ----------------------------------------------------------

export interface WorkspaceProvider {
  readonly kind: ProjectKind;
  readonly projectId: string;

  // Lifecycle
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  status(): ConnectionStatus;
  onStatusChange(handler: (status: ConnectionStatus) => void): () => void;

  // Terminal (the sole write path into the project). Each terminal is a mux
  // pane, so multiple coexist per project and persist across restarts.
  // `listTerminals` returns existing pane keys for tab restore.
  openTerminal(opts: TerminalOpenOptions): Promise<TerminalHandle>;
  splitMuxTerminal(
    sourceId: string,
    id: string,
    direction?: 'horizontal' | 'vertical',
  ): Promise<TerminalHandle>;
  /** `cwd`: the window's directory; absent = the source pane's. */
  newMuxWindow(
    sourceId: string,
    id: string,
    cwd?: string,
    harness?: HarnessTerminalSpec,
  ): Promise<TerminalHandle>;
  /**
   * A new terminal window in `cwd` (an absolute directory on the provider's host), created with no view attached:
   * main makes it for `windows:create` and the view that mounts for `id` attaches it with `openTerminal`.
   * `harness` (guarded by the caller) runs that harness session in it; refused where no harness window can run.
   */
  createMuxWindow(id: string, cwd: string, harness?: HarnessTerminalSpec): Promise<TerminalHandle>;
  /** Whether this project's terminal backend can run a harness in a terminal window, and resume one. */
  harnessTerminalSupport(): Promise<HarnessTerminalSupport>;
  /** The harness session a terminal window was started for; null for a plain terminal or an unknown one. */
  harnessTerminalInfo(id: string): Promise<HarnessTerminalInfo | null>;
  /** Start the recorded harness session again in a recovered terminal window (refused when it is still running). */
  resumeHarnessTerminal(id: string, expected?: ResumeExpectation): Promise<void>;
  writeTerminal(id: string, data: string, kind?: TerminalWriteKind): Promise<void>;
  resizeTerminal(id: string, cols: number, rows: number): Promise<void>;
  setTerminalBroadcast(id: string, enabled: boolean): Promise<void>;
  setTerminalBroadcastScope(id: string, scope: 'window' | 'session'): Promise<void>;
  scrollbackTerminal(id: string, before: number, count: number): Promise<TerminalScrollbackLine[]>;
  onTerminalData(id: string, handler: TerminalDataHandler): () => void;
  onTerminalExit(id: string, handler: TerminalExitHandler): () => void;
  closeTerminal(id: string, opts?: TerminalCloseOptions): Promise<void>;
  listTerminals(): Promise<string[]>;
  listMuxSessions(): Promise<MuxSessionInfo[]>;
  listMuxTopology(): Promise<MuxTopologySnapshot>;
  selectMuxWindow(sessionId: string, windowId: string): Promise<MuxTopologySnapshot>;
  selectMuxPane(sessionId: string, windowId: string, paneId: string): Promise<MuxTopologySnapshot>;
  zoomMuxPane(
    sessionId: string,
    windowId: string,
    paneId: string | null,
  ): Promise<MuxTopologySnapshot>;
  resizeMuxSplit(
    sessionId: string,
    windowId: string,
    paneId: string,
    ratio: number,
  ): Promise<MuxTopologySnapshot>;
  destroyMuxWindow(sessionId: string, windowId: string): Promise<MuxTopologySnapshot>;
  destroyMuxSession(sessionId: string): Promise<void>;
  pinMuxSession(sessionId: string, pinned: boolean): Promise<void>;
  /**
   * The explicit mux shutdown (Settings). `stopped`: this project's channel (or, locally, a probe of a daemon that was
   * already running) stopped the daemon; `not-running`: a local probe found no daemon; `not-open`: no channel, nothing
   * reached. Rejects when the daemon refused. Leaves the project latched (no on-demand daemon start) until
   * {@link releaseMuxShutdown} or the next connect.
   */
  shutdownMux(): Promise<MuxShutdownOutcome>;
  /** Lift the shutdown latch: the daemon this project shares was not stopped. */
  releaseMuxShutdown(): void;
  /** Set the shutdown latch: another project stopped the daemon this one shares. */
  latchMuxShutdown(): void;
  /** Names the daemon this project's mux channel reaches; projects with the same key share one daemon. */
  muxDaemonKey(): string;

  // Git (read-only)
  listWorktrees(): Promise<WorktreeRecord[]>;
  getChangeset(worktreePath: string, baseline?: string): Promise<Changeset>;
  getFileDiff(worktreePath: string, filePath: string, baseline?: string): Promise<string>;
  /**
   * One-round-trip diff bundle for the Content view: the unified patch plus the
   * file content needed to syntax-highlight both sides (working tree = new,
   * `baseline` ref = old). Collapses what was getFileDiff + 2× readFile into a
   * single provider call (one RPC on remote). `newContent`/`oldContent` are null
   * when that side is absent (added/deleted file), binary, too large, or
   * unreadable — the caller then renders that side as plain text.
   */
  getDiffBundle(worktreePath: string, filePath: string, baseline?: string): Promise<DiffBundle>;
  /**
   * Resolve the branch-point baseline for a worktree. The parent is the
   * configured upstream (@{upstream}) if set, otherwise the repo default branch
   * (origin/HEAD → main → master). Returns null when no parent can be resolved
   * (orphan branch, unrelated histories, or no upstream and no default branch).
   */
  resolveBranchPoint(worktreePath: string): Promise<BranchPoint | null>;

  // Filesystem (read-only)
  readFile(path: string, opts?: FileReadOptions): Promise<FileReadResult>;
  stat(path: string): Promise<StatResult>;
  /** List a directory (path relative to the base root; '' = root). `worktreePath`
   *  resolves the base against that worktree instead of the project root;
   *  empty/absent = project root. */
  listDir(dirPath: string, worktreePath?: string): Promise<DirEntry[]>;
  /** Resolve a link target (absolute, `file://`, or relative) to its canonical
   *  path, existence, and project membership. */
  resolvePath(input: string, opts?: ResolvePathOptions): Promise<ResolvedPath>;

  /**
   * Bounded, general-purpose binary-preview read: returns `path`'s bytes
   * (base64-encoded) to the renderer over IPC, gated by a prior size check.
   * This is the byte source every content-type preview needs (images now,
   * other binary types later) — `readFile` is text-only (assumes UTF-8 and
   * flags/truncates binary) and `exportFile` writes to the app HOST, not the
   * renderer, so neither can serve a renderer-side binary preview.
   *
   * Name/shape: `readFileBytes` parallels `readFile`/`stat`/`exportFile` —
   * "file bytes" describes the READ, not a content class, so a second
   * content type (audio, PDF, ...) can adopt this with no signature change.
   * `FileBytesResult.reason` is a closed, machine-readable enum rather than a
   * message string, so callers branch without parsing text.
   *
   * Size gate (refuse, never truncate): the resolved path is STATTED FIRST
   * (local `fs.stat`, remote `RemoteTransport.stat`); `size > FILE_BYTES_CAP`
   * (10 MiB — see `src/shared/providers/fileBytesCap.ts`, the one authoring
   * site, for the full justification and contrast with the smaller local
   * 256 KiB / remote-helper 2 MiB text-read caps) resolves METADATA ONLY
   * (`sizeBytes` + `reason: 'too-large'`, no bytes) — never a truncated
   * prefix. A prefix is useless to every decode-dependent consumer anyway (a
   * half-read PNG does not render), so "refuse with size" is both the
   * correct product behavior and the boundary-preserving one. A missing path
   * resolves `{ exists: false, reason: 'missing' }` rather than rejecting.
   *
   * No range, ever: this is a WHOLE-FILE read. `RemoteTransport.createReadStream`
   * accepts an optional `{start,end}` reserved for a distinct, not-yet-built
   * future streaming/seek capability (see that method's doc comment and
   * docs/ARCHITECTURE.md "Future streaming (deferred; the range capability)");
   * this primitive never passes one and no caller may add one — that would
   * silently widen a documented repo-wide non-goal.
   *
   * `ref` (reading content at a git ref instead of the working tree) IS
   * supported (added by local_repo_explorer-bn8a) — see
   * `FileBytesOptions.ref`'s doc comment for the byte-source/routing detail
   * (local: git plumbing via simpleGit; remote: a dedicated helper RPC,
   * NEVER SFTP — SFTP is filesystem-only and cannot serve a git-object read;
   * and never the text-only `readFile` RPC either, whose `string` field
   * corrupts invalid UTF-8 at the JSON boundary). A `ref` read applies the
   * SAME size gate and refuse-never-truncate contract as the working-tree
   * path above (still `FILE_BYTES_CAP`, still no partial bytes) — this is an
   * ADDITION to the v1 contract, not a rework of it. Consequence for
   * consumers: the image-diff "before (baseline)" pane (ImageCompare) now has
   * a real byte source for every add/modify/delete/rename status — a path
   * absent at `ref` (an added file, which has no baseline version) resolves
   * `{ exists: false, reason: 'missing' }` exactly like a missing
   * working-tree path, which callers fold into the same "absent" rendering
   * rather than a separate case.
   *
   * `opts.worktreePath` behaves exactly like every other provider read: base
   * = `worktreePath || project root`; an already-absolute `path` passes
   * through unchanged.
   */
  readFileBytes(path: string, opts?: FileBytesOptions): Promise<FileBytesResult>;

  // Filesystem (bounded export — the one write, OUT of the repo only)
  /**
   * Copy `path`'s bytes (resolved against `opts.worktreePath || project root`,
   * exactly like `readFile`/`stat`) to `destAbsPath` on the app host — the
   * Download capability. Always the whole file; never binary-sniffed or
   * size-capped (that is `readFile`'s preview concern, not this one). Rejects
   * on a missing/unreadable source, a disconnected transport, an unwritable
   * destination, or a mid-transfer failure; on any failure `destAbsPath` is
   * left with no partial/truncated content.
   */
  exportFile(path: string, destAbsPath: string, opts?: { worktreePath?: string }): Promise<void>;

  // Beads (read-only). Every beads call takes an optional `base`: an absolute directory (the active
  // worktree or an agent tab's directory) whose `.beads` is read / whose `br` is run. Absent = the project root.
  detectBeads(base?: string): Promise<boolean>;
  getTaskGraph(base?: string): Promise<BeadsTaskGraph>;
  getTask(issueId: string, base?: string): Promise<BeadsIssue | null>;

  // Beads (write — through the `br` CLI: audit trail, policy gates, WAL, JSONL
  // sync). Supported on local AND remote (remote runs `br` over the helper exec
  // RPC). `br` is always invoked with argv (no shell). Reads stay on SQLite/jsonl.
  beadsClose(issueId: string, reason?: string, base?: string): Promise<void>;
  beadsReopen(issueId: string, base?: string): Promise<void>;
  beadsComment(issueId: string, message: string, base?: string): Promise<void>;
  /** Create a child issue; resolves to the new issue id when `br` reports it. */
  beadsCreate(input: BeadsCreateInput, base?: string): Promise<string | null>;
  beadsListComments(issueId: string, base?: string): Promise<BeadsComment[]>;

  // Watch
  subscribeWatch(globs: string[], handler: WatchHandler): Promise<WatchSubscription>;
  /**
   * Subscribe to filesystem changes rooted at a SPECIFIC worktree path,
   * independent of the project's primary `subscribeWatch` subscription
   * (which stays rootPath/remotePath-scoped and structurally cannot observe
   * a worktree outside its own subtree). Establishes a lazy, per-project,
   * at-most-one extra watch for the ACTIVE external worktree
   * (`SessionManager.setActiveWorktree`, local_repo_explorer-g1je) — never
   * an eager fanout across every known worktree.
   *
   * Working-tree-only semantics: unlike `subscribeWatch`, this does NOT emit
   * `.git`/`.beads` git-state/beads signal events for the worktree checkout.
   * A linked worktree's own `.git` is a plain FILE (a `gitdir:` pointer into
   * the primary worktree's `.git/worktrees/<name>`, not a real `.git`
   * directory), so those signals are meaningless there — the project's
   * PRIMARY `subscribeWatch` subscription already covers git/beads state,
   * which is shared repo-wide across every worktree.
   *
   * Paths delivered by the returned subscription's `WatchEvent.paths` are
   * relative to `worktreePath`, NOT the project root — callers must not
   * conflate them with `subscribeWatch`'s root-relative paths. Consumers
   * that fan these events out further (e.g. the `evt:watch` IPC payload) are
   * expected to tag them with `worktreePath` so downstream matching (diff
   * cache, FoldingView's read cache) can tell a worktree-relative batch
   * apart from a root-relative one.
   */
  subscribeWorktreeWatch(worktreePath: string, handler: WatchHandler): Promise<WatchSubscription>;
}
