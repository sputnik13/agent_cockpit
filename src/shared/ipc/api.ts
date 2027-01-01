import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import type { AgentStatusEntry, AgentStatusPush } from '@shared/agent/attention';
import type { InboxSnapshot } from '@shared/agent/inbox';
import type { HostActionResult, HostAddress, HostEditPreview, HostEditResult, HostInfo } from '@shared/hosts';
import type {
  AgentWindowInfo,
  NavSetRequest,
  ScopeStatusEvent,
  TerminalWindowInfo,
  WindowForgetResult,
  WindowCreateRequest,
  WindowCreateResult,
  WindowsChangedEvent,
  WindowMoveRequest,
  WindowMoveResult,
  OrphanWindowsList,
  OrphanAcknowledgeResult,
  OrphanForgetResult,
  ProjectCreateResult,
  ProjectRenameResult,
  NameOnlyProjectInfo,
  ProjectDeleteDisposition,
  ProjectDeleteResult,
} from '@shared/windows';
import type { SetupCheckResult } from '@shared/setupCheck';
import type { AgentPanesReport } from '@shared/agent/panes';
import type { AgentSessionAction } from '@shared/agent/sessionActions';
import type { ClaudeSdkState } from '@shared/agent/claudeSdk';
import type { AgentSnapshot } from '@shared/agent/fold';
import type { AgentImage } from '@shared/agent/images';
import type { ParsedHarnessStatus } from '@shared/agent/harnessStatus';
import type {
  AgentAvailability,
  AgentGoalAction,
  AgentHostInfo,
  AgentPushEvent,
  AgentRewindResult,
  AgentChangeDirectoryResult,
  AgentSessionInfo,
  HarnessId,
  McpAction,
  MentionSearch,
} from '@shared/agent/types';
import type { AgentConsentEntry, AgentPaneRef, LocationAddress } from './channels';
import type { PanelLocation } from '@shared/hostProject/panelLocation';
import type {
  BeadsComment,
  BeadsCreateInput,
  BeadsIssue,
  BeadsTaskGraph,
  BranchPoint,
  CallbackOpenPushEvent,
  Changeset,
  LogEntry,
  LogsFilter,
  LogsGoTo,
  LogsReadEarlierRequest,
  LogsReadEarlierResult,
  RendererLogInput,
  NoteRecord,
  ProjectInfo,
  ReviewTargetKind,
  StatusEvent,
  TerminalDataEvent,
  TerminalExitEvent,
  WatchPushEvent,
  WorktreeRecord,
} from './channels';
import type {
  ConnectionSpec,
  ConnectionStatus,
  DiffBundle,
  DirEntry,
  FileBytesOptions,
  FileBytesResult,
  FileReadOptions,
  FileReadResult,
  ResolvedPath,
  ResolvePathOptions,
  StatResult,
  HarnessTerminalInfo,
  HarnessTerminalSupport,
  TerminalOpenOptions,
  TerminalScrollbackLine,
  TerminalWriteKind,
  MuxSessionInfo,
  MuxTopologySnapshot,
} from '@shared/providers/types';
import type { AppSettings } from '@shared/settings';
import type { SchemeId } from '@shared/schemes';
import type { UserSchemesState } from '@shared/userSchemes';
import type { AgentPermissions, PermissionDefaultsNotice } from '@shared/agent/permissions';
import type { AgentStartChoices, AgentStartRequest, AgentStartResult } from '@shared/agent/startOptions';
import type { LaunchProfileConfiguration, LaunchProfilePreview, LaunchProfileRegistry, LaunchProfileSelection, NamedProfileHarness, ProfileSignInStatus, ProfileTerminalInput } from '@shared/agent/launchProfiles';
import type { FolderCheckRequest, FolderCheckResult, FolderListRequest, FolderListResult, TerminalFolders } from '@shared/folders';

/**
 * `window.api` — the narrow preload bridge. Provider/terminal/watch calls
 * target the active project (SessionManager); switching is `projects.activate`.
 * Event subscriptions return an unsubscribe function.
 */
export interface RendererApi {
  ping(): Promise<{ ok: true; at: string }>;
  /**
   * The home directory of the user on THIS machine (the app's host), for display (Maintenance, the log viewer).
   * Says nothing about a remote host.
   */
  homeDir(): Promise<string>;

  projects: {
    list(): Promise<ProjectInfo[]>;
    add(input: { label: string; connection: ConnectionSpec }): Promise<ProjectInfo>;
    remove(id: string): Promise<void>;
    /** Update a project's label and/or connection spec (kind immutable). */
    update(
      id: string,
      patch: { label?: string; connection?: ConnectionSpec },
    ): Promise<ProjectInfo>;
    openDialog(): Promise<string | null>;
    activate(id: string): Promise<void>;
    getActive(): Promise<string | null>;
    /** Persist a new left-to-right project order (full ordered id list). */
    reorder(ids: string[]): Promise<void>;
    /** Set (or clear, with null) the project's Run-panel command. */
    setRunCommand(id: string, command: string | null): Promise<void>;
    /** Disconnect a remote project's provider, keeping it selected (state=disconnected). */
    disconnect(id: string): Promise<void>;
    /** Evict cached provider and reconnect from scratch (re-provisions helper). */
    reconnect(id: string): Promise<void>;
    /** Connect the project's session without making it the active project (a no-op when it is connected). */
    connect(id: string): Promise<void>;
    /**
     * Set where the project's panels show. A pin to a location must name one of the project's own
     * (its home, one of its windows' locations, or its current pin); a pin to the home is stored as `pinned-home`.
     * Resolves to the setting now stored.
     */
    setPanelLocation(id: string, panel: PanelLocation): Promise<PanelLocation>;
  };

  /** First-class hosts, derived from the projects (docs/design/ui-host-project-model.md "Hosts dialog"). */
  hosts: {
    list(): Promise<HostInfo[]>;
    /** Connect every project of a remote host without switching to any; failures are per project. */
    connect(hostId: string): Promise<HostActionResult>;
    /** Disconnect every open project of a remote host; sessions keep running on the host. */
    disconnect(hostId: string): Promise<HostActionResult>;
    /** Name a remote host; an empty name restores the default (the alias or host name as typed). */
    rename(hostId: string, name: string): Promise<HostInfo>;
    /** Add a remote host without a project; nothing connects. An address that is already a host is refused. */
    add(name: string | null, address: HostAddress): Promise<HostInfo>;
    /** What editing a host's address would do, with the token `edit` needs. */
    previewEdit(hostId: string, address: Pick<HostAddress, 'user' | 'host' | 'port'>): Promise<HostEditPreview>;
    /** Apply a previewed address edit: the host's open projects disconnect first; nothing reconnects. */
    edit(hostId: string, address: Pick<HostAddress, 'user' | 'host' | 'port'>, confirm: string): Promise<HostEditResult>;
    /**
     * Remove a host added by mistake: `address` is the one the user confirmed (`HostInfo.address`). Refused when a
     * project, window, pin or note uses it, when it is connected, or when it changed since.
     */
    remove(hostId: string, address: string): Promise<void>;
  };

  /**
   * Provider reads, addressed by project: `projectId` is REQUIRED and names the
   * project whose HOME is read (main refuses a project with no live session with
   * `SessionGoneError`, and a terminal scope id with `ScopeNotAProjectError`).
   * There is no ambient form: no read resolves through the active project. A
   * location other than a project's home is read through `location` below.
   */
  provider: {
    listWorktrees(projectId: string): Promise<WorktreeRecord[]>;
    getChangeset(worktreePath: string, baseline: string | undefined, projectId: string): Promise<Changeset>;
    getFileDiff(
      worktreePath: string,
      filePath: string,
      baseline: string | undefined,
      projectId: string,
    ): Promise<string>;
    getDiffBundle(
      worktreePath: string,
      filePath: string,
      baseline: string | undefined,
      projectId: string,
    ): Promise<DiffBundle>;
    readFile(path: string, opts: FileReadOptions | undefined, projectId: string): Promise<FileReadResult>;
    /** Bounded binary-preview read (base64 bytes, size-capped, no range, no
     *  `ref`) — see WorkspaceProvider.readFileBytes for the full contract. */
    readFileBytes(
      path: string,
      opts: FileBytesOptions | undefined,
      projectId: string,
    ): Promise<FileBytesResult>;
    stat(path: string, projectId: string): Promise<StatResult>;
    listDir(dirPath: string, worktreePath: string | undefined, projectId: string): Promise<DirEntry[]>;
    /** Resolve + validate + classify a link target (inside/outside project). */
    resolvePath(
      input: string,
      opts: ResolvePathOptions | undefined,
      projectId: string,
    ): Promise<ResolvedPath>;
    // `base`: an absolute directory (the active worktree / an agent tab's directory) to read or run `br`
    // in instead of the project root. Absent = the project root.
    detectBeads(projectId: string, base?: string): Promise<boolean>;
    getTaskGraph(projectId: string, base?: string): Promise<BeadsTaskGraph>;
    getTask(issueId: string, projectId: string, base?: string): Promise<BeadsIssue | null>;
    // Beads writes (via the provider's `br` CLI seam). Reject (with br's message)
    // on failure; the store surfaces it inline.
    beadsClose(issueId: string, reason: string | undefined, projectId: string, base?: string): Promise<void>;
    beadsReopen(issueId: string, projectId: string, base?: string): Promise<void>;
    beadsComment(issueId: string, message: string, projectId: string, base?: string): Promise<void>;
    beadsCreate(input: BeadsCreateInput, projectId: string, base?: string): Promise<string | null>;
    beadsListComments(issueId: string, projectId: string, base?: string): Promise<BeadsComment[]>;
    /** Snapshot of every live session's current connection status, keyed by
     *  projectId. Used to hydrate the session store on renderer (re)load. */
    getStatuses(): Promise<Record<string, ConnectionStatus>>;
    /**
     * Resolve the branch-point baseline for a worktree. Returns the parent
     * branch reference and merge-base SHA, or null when no parent can be
     * resolved (orphan branch, unrelated histories, no upstream + no default).
     */
    resolveBranchPoint(worktreePath: string, projectId: string): Promise<BranchPoint | null>;
  };

  /**
   * Bounded export (Download capability): opens a native Save-as dialog in
   * main and streams `path`'s bytes to the chosen destination — no file bytes
   * cross IPC. Resolves the saved absolute path, or `null` if the user
   * canceled (nothing is written in that case). `path` resolves against
   * `opts.worktreePath || project root`, matching every other provider read.
   */
  files: {
    saveAs(
      path: string,
      opts: { worktreePath?: string; projectId: string; suggestedName?: string },
    ): Promise<string | null>;
  };

  /**
   * The one renderer -> main watch channel (watch is otherwise not
   * renderer-driven — see channels.ts's module doc comment). `worktreeStore`
   * is the sole owner of the active-worktree selection; this projects that
   * selection to main so it can (de)establish the lazy, at-most-one-per-
   * project active-external-worktree watch (`SessionManager.setActiveWorktree`,
   * local_repo_explorer-g1je). The renderer owns no watch-subscription state
   * of its own — it only forwards the selection on every transition,
   * including to `null` (no worktree selected / project switch).
   */
  watch: {
    setActiveWorktree(projectId: string, worktreePath: string | null): Promise<void>;
    /**
     * The selection of a LOCATION: at most one extra watch per
     * location, shared by every project showing it. Refused unless a record main
     * owns names the location on that host.
     */
    setActiveWorktreeAt(location: LocationAddress, worktreePath: string | null): Promise<void>;
    /**
     * The location the project's panels show: main keeps one that is not the project's home watched
     * for the project while it is connected (null, or the home, releases it). Refused unless it is the project's.
     * `unwatched`: main holds it read-only, with no watch (too broad a directory: `/`, a home directory, one that
     * contains a project folder), so its panels are read when shown and do not update by themselves.
     */
    holdPanelLocation(projectId: string, location: LocationAddress | null): Promise<{ unwatched: boolean }>;
  };

  /**
   * Location-addressed reads: the same reads as `provider`, naming
   * a directory root on a host (`{hostId, root}`) instead of a project. Main serves
   * a location only when a record it owns (a project's home, a window record) names
   * it on that host, and never connects a host for it: a refusal rejects with a
   * `kind` of `location-refused` (with a `reason`), `host-not-connected`, or
   * `location-read-unsupported` (a byte-exact read of a remote location).
   */
  location: {
    listWorktrees(location: LocationAddress): Promise<WorktreeRecord[]>;
    getChangeset(location: LocationAddress, worktreePath: string, baseline?: string): Promise<Changeset>;
    getFileDiff(location: LocationAddress, worktreePath: string, filePath: string, baseline?: string): Promise<string>;
    getDiffBundle(
      location: LocationAddress,
      worktreePath: string,
      filePath: string,
      baseline?: string,
    ): Promise<DiffBundle>;
    readFile(location: LocationAddress, path: string, opts?: FileReadOptions): Promise<FileReadResult>;
    readFileBytes(location: LocationAddress, path: string, opts?: FileBytesOptions): Promise<FileBytesResult>;
    stat(location: LocationAddress, path: string): Promise<StatResult>;
    listDir(location: LocationAddress, dirPath: string, worktreePath?: string): Promise<DirEntry[]>;
    resolvePath(location: LocationAddress, input: string, opts?: ResolvePathOptions): Promise<ResolvedPath>;
    detectBeads(location: LocationAddress, base?: string): Promise<boolean>;
    getTaskGraph(location: LocationAddress, base?: string): Promise<BeadsTaskGraph>;
    getTask(location: LocationAddress, issueId: string, base?: string): Promise<BeadsIssue | null>;
    beadsClose(location: LocationAddress, issueId: string, reason?: string, base?: string): Promise<void>;
    beadsReopen(location: LocationAddress, issueId: string, base?: string): Promise<void>;
    beadsComment(location: LocationAddress, issueId: string, message: string, base?: string): Promise<void>;
    beadsCreate(location: LocationAddress, input: BeadsCreateInput, base?: string): Promise<string | null>;
    beadsListComments(location: LocationAddress, issueId: string, base?: string): Promise<BeadsComment[]>;
    resolveBranchPoint(location: LocationAddress, worktreePath: string): Promise<BranchPoint | null>;
    /**
     * As `files.saveAs`. A remote location's bytes go over the SFTP of a connected project on that
     * host; with none connected it is refused (`location-read-unsupported`).
     */
    saveAs(
      location: LocationAddress,
      path: string,
      opts?: { worktreePath?: string; suggestedName?: string },
    ): Promise<string | null>;
  };

  /**
   * Cockpit mux terminals. `projectId` is REQUIRED: a terminal
   * scope id (a project id for its home, `projectId NUL hostId` for its attachment
   * to another host). No terminal call resolves through the active project.
   */
  terminal: {
    open(opts: TerminalOpenOptions, projectId: string): Promise<string>;
    split(
      sourceId: string,
      terminalId: string,
      direction: 'horizontal' | 'vertical' | undefined,
      projectId: string,
    ): Promise<string>;
    /** `cwd`: the new window's directory (default: the source pane's). */
    newWindow(
      sourceId: string,
      terminalId: string,
      projectId: string,
      cwd?: string,
      harness?: HarnessTerminalSpec,
    ): Promise<string>;
    /** Whether this project's terminal backend can run a harness in a window, and resume one. */
    harnessSupport(projectId: string): Promise<HarnessTerminalSupport>;
    /** The harness session a terminal window was started for (re-validated by main); null for any other. */
    harnessInfo(terminalId: string, projectId: string): Promise<HarnessTerminalInfo | null>;
    /** Start the recorded session again in a recovered window; rejects with why it refused. */
    harnessResume(terminalId: string, projectId: string): Promise<void>;
    write(
      terminalId: string,
      data: string,
      kind: TerminalWriteKind | undefined,
      projectId: string,
    ): Promise<void>;
    resize(terminalId: string, cols: number, rows: number, projectId: string): Promise<void>;
    setBroadcast(terminalId: string, enabled: boolean, projectId: string): Promise<void>;
    setBroadcastScope(
      terminalId: string,
      scope: 'window' | 'session',
      projectId: string,
    ): Promise<void>;
    scrollback(
      terminalId: string,
      before: number,
      count: number,
      projectId: string,
    ): Promise<TerminalScrollbackLine[]>;
    close(terminalId: string, kill: boolean | undefined, projectId: string): Promise<void>;
    list(projectId: string): Promise<string[]>;
  };

  notes: {
    create(input: {
      projectId: string;
      targetKind: ReviewTargetKind;
      targetId: string;
      body: string;
      line?: number | null;
      anchorText?: string | null;
      /** The location the note is about; omitted or the home records none. */
      location?: LocationAddress;
    }): Promise<NoteRecord>;
    update(id: number, body: string): Promise<NoteRecord | null>;
    /** Mark a note resolved (true) or open again (false). */
    setResolved(id: number, resolved: boolean): Promise<NoteRecord | null>;
    remove(id: number): Promise<void>;
    list(
      projectId: string,
      /** `location`: only the project's notes about that location. */
      filter?: { targetKind?: ReviewTargetKind; targetId?: string; location?: LocationAddress },
    ): Promise<NoteRecord[]>;
    exportMarkdown(projectId: string): Promise<string>;
  };

  /**
   * Sent-message history of the agent message box (docs/design/ui-pane-keybindings.md "History"), kept by main per
   * project. Every call names its project; `clear` names one project or all of them.
   */
  promptHistory: {
    /** The project's sent messages, newest first. */
    list(projectId: string): Promise<string[]>;
    /** Record a message just sent (main ignores one that is not recordable). */
    add(projectId: string, text: string): Promise<void>;
    clear(target: { projectId: string } | { all: true }): Promise<void>;
    /** "Remember sent messages" (kept in the profile's database, not in the settings file). */
    remember(): Promise<boolean>;
    setRemember(remember: boolean): Promise<boolean>;
  };

  /** The agent message box's key set (kept in the profile's database, not in the settings file). */
  composer: {
    keySet(): Promise<'readline' | 'system'>;
    setKeySet(keySet: 'readline' | 'system'): Promise<'readline' | 'system'>;
  };

  settings: {
    get(): Promise<AppSettings>;
    set(patch: Partial<AppSettings>): Promise<AppSettings>;
    listFonts(): Promise<string[]>;
    /** The settings file's path. */
    filePath(): Promise<string>;
    /** Show the settings file in the system file manager. Main resolves the path; nothing reaches the renderer's fs. */
    reveal(): Promise<void>;
    /**
     * The colour scheme in force when this window was created, so the page paints in it before {@link get}
     * answers. Absent when main did not name one.
     */
    initialScheme?: SchemeId;
  };

  muxSessions: {
    /**
     * The mux sessions of EVERY presence, for display (the Sessions dialog): each open project's sessions on its own
     * folder's host and on every other host it is attached to. A row on another host carries `hostId` and the
     * `scopeId` that `destroy` and `pin` take in place of the project id. A presence whose inventory could not be
     * read lists none.
     */
    list(): Promise<Array<MuxSessionInfo & { projectId: string; hostId?: string; scopeId?: string }>>;
    /**
     * The same inventory for a decision: `unreadProjectIds` names the open projects whose inventory could not be
     * read, so a caller can tell "not listed" from "could not be read" and fail closed.
     */
    inventory(): Promise<{ sessions: Array<MuxSessionInfo & { projectId: string }>; unreadProjectIds: string[] }>;
    destroy(projectId: string, sessionId: string): Promise<void>;
    pin(projectId: string, sessionId: string, pinned: boolean): Promise<void>;
    /**
     * `refusedProjectIds`: projects whose daemon answered and kept running because it still holds live terminals
     * (not a failure). `stopped`: some daemon was stopped. With nothing stopped and no failure, `unreached` means a remote project
     * could not reach its daemon (it may still run); otherwise none was running.
     */
    shutdown(): Promise<{ failedProjectIds: string[]; refusedProjectIds: string[]; stopped: boolean; unreached: boolean }>;
    topology(projectId: string): Promise<MuxTopologySnapshot>;
    selectWindow(
      projectId: string,
      sessionId: string,
      windowId: string,
    ): Promise<MuxTopologySnapshot>;
    selectPane(
      projectId: string,
      sessionId: string,
      windowId: string,
      paneId: string,
    ): Promise<MuxTopologySnapshot>;
    zoomPane(
      projectId: string,
      sessionId: string,
      windowId: string,
      paneId: string | null,
    ): Promise<MuxTopologySnapshot>;
    resizeSplit(
      projectId: string,
      sessionId: string,
      windowId: string,
      paneId: string,
      ratio: number,
    ): Promise<MuxTopologySnapshot>;
    destroyWindow(
      projectId: string,
      sessionId: string,
      windowId: string,
    ): Promise<MuxTopologySnapshot>;
  };

  /**
   * Harness panels (experimental). Every call names its project and agent id explicitly; none targets "the active
   * project". A call on an existing agent names no host: main reads it from its own record of that agent. A call
   * that names no agent takes an optional `hostId` (`local`, or a host id): the project folder's host when absent,
   * else another host the project is connected to now (main refuses any other).
   */
  agent: {
    launchProfiles(): Promise<LaunchProfileRegistry>;
    previewLaunchProfile(projectId: string, hostId?: string, override?: string): Promise<LaunchProfilePreview | null>;
    startProfileSignIn(projectId: string, hostId: string | undefined, selection: LaunchProfileSelection, harness?: NamedProfileHarness, mode?: 'terminal'): Promise<string>;
    sendProfileTerminalInput(id: string, input: ProfileTerminalInput): Promise<void>;
    profileSignInStatus(id: string): Promise<ProfileSignInStatus>;
    openProfileSignInPage(id: string): Promise<void>;
    cancelProfileSignIn(id: string): Promise<void>;
    submitProfileSignInCode(id: string, code: string): Promise<void>;
    setLaunchProfiles(config: LaunchProfileConfiguration, expected: LaunchProfileRegistry): Promise<LaunchProfileRegistry>;
    projectLaunchProfile(projectId: string): Promise<string | null>;
    setProjectLaunchProfile(projectId: string, key: string | null, expected: string | null, generation?: string): Promise<string | null>;
    /** Native directory chooser; null when cancelled. */
    chooseDir(defaultPath?: string): Promise<string | null>;
    /** Which harnesses can be offered for a local project, with why not. */
    /** On a remote host grok answers `pending` unless `grok` asks to wait for that host's answer. */
    availability(projectId: string, hostId?: string, grok?: boolean): Promise<AgentAvailability>;
    /**
     * Install Anthropic's Claude Agent SDK into the app's profile (Install / Retry). Main asks in its own dialog unless
     * the user already agreed for this version; answers the state afterwards (never throws for a decline or a failed
     * download: the state says it).
     */
    installClaudeSdk(): Promise<ClaudeSdkState>;
    /**
     * Prior sessions of `harness` for `cwd` (any origin), newest first, each with the actions main allows on it.
     * `archived`: only the archived ones. Starts nothing.
     */
    listSessions(
      projectId: string,
      harness: HarnessId,
      cwd: string,
      opts?: { archived?: boolean; hostId?: string; launchProfile?: LaunchProfileSelection },
    ): Promise<AgentSessionInfo[]>;
    /**
     * Archive, unarchive or delete a prior session the list offered the action for. A delete is irreversible: main
     * asks for it itself in a dialog that names the session (`cancelled`: the user declined). Main refuses any action
     * on a session held anywhere in the profile.
     */
    sessionAction(req: {
      projectId: string;
      /** The host the session is on, when it is not the project folder's. */
      hostId?: string;
      harness: HarnessId;
      cwd: string;
      sessionId: string;
      action: AgentSessionAction;
      archived: boolean;
      launchProfile?: LaunchProfileSelection;
    }): Promise<{ cancelled: boolean }>;
    /** The harness status config on the host (`config: null` when it has none or it is unusable). */
    harnessStatus(projectId: string, hostId?: string): Promise<ParsedHarnessStatus>;
    /**
     * Start a detached session host in `cwd` for the project; `resume` continues a
     * prior session. Resolves with the new session's agent id (main attaches).
     */
    start(req: AgentStartRequest): Promise<string>;
    /**
     * The same start, answering with what main could not apply: a model or effort the session did not take in time
     * (`unapplied`; it runs with the harness's own), or every named option when the resume only joined the session
     * already running (`attached`). Main refuses an approval the harness does not offer, a dangerous
     * one that was not confirmed, and a model or effort the harness has not reported on the project's host.
     */
    startSession(req: AgentStartRequest): Promise<AgentStartResult>;
    /** The models and efforts `harness` reported on the host in this run: what a start there may name. */
    startChoices(projectId: string, harness: HarnessId, hostId?: string, launchProfile?: LaunchProfileSelection): Promise<AgentStartChoices>;
    /**
     * Whether the user approved `dir` (resolved by main to its real path) for `harness`.
     * `path` is the resolved path, null when `dir` does not exist (never consented). With a
     * `projectId`, `dir` is a directory on that project's host (`hostId`: another host the project is connected to)
     * and is resolved there; the approval is that host's only.
     */
    consentCheck(harness: HarnessId, dir: string, projectId?: string, hostId?: string): Promise<{ consented: boolean; path: string | null }>;
    /** Record the approval of `dir` for `harness` in the app's own settings, for that host. Resolves the real path. */
    consentRecord(harness: HarnessId, dir: string, projectId?: string, hostId?: string): Promise<string>;
    /** Every remembered approval, with whether its directory still exists. */
    consentList(): Promise<AgentConsentEntry[]>;
    /** Forget one approval; resolves with the remaining list. */
    consentRemove(harness: HarnessId, path: string): Promise<AgentConsentEntry[]>;
    /**
     * The project's agent tabs: the sessions its helper holds (live or ended, oldest first), then the sessions the
     * app remembers for the project that are not running. Main first starts again the remembered sessions whose
     * host is gone (once per connection of the project), so this resolves after that. `hostId`: the project's agent
     * tabs on that host instead (its own helper's sessions and the tabs remembered there).
     */
    list(projectId: string, hostId?: string): Promise<AgentHostInfo[]>;
    /** Attach to the session's host. Idempotent; progress arrives as pushes. */
    attach(ref: AgentPaneRef): Promise<void>;
    /** Restart the session, resuming it; main stops a host still listening and starts the new one. */
    restart(ref: AgentPaneRef): Promise<void>;
    /**
     * A typed `/restart` of a running session: main stops the harness and starts it again in the same tab, resuming
     * the same conversation (a new session when it had none). Rejects with why when anything would be cut (a turn, a
     * request, background work, a queue) or the directory is no longer approved; nothing changes then.
     */
    reload(ref: AgentPaneRef): Promise<{ resumed: boolean }>;
    /** The tab was closed: end the session for good (the only call that does), then detach. */
    close(ref: AgentPaneRef & { switchToTerminal?: true }): Promise<void>;
    /**
     * Resolves with the host's note, if any; rejects with why it refused. `images` only where the session reports
     * `capabilities.images`; main checks them again and the bytes go to the session only.
     */
    send(ref: AgentPaneRef, text: string, images?: AgentImage[]): Promise<string | undefined>;
    /**
     * Take back a queued message that has not been sent. Resolves with its full text ('' from a
     * session that does not return it); rejects with why it was refused (already sent, unknown op).
     */
    cancelQueued(ref: AgentPaneRef, queueId: string): Promise<string>;
    /** Add one queued message to the running turn (never interrupting it); the others stay queued. */
    sendQueuedNow(ref: AgentPaneRef, queueId: string): Promise<void>;
    /**
     * Add the queued messages to the running turn as ONE message, their texts joined with a line break in queue order
     * (never interrupting it): every plain message before the first command (a command is sent as its own turn when
     * the turn ends), within one message's image limits. Resolves with how many were sent; the rest stay queued. Rejects
     * with why it was refused, the queue unchanged (nothing queued, the harness cannot steer, the next message is a
     * command, a rewind, compaction or goal change running, another message on its way into the turn, or
     * `invalid command` from an older session).
     */
    sendAllQueuedNow(ref: AgentPaneRef): Promise<{ sent: number }>;
    interrupt(ref: AgentPaneRef): Promise<void>;
    /** Use this model (an id from the session's model list); rejects with why it refused. */
    setModel(ref: AgentPaneRef, model: string): Promise<void>;
    /** Name the harness's own session; rejects with why it refused. The tab's label is the caller's to set. */
    rename(ref: AgentPaneRef, name: string): Promise<void>;
    /**
     * Compact the conversation now (`/compact`, where the session reports `capabilities.compact`); rejects with why it
     * refused. `instructions` only where the session reports `capabilities.compactInstructions`.
     */
    compact(ref: AgentPaneRef, instructions?: string): Promise<void>;
    /**
     * Set (`objective`), clear, read or resume the thread's goal (`/goal`, where the session reports
     * `capabilities.goal`; `resume` only where it also reports `capabilities.goalResume`). Resolves with one sentence
     * saying what the goal is now; rejects with the harness's refusal.
     */
    goal(ref: AgentPaneRef, action: AgentGoalAction, objective?: string): Promise<string | undefined>;
    /**
     * Read the next older rows of the history shown ("Show earlier items", where the session reports
     * `capabilities.earlierHistory`); they arrive as an `earlier-history` event. Rejects with why nothing was read.
     */
    earlierHistory(ref: AgentPaneRef): Promise<void>;
    /** Change a setting from the session's settings list; rejects with why it refused. */
    /** `confirmed`: the user explicitly confirmed a dangerous permission mode. */
    setSetting(ref: AgentPaneRef, setting: string, value: string, confirmed?: boolean): Promise<void>;
    /** Saves the Preferences permission defaults; a new dangerous value needs `confirmed`. */
    setPermissionDefaults(permissions: AgentPermissions, confirmed?: boolean): Promise<AppSettings>;
    /**
     * The one-time notice that this profile's stored permission defaults were converted to Auto, while it is due (once
     * per profile, in one run of the app, until dismissed); null otherwise.
     */
    permissionDefaultsNotice(): Promise<PermissionDefaultsNotice | null>;
    /** The user dismissed that notice. */
    dismissPermissionDefaultsNotice(): Promise<void>;
    /** Enable, disable or reconnect an MCP server of the session. */
    mcpAction(ref: AgentPaneRef, server: string, action: McpAction): Promise<void>;
    approve(ref: AgentPaneRef, requestId: string, choiceId: string, message?: string): Promise<void>;
    answer(ref: AgentPaneRef, requestId: string, answers: Record<string, string[]>): Promise<void>;
    decline(ref: AgentPaneRef, requestId: string): Promise<void>;
    /** Null when main holds nothing for this session. */
    snapshot(ref: AgentPaneRef): Promise<AgentSnapshot | null>;
    /**
     * Start the project's per-host status feed (main attaches to every session host it lists) and
     * resolve with each host's current status. Idempotent; later changes arrive as `onAgentStatus`. `hostId`: the
     * feed of the project's agents on that host instead.
     */
    statusWatch(projectId: string, hostId?: string): Promise<AgentStatusEntry[]>;
    /**
     * Local mux only: compare the topology's agent panes with the helper's live sessions (a live session with
     * no pane gets one in a new last window; a pane whose session is gone is reported `ended`, never removed)
     * and resolve with the result, also pushed as `onAgentPanes`. Idempotent. `supported: false` for any other
     * backend or a daemon without agent panes. Main also runs it after `statusWatch`.
     */
    reconcilePanes(projectId: string): Promise<AgentPanesReport>;
    /**
     * Ask main for the OS notification of a new need (it re-checks the `agentNotify` setting and
     * shows nothing when the window is focused). Resolves whether one was shown.
     */
    notifyNeed(ref: AgentPaneRef, text: { title: string; body: string }): Promise<boolean>;
    /**
     * Images in a prompt: main's file dialog, and main's read of only the files picked there (PNG, JPEG, GIF, WebP,
     * within the size limits). Resolves with the images and why any picked file was not taken; nothing when cancelled.
     */
    pickImages(): Promise<{ images: AgentImage[]; refused: string[] }>;
    /** As `cancelQueued`, with the images that went with the message (for Edit, which puts them back). */
    takeBackQueued(ref: AgentPaneRef, queueId: string): Promise<{ text: string; images: AgentImage[] }>;
    /**
     * Fork the session into a new tab (where it reports `capabilities.fork`, idle, after a conversation): a new agent
     * id whose harness session starts from this one's, in the same directory (main re-checks consent there), with this
     * session's permissions. `title` is the source tab's name; the new tab's (with "(fork)") is answered.
     * Resolves once the new session runs.
     */
    fork(ref: AgentPaneRef, title?: string): Promise<{ agentId: string; harness: HarnessId; cwd: string; title: string }>;
    /** Stop one running subagent (its subagent item id), where the session reports `capabilities.stopSubagent`. */
    stopSubagent(ref: AgentPaneRef, itemId: string): Promise<void>;
    /** Stop one background command (its running row's item id), where the session reports `capabilities.stopBackground`. */
    stopTask(ref: AgentPaneRef, itemId: string): Promise<void>;
    /** Stop the running turn, every subagent and every background command (`capabilities.stopBackground`). */
    stopBackground(ref: AgentPaneRef): Promise<void>;
    /** Withdraw a Send now not read yet, where the session reports `capabilities.withdrawSendNow`. */
    withdrawSendNow(ref: AgentPaneRef, sendId: string): Promise<void>;
    /**
     * Run the user's own `!command` (where the session reports `capabilities.shell` with no refusal), after the pane's
     * confirm: the harness runs it without a sandbox, as a turn of its own. `excludeFromContext` only where
     * `capabilities.shell.excludeFromContext`. Rejects with why it refused (no confirm, a command that is not one plain
     * line, a directory not consented, a turn running).
     */
    shell(ref: AgentPaneRef, command: string, opts: { excludeFromContext?: boolean; confirmed: true }): Promise<void>;
    /**
     * `/cd <directory>` (where the session reports `capabilities.changeDirectory`): main resolves `path` from the
     * session's directory on its host and checks its consent, then restarts the harness there resuming the
     * conversation. Resolves `{ consent }` (the real path) when the directory is not approved for the harness, changing
     * nothing; `{ cwd, changed }` otherwise (`changed` false: already there). Rejects with why it refused.
     */
    changeDirectory(ref: AgentPaneRef, path: string): Promise<AgentChangeDirectoryResult>;
    /**
     * `@` mention: the files of the session's directory matching `query` (paths relative to it, at most 50), where the
     * session reports `capabilities.fileMentions`. Only paths: the message names the file, nothing reads it.
     */
    searchFiles(ref: AgentPaneRef, query: string): Promise<MentionSearch>;
    /**
     * Rewind the session to the user message carrying `point` (`capabilities.rewind`). Main does the dry run, asks
     * with its own dialog and rewinds; resolves with what came of it. A rejection is a refusal (nothing changed),
     * except from the apply: an error the harness raised while rewinding (its message says what may have changed),
     * or an apply that got no answer, whose message says the outcome is unknown and what to check. One rewind per
     * pane at a time: a second while one is open is refused.
     */
    rewind(ref: AgentPaneRef, point: string): Promise<AgentRewindResult>;
  };

  /** The attention inbox (main's ledger; docs/design/ui-host-project-model.md "Attention inbox"). */
  attention: {
    list(): Promise<InboxSnapshot>;
    /** Dismiss a problem or finished item; false for a need (it leaves only when answered) or an unknown id. */
    dismiss(id: string): Promise<boolean>;
    /** Remove finished items: every project's, or only `projectId`'s. */
    clearFinished(projectId: string | null): Promise<void>;
    /** The inbox was opened: problems and finished items are seen. */
    markSeen(): Promise<void>;
    /** The agent tab on screen (the active project's active tab), or nulls for none. */
    setVisible(projectId: string | null, agentId: string | null): Promise<void>;
  };

  logs: {
    get(): Promise<LogEntry[]>;
    /** Send one of this window's own entries to main, where it joins the log (bounded, rate-limited). */
    append(entry: RendererLogInput): Promise<void>;
    /** Entries older than the view's oldest, read from the log file. Rejects when the file cannot be read. */
    readEarlier(req: LogsReadEarlierRequest): Promise<LogsReadEarlierResult>;
    /** Show the log file in the file manager. */
    reveal(): Promise<void>;
    /** Save text through a save dialog; resolves the path, or null when cancelled. */
    export(text: string, suggestedName: string): Promise<string | null>;
    /** The filter "Show in Logs" asked for, once (the Logs window, when it starts). */
    takeFilter(): Promise<LogsFilter | null>;
    /**
     * "Go to window" or "Open Hosts" from the Logs view: main forwards it to the main window and brings that window
     * forward. Resolves false when there is no main window to take it.
     */
    goTo(target: LogsGoTo): Promise<boolean>;
  };

  /** User-made colour scheme files (`<profile>/themes/*.json`): read-only. */
  userSchemes: {
    /** The schemes loaded now, what Preferences lists and the files that were refused. */
    list(): Promise<UserSchemesState>;
    /** Read the folder again (every window is told when something changed). */
    reload(): Promise<UserSchemesState>;
    /** Show the folder in the file manager, creating the empty folder when it is missing. */
    openFolder(): Promise<void>;
  };

  /** Open the Logs window; with a filter, it shows only what the filter names (and says so). */
  openDiagnostics(filter?: LogsFilter): Promise<void>;

  /** First run: the tools the app starts by name, looked up on main's PATH (nothing is run or installed). */
  setup: {
    check(): Promise<SetupCheckResult>;
  };

  events: {
    onSettingsChanged(handler: (s: AppSettings) => void): () => void;
    onTerminalData(handler: (e: TerminalDataEvent) => void): () => void;
    onTerminalExit(handler: (e: TerminalExitEvent) => void): () => void;
    onWatch(handler: (e: WatchPushEvent) => void): () => void;
    /**
     * @deprecated `evt:status`: a project's own (home) connection status, a projection of its host's status. Kept
     * for the renderer's session store; removal is a follow-up. Do not add consumers.
     */
    onStatus(handler: (e: StatusEvent) => void): () => void;
    onProjectsChanged(handler: (e: { at: string }) => void): () => void;
    /** A terminal ran `cockpit open` (main already classified the path). Main
     *  window only; the renderer validates the payload before using it. */
    onCallbackOpen(handler: (e: CallbackOpenPushEvent) => void): () => void;
    onLog(handler: (e: LogEntry) => void): () => void;
    /** A filter "Show in Logs" asked for while the Logs window is open (that window only). */
    onLogsFilter(handler: (f: LogsFilter) => void): () => void;
    /** "Go to window" or "Open Hosts" from the Logs view (the main window only). */
    onLogsGoTo(handler: (g: LogsGoTo) => void): () => void;
    /** The user schemes changed (every window). */
    onUserSchemes(handler: (s: UserSchemesState) => void): () => void;
    /** One normalized agent event, tagged with its project and agent id (experimental). */
    onAgent(handler: (e: AgentPushEvent) => void): () => void;
    /** One session host's attention status, tagged with its project (experimental). */
    onAgentStatus(handler: (e: AgentStatusPush) => void): () => void;
    /** A project's agent panes changed (bind, reconcile, app-first close); local mux only (experimental). */
    onAgentPanes(handler: (e: AgentPanesReport) => void): () => void;
    /** The user clicked a need notification: select that agent tab (experimental). */
    onAgentNotifyOpen(handler: (e: AgentPaneRef) => void): () => void;
    /** The attention inbox changed (the whole snapshot). */
    onAttention(handler: (e: InboxSnapshot) => void): () => void;
    /** A host's state or name changed (re-read `hosts.list`); sent to the main window and the Logs window. */
    onHostsChanged(handler: (e: { at: string }) => void): () => void;
  };

  /** Window records: main's memory of each project's windows (read only; docs/ARCHITECTURE.md "Unified Terminal and Agent Tabs"). */
  windows: {
    /** The project's agent windows, oldest first. */
    list(projectId: string): Promise<AgentWindowInfo[]>;
    /** A project's window records changed (re-read `list`). */
    onChanged(handler: (e: WindowsChangedEvent) => void): () => void;
    /**
     * A new window on a host: main checks the request and attaches the host. A terminal is created by main, which
     * answers with it; an agent request is only checked (start it with `agent.startSession`).
     */
    create(req: WindowCreateRequest): Promise<WindowCreateResult>;
    /** The folder each terminal pane on the project folder's host was started in, by pane key. */
    terminalFolders(projectId: string): Promise<TerminalFolders>;
    /** The project's recorded terminal windows on hosts other than its home, oldest first. */
    listTerminals(projectId: string): Promise<TerminalWindowInfo[]>;
    /** Forget a recorded terminal window (the user closed it while its host could not destroy it). */
    forgetTerminal(projectId: string, windowId: string): Promise<WindowForgetResult>;
    /** Move one window into another project on the same host; re-read the windows and scopes it names. */
    move(req: WindowMoveRequest): Promise<WindowMoveResult>;
    /** Windows whose project is gone, and whether the one-time notice shows. */
    listOrphans(): Promise<OrphanWindowsList>;
    acknowledgeOrphans(ids: string[]): Promise<OrphanAcknowledgeResult>;
    /** Forget an orphan's record; nothing on its host is touched. */
    forgetOrphan(windowId: string): Promise<OrphanForgetResult>;
    /** A project with a name only: located by its first window. */
    createProject(label: string): Promise<ProjectCreateResult>;
    /** Rename a project, listed or name-only; only its name changes (its sessions stay connected). */
    renameProject(projectId: string, label: string): Promise<ProjectRenameResult>;
    listNameOnlyProjects(): Promise<NameOnlyProjectInfo[]>;
    /** Delete a project; `disposition` says what happens to its windows (no default). */
    deleteProject(projectId: string, disposition: ProjectDeleteDisposition): Promise<ProjectDeleteResult>;
    /** Merge `from` into `into`: every window moves, then `from` is deleted. */
    mergeProjects(from: string, into: string): Promise<ProjectDeleteResult>;
  };

  /** Folders on a host, for the Host and Folder controls (read only). */
  folders: {
    /** Check a typed folder on a host before a create: it is a folder, it can be listed, its git branch. Never connects. */
    check(req: FolderCheckRequest): Promise<FolderCheckResult>;
    /**
     * The folders directly inside an absolute path on a host: names only, at most 500, within 5 s, and it says when
     * it was cut short. Addressed by host id and path; never connects a host.
     */
    list(req: FolderListRequest): Promise<FolderListResult>;
    /** The folders last used to start something on `hostId`, newest first. */
    recent(hostId: string): Promise<string[]>;
  };

  /** Navigation: persists and connects in the background; resolves at once. */
  nav: {
    set(req: NavSetRequest): Promise<void>;
  };

  /** Attachments of projects to hosts other than their home: their status, never a project's own. */
  scopes: {
    statuses(): Promise<ScopeStatusEvent[]>;
    onStatus(handler: (e: ScopeStatusEvent) => void): () => void;
  };
}
