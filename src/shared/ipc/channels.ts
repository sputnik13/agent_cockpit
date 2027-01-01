/**
 * Single source of truth for IPC channel names and request/response types,
 * shared by main, preload, and renderer.
 *
 * Every provider read, terminal and mux call names its project, scope or location,
 * so any live session's data can be loaded regardless of which project is focused.
 * Watch is not renderer-driven:
 * main owns one watch per live session over its lifecycle (SessionManager) and
 * pushes terminal/watch/status events tagged with the originating projectId.
 */
import type { Location as LocationAddress } from '@shared/hostProject/keys';
import type { PanelLocation } from '@shared/hostProject/panelLocation';
import type { CallbackOpenSelection } from '@shared/callback/protocol';
import type { ParsedHarnessStatus } from '@shared/agent/harnessStatus';
import type {
  ConnectionSpec,
  ConnectionStatus,
  DiffBundle,
  DirEntry,
  FileBytesOptions,
  FileBytesResult,
  FileReadOptions,
  FileReadResult,
  ProjectKind,
  ResolvedPath,
  StatResult,
  TerminalData,
  TerminalExitInfo,
  HarnessTerminalInfo,
  HarnessTerminalSupport,
  TerminalOpenOptions,
  TerminalScrollbackLine,
  MuxSessionInfo,
  MuxTopologySnapshot,
  WatchEvent,
} from '@shared/providers/types';
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import type { AppSettings } from '@shared/settings';
import type { LogEntry, LogsFilter, LogsGoTo, LogsReadEarlierRequest, LogsReadEarlierResult, RendererLogInput } from '@shared/logs';
import type { UserSchemesState } from '@shared/userSchemes';
import type { AgentPermissions, PermissionDefaultsNotice } from '@shared/agent/permissions';
import type { AgentStartChoices, AgentStartRequest, AgentStartResult } from '@shared/agent/startOptions';
import type { LaunchProfileConfiguration, LaunchProfilePreview, LaunchProfileRegistry, LaunchProfileSelection, NamedProfileHarness, ProfileSignInStatus, ProfileTerminalInput } from '@shared/agent/launchProfiles';
import type { FolderCheckRequest, FolderCheckResult, FolderListRequest, FolderListResult, TerminalFolders } from '@shared/folders';
import type { AgentSnapshot } from '@shared/agent/fold';
import type { AgentImage } from '@shared/agent/images';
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

export const Channels = {
  appPing: 'app:ping',
  appHomeDir: 'app:home-dir',

  projectsList: 'projects:list',
  projectsAdd: 'projects:add',
  projectsRemove: 'projects:remove',
  projectsUpdate: 'projects:update',
  projectsOpenDialog: 'projects:open-dialog',
  projectsActivate: 'projects:activate',
  projectsGetActive: 'projects:get-active',
  projectsReorder: 'projects:reorder',
  projectsSetRunCommand: 'projects:set-run-command',
  /** Disconnect a remote project's provider but keep it selected (state=disconnected). */
  projectsDisconnect: 'projects:disconnect',
  /** Evict cached provider and reconnect from scratch (re-provisions helper). */
  projectsReconnect: 'projects:reconnect',
  /** Connect a project's session WITHOUT making it the active project (the attention inbox's Connect). */
  projectsConnect: 'projects:connect',
  /** Set where a project's panels show: follow the active window, or pin (home, or a location). */
  projectsSetPanelLocation: 'projects:set-panel-location',

  // First-class hosts (docs/ARCHITECTURE.md "Hosts (first-class, derived from projects)"): derived from the projects, addressed by
  // host id. Connect and Disconnect act on every project of the host; nothing here changes a project or consent.
  hostsList: 'hosts:list',
  hostsConnect: 'hosts:connect',
  hostsDisconnect: 'hosts:disconnect',
  /** Name a remote host (an empty name restores the default). */
  hostsRename: 'hosts:rename',
  /** Add a remote host without a project (record only; nothing connects). */
  hostsAdd: 'hosts:add',
  /** What editing a host's address would do (projects, identity, disconnects) and the token to confirm it. */
  hostsPreviewEdit: 'hosts:preview-edit',
  /** Apply a confirmed address edit: disconnect the host's projects, then rewrite their address. */
  hostsEdit: 'hosts:edit',
  /** Remove a host added by mistake (no project, window, pin or note uses it): it is no longer listed. */
  hostsRemove: 'hosts:remove',

  providerListWorktrees: 'provider:list-worktrees',
  providerGetChangeset: 'provider:get-changeset',
  providerGetFileDiff: 'provider:get-file-diff',
  providerGetDiffBundle: 'provider:get-diff-bundle',
  providerReadFile: 'provider:read-file',
  /** Bounded binary-preview read (base64 bytes, size-capped, no range) — see
   *  WorkspaceProvider.readFileBytes in shared/providers/types.ts. */
  providerReadFileBytes: 'provider:read-file-bytes',
  providerStat: 'provider:stat',
  providerListDir: 'provider:list-dir',
  providerResolvePath: 'provider:resolve-path',
  providerDetectBeads: 'provider:detect-beads',
  providerGetTaskGraph: 'provider:get-task-graph',
  providerGetTask: 'provider:get-task',
  providerBeadsClose: 'provider:beads-close',
  providerBeadsReopen: 'provider:beads-reopen',
  providerBeadsComment: 'provider:beads-comment',
  providerBeadsCreate: 'provider:beads-create',
  providerBeadsListComments: 'provider:beads-list-comments',
  /** Snapshot of every live session's current connection status (for renderer
   *  reload hydration; main's ConnectionMachine stays the single source). */
  providerGetStatuses: 'provider:get-statuses',
  /** Resolve the branch-point (merge-base between HEAD and parent branch) for a
   *  worktree; null when no parent can be resolved (orphan, unrelated histories). */
  providerResolveBranchPoint: 'provider:resolve-branch-point',

  /**
   * Tell main which worktree is currently active for a project — the ONLY
   * renderer -> main watch channel (see the module doc comment above: watch
   * is otherwise not renderer-driven). Main has no other way to learn the
   * `worktreeStore` selection, and uses it to (de)establish the lazy,
   * at-most-one-per-project active-external-worktree watch subscription
   * (`SessionManager.setActiveWorktree`, local_repo_explorer-g1je).
   */
  watchSetActiveWorktree: 'watch:set-active-worktree',
  /**
   * The location a project's panels show, so main keeps it watched while the project is connected:
   * a location other than the project's home is held for the project and released on the project's teardown edges
   * (or when the panels show the home again). Refused unless the location is one of the project's.
   */
  watchHoldPanelLocation: 'watch:hold-panel-location',

  /** Bounded export (Download capability): opens a native Save-as dialog in
   *  main and streams the source file's bytes to the chosen destination. The
   *  one write this app performs outside the embedded terminal — see
   *  WorkspaceProvider.exportFile in shared/providers/types.ts. Not part of
   *  the `provider:*` group: it is never proxied through window.api.provider. */
  filesSaveAs: 'files:save-as',

  terminalOpen: 'terminal:open',
  terminalSplit: 'terminal:split',
  terminalNewWindow: 'terminal:new-window',
  terminalWrite: 'terminal:write',
  terminalResize: 'terminal:resize',
  terminalBroadcast: 'terminal:broadcast',
  terminalHarnessSupport: 'terminal:harness-support',
  terminalHarnessInfo: 'terminal:harness-info',
  terminalHarnessResume: 'terminal:harness-resume',
  terminalBroadcastScope: 'terminal:broadcast-scope',
  terminalScrollback: 'terminal:scrollback',
  terminalClose: 'terminal:close',
  terminalList: 'terminal:list',

  // Agent panes (experimental; local only). Every request names its
  // project and pane explicitly.
  agentChooseDir: 'agent:choose-dir',
  agentStart: 'agent:start',
  agentLaunchProfilesGet: 'agent:launch-profiles-get',
  agentLaunchProfilePreview: 'agent:launch-profile-preview',
  agentProfileSignInStart: 'agent:profile-sign-in-start',
  agentProfileSignInStatus: 'agent:profile-sign-in-status',
  agentProfileSignInOpen: 'agent:profile-sign-in-open',
  agentProfileSignInCancel: 'agent:profile-sign-in-cancel',
  agentProfileSignInSubmit: 'agent:profile-sign-in-submit',
  agentProfileSignInTerminalInput: 'agent:profile-sign-in-terminal-input',
  agentLaunchProfilesSet: 'agent:launch-profiles-set',
  agentProjectProfileGet: 'agent:project-profile-get',
  agentProjectProfileSet: 'agent:project-profile-set',
  /** The models and efforts a harness reported on the project's host in this run: what a start may name. */
  agentStartChoices: 'agent:start-choices',
  // Per-directory consent for starting a harness session (app-owned; see electron/main/agent/consent.ts).
  agentConsentCheck: 'agent:consent-check',
  agentConsentRecord: 'agent:consent-record',
  agentConsentList: 'agent:consent-list',
  agentConsentRemove: 'agent:consent-remove',
  agentList: 'agent:list',
  agentAttach: 'agent:attach',
  agentRestart: 'agent:restart',
  agentReload: 'agent:reload',
  agentClose: 'agent:close',
  agentSend: 'agent:send',
  agentQueueCancel: 'agent:queue-cancel',
  agentQueueSendNow: 'agent:queue-send-now',
  agentQueueSendAllNow: 'agent:queue-send-all-now',
  agentInterrupt: 'agent:interrupt',
  agentSetModel: 'agent:set-model',
  agentRename: 'agent:rename',
  agentCompact: 'agent:compact',
  agentGoal: 'agent:goal',
  agentEarlierHistory: 'agent:earlier-history',
  agentSetSetting: 'agent:set-setting',
  agentSetPermissionDefaults: 'agent:set-permission-defaults',
  agentPermissionDefaultsNotice: 'agent:permission-defaults-notice',
  agentPermissionDefaultsNoticeDismiss: 'agent:permission-defaults-notice-dismiss',
  agentMcp: 'agent:mcp',
  agentApprove: 'agent:approve',
  agentAnswer: 'agent:answer',
  agentDecline: 'agent:decline',
  agentAvailability: 'agent:availability',
  /**
   * Install Anthropic's Claude Agent SDK into the app's profile (the Install / Retry action): main asks in its own dialog
   * (Cancel the default) unless the user already agreed for this version, downloads and verifies it. App-wide: names no
   * project. Answers the SDK's state afterwards.
   */
  agentClaudeSdkInstall: 'agent:claude-sdk-install',
  agentListSessions: 'agent:list-sessions',
  /** Archive, unarchive or delete an earlier session of the resume list (main refuses a held one, an unconfirmed delete). */
  agentSessionAction: 'agent:session-action',
  agentHarnessStatus: 'agent:harness-status',
  agentSnapshot: 'agent:snapshot',
  /** Start the project's per-host status feed and read its current state (see AgentManager.watchProject). */
  agentStatusWatch: 'agent:status-watch',
  /** Compare the mux topology's agent panes with the helper's live sessions and answer (and push) the result. */
  agentPanesReconcile: 'agent:panes-reconcile',
  /** Ask main to raise the OS notification for a new need (main re-checks the `agentNotify` setting). */
  agentNotifyNeed: 'agent:notify-need',
  /** Images in a prompt: main's picker reads only the files its own dialog returned (no path from the renderer). */
  agentPickImages: 'agent:pick-images',
  /** Fork a session into a new tab (same directory and consent, the source's permissions); answers the new agent id. */
  agentFork: 'agent:fork',
  /** Stop one running subagent of a session. */
  agentSubagentStop: 'agent:subagent-stop',
  /** Stop one background command of a session. */
  agentTaskStop: 'agent:task-stop',
  /** Stop the running turn and all background work of a session. */
  agentBackgroundStop: 'agent:background-stop',
  /** Withdraw a Send now the harness has not read yet. */
  agentSendNowWithdraw: 'agent:send-now-withdraw',
  /**
   * The user's own `!command`, run by the harness without a sandbox: only with `confirmed: true` (the pane's confirm),
   * a command `checkShellCommand` accepts and a directory consented for the harness (checked in main).
   */
  agentShell: 'agent:shell',
  /**
   * `/cd <directory>`: move a session to another directory (main resolves it on the session's host and checks its
   * consent; the harness is restarted there resuming the conversation). Answers `consent` when the directory is not
   * approved for the harness, changing nothing.
   */
  agentChangeDirectory: 'agent:change-directory',
  /** `@` mention: the files of a session's directory matching a search (paths only, searched on the session's host). */
  agentFiles: 'agent:files',
  /** Rewind a session to one of its messages: main dry-runs, confirms with its own dialog, then rewinds. */
  agentRewind: 'agent:rewind',

  // The attention inbox (main's AttentionLedger over the per-session attention feed). Items are addressed by
  // their own id; a call that is about a project names it.
  attentionList: 'attention:list',
  attentionDismiss: 'attention:dismiss',
  attentionClearFinished: 'attention:clear-finished',
  attentionMarkSeen: 'attention:mark-seen',
  /** Which agent tab of which project is on screen (null: none); main reads the window's focus itself. */
  attentionSetVisible: 'attention:set-visible',

  notesCreate: 'notes:create',
  notesUpdate: 'notes:update',
  /** Mark a note resolved or open again. */
  notesSetResolved: 'notes:set-resolved',
  notesDelete: 'notes:delete',
  notesList: 'notes:list',
  notesExport: 'notes:export',

  // Sent-message history of the agent message box (docs/design/ui-pane-keybindings.md "History"): per project, kept by
  // main in the app's profile. Every call names its project; Clear history names all projects explicitly.
  promptHistoryList: 'prompt-history:list',
  promptHistoryAdd: 'prompt-history:add',
  promptHistoryClear: 'prompt-history:clear',
  promptHistoryRemember: 'prompt-history:remember',
  promptHistorySetRemember: 'prompt-history:set-remember',
  composerKeySet: 'composer:key-set',
  composerSetKeySet: 'composer:set-key-set',

  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  settingsFonts: 'settings:fonts',
  settingsFile: 'settings:file',
  settingsReveal: 'settings:reveal',

  muxSessionsList: 'mux-sessions:list',
  muxSessionsDestroy: 'mux-sessions:destroy',
  muxSessionsPin: 'mux-sessions:pin',
  muxSessionsShutdown: 'mux-sessions:shutdown',
  muxTopologyList: 'mux-topology:list',
  muxTopologySelectWindow: 'mux-topology:select-window',
  muxTopologySelectPane: 'mux-topology:select-pane',
  muxTopologyZoomPane: 'mux-topology:zoom-pane',
  muxTopologyResizeSplit: 'mux-topology:resize-split',
  muxTopologyDestroyWindow: 'mux-topology:destroy-window',

  // Logs channels (the window and its file; ids keep their older "diagnostics" names)
  logsGet: 'logs:get',
  /** A renderer's own entry, sent to main to join the stream (fire and forget). */
  logsAppend: 'logs:append',
  logsReadEarlier: 'logs:read-earlier',
  logsReveal: 'logs:reveal',
  logsExport: 'logs:export',
  /** The filter "Show in Logs" asked for, taken once by the Logs window when it starts. */
  logsTakeFilter: 'logs:take-filter',
  evtLog: 'evt:log',
  /** A filter "Show in Logs" asked for while the Logs window was open (to that window only). */
  evtLogsFilter: 'evt:logs-filter',
  windowOpenDiagnostics: 'window:open-diagnostics',
  /** "Go to window" / "Open Hosts" from the Logs view: main forwards it to the main window and brings that forward. */
  logsGoTo: 'logs:go-to',
  /** The request above, delivered to the main window only. */
  evtLogsGoTo: 'evt:logs-go-to',

  // User-made colour scheme files (package 18): read-only listing, a re-read, and opening their folder.
  userSchemesList: 'user-schemes:list',
  userSchemesReload: 'user-schemes:reload',
  userSchemesOpenFolder: 'user-schemes:open-folder',
  /** The user schemes changed (a re-read found something different): every window. */
  evtUserSchemes: 'evt:user-schemes',

  /** First run: look up the tools the app starts by name on main's PATH (a lookup only). */
  setupCheck: 'setup:check',

  // push events (main -> renderer)
  evtSettingsChanged: 'evt:settings-changed',
  evtTerminalData: 'evt:terminal-data',
  evtTerminalExit: 'evt:terminal-exit',
  evtWatch: 'evt:watch',
  /**
   * @deprecated A project's connection status (its home session), kept as a projection of its host's status for the
   * renderer's session store. New consumers read host status (`evt:hosts-changed`/`hosts:list`) or, for an
   * attachment, `evt:scope-status`; removing this channel (re-keying `sessionStore`) is a follow-up.
   */
  evtStatus: 'evt:status',
  evtProjectsChanged: 'evt:projects-changed',
  /** A terminal's `cockpit open`, classified by main (terminal callback socket). */
  evtCallbackOpen: 'evt:callback-open',
  /** One normalized event for one harness session of one project (experimental). */
  evtAgent: 'evt:agent',
  /** One session host's attention status (needs-you, running, idle, ended), tagged with its project. */
  evtAgentStatus: 'evt:agent-status',
  /** The agent panes of a project after a bind, a reconcile or an app-first close (local mux only). */
  evtAgentPanes: 'evt:agent-panes',
  /** A clicked need notification: select that agent tab (main already focused the window). */
  evtAgentNotifyOpen: 'evt:agent-notify-open',
  /** The attention inbox changed: the whole snapshot, with a rising revision. */
  evtAttention: 'evt:attention',
  /** A host's state or name changed: re-read `hosts:list` (a project change is `evt:projects-changed`). */
  evtHostsChanged: 'evt:hosts-changed',

  // Window records (docs/ARCHITECTURE.md "Unified Terminal and Agent Tabs"): main's memory of each project's windows, read
  // only (main writes them as tabs open and close).
  /** The project's agent windows (records). */
  windowsList: 'windows:list',
  /** A project's window records changed: re-read `windows:list`. */
  evtWindowsChanged: 'evt:windows-changed',
  /** A new window on any host: checked and attached in main, which creates a terminal itself; see `WindowCreateResult`. */
  windowsCreate: 'windows:create',
  /** The project's recorded terminal windows on hosts other than its home. */
  windowsListTerminals: 'windows:list-terminals',
  /** Close a recorded terminal window whose host cannot destroy it now: the record leaves. */
  windowsForgetTerminal: 'windows:forget-terminal',
  /** The stored folder of each terminal pane on the project folder's host, by pane key. */
  windowsTerminalFolders: 'windows:terminal-folders',
  // Folders on a host (docs/ARCHITECTURE.md "Choosing a folder"): each call names its project and host, or its host.
  /** Is a typed path a folder the project can use on a host something is connected to (and its git branch)? Read-only. */
  foldersCheck: 'folders:check',
  /** The folders directly inside an absolute path on a host: names only, bounded in names and time. Read-only; never connects. */
  foldersList: 'folders:list',
  /** The folders last used to start something on a host, newest first. */
  foldersRecent: 'folders:recent',
  // Moving windows and projects as names: main decides and does everything; see `WindowMoveResult`.
  /** Move one window into another project on the same host. */
  windowsMove: 'windows:move',
  /** Windows whose project was deleted with `keep` (or removed in any build), and whether the notice shows. */
  windowsListOrphans: 'windows:list-orphans',
  /** The user saw the orphan notice for these windows. */
  windowsAcknowledgeOrphans: 'windows:acknowledge-orphans',
  /** Forget an orphan's record (nothing on the host is touched). */
  windowsForgetOrphan: 'windows:forget-orphan',
  /** A project with a name only (no home until its first window). */
  projectsCreate: 'projects:create',
  /** Rename a project (listed or name-only); its sessions stay connected. */
  projectsRename: 'projects:rename',
  /** The name-only projects (not in `projects:list`, which lists located projects). */
  projectsListNameOnly: 'projects:list-name-only',
  /** Delete a project with an explicit disposition for its windows (`ProjectDeleteDisposition`). */
  projectsDelete: 'projects:delete',
  /** Merge one project into another (delete with `move`). */
  projectsMerge: 'projects:merge',

  // Navigation: which project the user is on. Persists and connects in the background; never blocks.
  navSet: 'nav:set',
  /** The status of every live attachment of a project to a host other than its home. */
  scopesStatuses: 'scopes:statuses',
  /** An attachment's status changed (never a project's own: that stays `evt:status`). */
  evtScopeStatus: 'evt:scope-status',
} as const;

export type ChannelName = (typeof Channels)[keyof typeof Channels];

/** Explicit address of one harness session (one Agents tab) of one project (experimental). */
export interface AgentPaneRef {
  projectId: string;
  agentId: string;
}

/** One remembered directory approval, as Settings lists it. `exists` is false when the directory is gone. */
export interface AgentConsentEntry {
  harness: HarnessId;
  path: string;
  exists: boolean;
}

// ---- Domain types ----------------------------------------------------------

export interface ProjectInfo {
  id: string;
  label: string;
  kind: ProjectKind;
  connection: ConnectionSpec;
  createdAt: string;
  lastActiveAt: string | null;
  /** Command executed by the Run panel; null when none is configured. */
  runCommand: string | null;
  /**
   * The project's home location: its host id as the Hosts dialog names it and its root. Absent from
   * an older main or a test double; null when the connection names no host main can key.
   */
  home?: LocationAddress | null;
  /** Where the project's panels show; absent from an older main (then: pinned to the home). */
  panel?: PanelLocation;
}

export interface WorktreeRecord {
  path: string;
  branch: string | null;
  head: string;
  locked: boolean;
  prunable: boolean;
  detached: boolean;
}

/**
 * Resolved branch-point for the working tree: the parent branch reference and
 * the merge-base SHA between HEAD and that parent. `parentKind` indicates
 * whether the parent was the configured upstream (@{upstream}) or the repo
 * default branch (origin/HEAD → main/master).
 * Returned by `resolveBranchPoint`; null when no parent can be resolved
 * (orphan branch, unrelated histories, or no upstream and no default branch).
 */
export interface BranchPoint {
  /** The branch/ref used as the parent (e.g. "origin/main"). */
  parentRef: string;
  /** How the parent was resolved. */
  parentKind: 'upstream' | 'default';
  /** The merge-base commit SHA between HEAD and parentRef. */
  mergeBase: string;
}

export type FileChangeStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'untracked'
  | 'ignored'
  | 'conflicted';

export interface FileChange {
  status: FileChangeStatus;
  oldPath: string | null;
  newPath: string;
  isBinary: boolean;
  isGenerated: boolean;
  sizeBytes: number | null;
  staged: boolean;
  /**
   * Lines added and removed against the baseline, for a text file the diff covers (the size of
   * the change shown on its row). Absent for an untracked or binary file, and from a remote
   * helper too old to report them; the row then shows no size.
   */
  linesAdded?: number;
  linesRemoved?: number;
}

export interface Changeset {
  worktree: string;
  baseline: string;
  baselineKind: 'HEAD' | 'ref' | 'commit';
  files: FileChange[];
  generatedAt: string;
}

export interface BeadsIssue {
  id: string;
  title: string;
  body: string;
  status: string;
  priority: number;
  issueType: string;
  labels: string[];
  externalRef: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface BeadsDep {
  from: string;
  to: string;
  type: string;
}

export interface BeadsTaskGraph {
  source: { kind: 'sqlite' | 'jsonl'; path: string };
  schemaCompatible: boolean;
  issues: BeadsIssue[];
  deps: BeadsDep[];
}

/** A comment on an issue, as returned by `br comments list --json`. */
export interface BeadsComment {
  id: number;
  issueId: string;
  author: string;
  text: string;
  createdAt: string;
}

/** Fields for `br create` (title required; the issue becomes a child of
 *  `parent` when set). */
export interface BeadsCreateInput {
  title: string;
  parent?: string;
  priority?: number;
  description?: string;
}

export type ReviewTargetKind = 'project' | 'worktree' | 'file' | 'hunk' | 'block' | 'bead';

export interface NoteRecord {
  id: number;
  projectId: string;
  targetKind: ReviewTargetKind;
  targetId: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  /** 1-based anchored line for a line note; null/absent for project/file notes. */
  line?: number | null;
  /** Snapshot of the anchored line's text at capture, for outdated detection. */
  anchorText?: string | null;
  /** When the note was resolved; null/absent while it is open. */
  resolvedAt?: string | null;
  /**
   * Where the note was taken when that is not its project's home (a Content tab at another location);
   * absent for a note at the home (every note an older build wrote).
   */
  location?: LocationAddress;
}

// ---- Event payloads --------------------------------------------------------

export interface TerminalDataEvent {
  projectId: string;
  terminalId: string;
  data: TerminalData;
}
export interface TerminalExitEvent {
  projectId: string;
  terminalId: string;
  info: TerminalExitInfo;
}
export interface WatchPushEvent {
  projectId: string;
  /**
   * The worktree `event.paths` are relative to, when this batch came from
   * the active-external-worktree watch (local_repo_explorer-g1je) rather
   * than the project's primary root-rooted watch. Absent/undefined for the
   * primary watch's events, whose paths stay project-root-relative exactly
   * as before this field was added.
   */
  worktreePath?: string;
  /**
   * The location the batch was watched at: the project's home
   * host and root. One location held by several projects sends one event per
   * project, each carrying the same location. Absent only from a sender that
   * predates it.
   */
  hostId?: string;
  root?: string;
  event: WatchEvent;
}
/** A location: a directory root on one host (`{hostId, root}`, see `@shared/hostProject/keys`). */
export type { LocationAddress };
/**
 * The address of a provider read (and of a beads write or a Download): the HOME of a project (`projectId`), or a
 * location (`location`, with the project whose panels show it, checked by main, when the caller has one). One of the
 * two is required: no read resolves through the ambient active project.
 */
export type ReadAddress = { projectId: string; location?: undefined } | { location: LocationAddress; projectId?: string };

/** @deprecated The payload of `evt:status` (see `Channels.evtStatus`). */
export interface StatusEvent {
  projectId: string;
  status: ConnectionStatus;
}
/**
 * `evt:callback-open`: a process in one of `projectId`'s terminals ran
 * `cockpit open <path>` and main classified the path (terminal callback socket,
 * docs/design/terminal-callback-socket.md). The renderer opens
 * `selection` as a tab of THAT project's Content panel. `selection` is the
 * subset of a Content selection a plain file open uses and has no `baseline`
 * field by construction (a baseline would force a git-ref read, which falsely
 * reports an untracked file as missing). Sent to the main window only. The
 * terminal's `pane` attribution stays in main: it is unverified metadata the
 * renderer has no use for.
 */
export interface CallbackOpenPushEvent {
  projectId: string;
  selection: CallbackOpenSelection;
}

export type {
  LogEntry,
  LogLevel,
  LogsFilter,
  LogsGoTo,
  LogsReadEarlierRequest,
  LogsReadEarlierResult,
  RendererLogInput,
} from '@shared/logs';

// ---- IPC contract ----------------------------------------------------------

export interface IpcContract {
  [Channels.appPing]: { request: void; response: { ok: true; at: string } };
  [Channels.appHomeDir]: { request: void; response: { home: string } };

  [Channels.projectsList]: { request: void; response: { projects: ProjectInfo[] } };
  [Channels.projectsAdd]: {
    request: { label: string; connection: ConnectionSpec };
    response: { project: ProjectInfo };
  };
  [Channels.projectsRemove]: { request: { id: string }; response: { ok: true } };
  [Channels.projectsUpdate]: {
    request: { id: string; patch: { label?: string; connection?: ConnectionSpec } };
    response: { project: ProjectInfo };
  };
  [Channels.projectsOpenDialog]: { request: void; response: { path: string | null } };
  [Channels.projectsActivate]: { request: { id: string }; response: { ok: true } };
  [Channels.projectsGetActive]: { request: void; response: { id: string | null } };
  [Channels.projectsReorder]: { request: { ids: string[] }; response: { ok: true } };
  [Channels.projectsSetRunCommand]: {
    request: { id: string; command: string | null };
    response: { ok: true };
  };
  [Channels.projectsDisconnect]: { request: { id: string }; response: { ok: true } };
  [Channels.projectsReconnect]: { request: { id: string }; response: { ok: true } };
  [Channels.projectsConnect]: { request: { id: string }; response: { ok: true } };
  [Channels.projectsSetPanelLocation]: {
    request: { id: string; panel: PanelLocation };
    response: { panel: PanelLocation };
  };
  [Channels.hostsList]: { request: void; response: { hosts: HostInfo[] } };
  [Channels.hostsConnect]: { request: { hostId: string }; response: { result: HostActionResult } };
  [Channels.hostsDisconnect]: { request: { hostId: string }; response: { result: HostActionResult } };
  [Channels.hostsRename]: { request: { hostId: string; name: string }; response: { host: HostInfo } };
  [Channels.hostsAdd]: { request: { name: string | null; address: HostAddress }; response: { host: HostInfo } };
  [Channels.hostsPreviewEdit]: {
    request: { hostId: string; address: Pick<HostAddress, 'user' | 'host' | 'port'> };
    response: { preview: HostEditPreview };
  };
  [Channels.hostsEdit]: {
    request: { hostId: string; address: Pick<HostAddress, 'user' | 'host' | 'port'>; confirm: string };
    response: { result: HostEditResult };
  };
  [Channels.hostsRemove]: { request: { hostId: string; address: string }; response: { hostId: string } };

  [Channels.providerListWorktrees]: {
    request: ReadAddress;
    response: { worktrees: WorktreeRecord[] };
  };
  [Channels.providerGetChangeset]: {
    request: ReadAddress & { worktreePath: string; baseline?: string };
    response: { changeset: Changeset };
  };
  [Channels.providerGetFileDiff]: {
    request: ReadAddress & { worktreePath: string; filePath: string; baseline?: string };
    response: { patch: string };
  };
  [Channels.providerGetDiffBundle]: {
    request: ReadAddress & { worktreePath: string; filePath: string; baseline?: string };
    response: { bundle: DiffBundle };
  };
  [Channels.providerReadFile]: {
    request: ReadAddress & { path: string; opts?: FileReadOptions };
    response: { file: FileReadResult };
  };
  [Channels.providerReadFileBytes]: {
    request: ReadAddress & { path: string; opts?: FileBytesOptions };
    response: { bytes: FileBytesResult };
  };
  [Channels.providerStat]: {
    request: ReadAddress & { path: string };
    response: { stat: StatResult };
  };
  [Channels.providerListDir]: {
    request: ReadAddress & { dirPath: string };
    response: { entries: DirEntry[] };
  };
  [Channels.providerResolvePath]: {
    request: ReadAddress & { input: string; base?: string };
    response: { resolved: ResolvedPath };
  };
  [Channels.providerDetectBeads]: {
    request: ReadAddress & { base?: string };
    response: { hasBeads: boolean };
  };
  [Channels.providerGetTaskGraph]: {
    request: ReadAddress & { base?: string };
    response: { graph: BeadsTaskGraph };
  };
  [Channels.providerGetTask]: {
    request: ReadAddress & { issueId: string; base?: string };
    response: { issue: BeadsIssue | null };
  };
  [Channels.providerBeadsClose]: {
    request: ReadAddress & { issueId: string; reason?: string; base?: string };
    response: { ok: true };
  };
  [Channels.providerBeadsReopen]: {
    request: ReadAddress & { issueId: string; base?: string };
    response: { ok: true };
  };
  [Channels.providerBeadsComment]: {
    request: ReadAddress & { issueId: string; message: string; base?: string };
    response: { ok: true };
  };
  [Channels.providerBeadsCreate]: {
    request: ReadAddress & { input: BeadsCreateInput; base?: string };
    response: { issueId: string | null };
  };
  [Channels.providerBeadsListComments]: {
    request: ReadAddress & { issueId: string; base?: string };
    response: { comments: BeadsComment[] };
  };
  [Channels.providerGetStatuses]: {
    request: void;
    response: { statuses: Record<string, ConnectionStatus> };
  };
  [Channels.providerResolveBranchPoint]: {
    request: ReadAddress & { worktreePath: string };
    response: { branchPoint: BranchPoint | null };
  };
  [Channels.watchSetActiveWorktree]: {
    request:
      | { projectId: string; worktreePath: string | null }
      | { location: LocationAddress; projectId?: string; worktreePath: string | null };
    response: { ok: true };
  };
  [Channels.watchHoldPanelLocation]: {
    request: { projectId: string; location: LocationAddress | null };
    /** `unwatched`: the location is held read-only (too broad to watch); its panels do not update by themselves. */
    response: { ok: true; unwatched?: boolean };
  };

  [Channels.filesSaveAs]: {
    request: ReadAddress & { path: string; worktreePath?: string; suggestedName?: string };
    response: { savedPath: string | null };
  };

  [Channels.terminalOpen]: {
    request: { opts: TerminalOpenOptions; projectId: string };
    response: { terminalId: string };
  };
  [Channels.terminalWrite]: {
    request: { terminalId: string; data: string; kind?: 'input' | 'reply'; projectId: string };
    response: { ok: true };
  };
  [Channels.terminalResize]: {
    request: { terminalId: string; cols: number; rows: number; projectId: string };
    response: { ok: true };
  };
  [Channels.terminalHarnessSupport]: {
    request: { projectId: string };
    response: { support: HarnessTerminalSupport };
  };
  [Channels.terminalHarnessInfo]: {
    request: { terminalId: string; projectId: string };
    response: { info: HarnessTerminalInfo | null };
  };
  [Channels.terminalHarnessResume]: {
    request: { terminalId: string; projectId: string };
    response: { ok: true };
  };
  [Channels.terminalBroadcast]: {
    request: { terminalId: string; enabled: boolean; projectId: string };
    response: { ok: true };
  };
  [Channels.terminalBroadcastScope]: {
    request: { terminalId: string; scope: 'window' | 'session'; projectId: string };
    response: { ok: true };
  };
  [Channels.terminalScrollback]: {
    request: { terminalId: string; before: number; count: number; projectId: string };
    response: { lines: TerminalScrollbackLine[] };
  };
  [Channels.terminalClose]: {
    request: { terminalId: string; kill?: boolean; projectId: string };
    response: { ok: true };
  };
  [Channels.terminalList]: { request: { projectId: string }; response: { keys: string[] } };
  [Channels.terminalSplit]: {
    request: {
      sourceId: string;
      terminalId: string;
      direction?: 'horizontal' | 'vertical';
      projectId: string;
    };
    response: { terminalId: string };
  };
  [Channels.terminalNewWindow]: {
    request: {
      sourceId: string;
      terminalId: string;
      projectId: string;
      cwd?: string;
      harness?: HarnessTerminalSpec;
    };
    response: { terminalId: string };
  };
  [Channels.muxSessionsList]: {
    /**
     * `presences: true` (the Sessions dialog): also the sessions of each project's presences on hosts other than its
     * own folder's; such a row carries `hostId` and the `scopeId` its destroy and pin are addressed by. Absent: project
     * folder presences only (the hand-off's inventory, keyed by project).
     */
    request: { presences?: boolean } | void;
    /** `unreadProjectIds`: open projects whose inventory could not be read (their rows are absent, not empty). */
    response: { sessions: Array<MuxSessionInfo & { projectId: string; hostId?: string; scopeId?: string }>; unreadProjectIds: string[] };
  };
  [Channels.muxSessionsDestroy]: {
    request: { projectId: string; sessionId: string };
    response: { ok: true };
  };
  [Channels.muxSessionsPin]: {
    request: { projectId: string; sessionId: string; pinned: boolean };
    response: { ok: true };
  };
  [Channels.muxSessionsShutdown]: {
    request: void;
    response: { failedProjectIds: string[]; refusedProjectIds: string[]; stopped: boolean; unreached: boolean };
  };
  [Channels.muxTopologyList]: {
    request: { projectId: string };
    response: MuxTopologySnapshot;
  };
  [Channels.muxTopologySelectWindow]: {
    request: { projectId: string; sessionId: string; windowId: string };
    response: MuxTopologySnapshot;
  };
  [Channels.muxTopologySelectPane]: {
    request: { projectId: string; sessionId: string; windowId: string; paneId: string };
    response: MuxTopologySnapshot;
  };
  [Channels.muxTopologyZoomPane]: {
    request: { projectId: string; sessionId: string; windowId: string; paneId: string | null };
    response: MuxTopologySnapshot;
  };
  [Channels.muxTopologyResizeSplit]: {
    request: {
      projectId: string;
      sessionId: string;
      windowId: string;
      paneId: string;
      ratio: number;
    };
    response: MuxTopologySnapshot;
  };
  [Channels.muxTopologyDestroyWindow]: {
    request: { projectId: string; sessionId: string; windowId: string };
    response: MuxTopologySnapshot;
  };

  [Channels.agentChooseDir]: { request: { defaultPath?: string }; response: { path: string | null } };
  [Channels.agentStart]: {
    request: AgentStartRequest;
    response: AgentStartResult;
  };
  [Channels.agentLaunchProfilesGet]: { request: void; response: LaunchProfileRegistry };
  [Channels.agentLaunchProfilePreview]: {
    request: { projectId: string; hostId?: string; override?: string };
    response: LaunchProfilePreview | null;
  };
  [Channels.agentProfileSignInStart]: { request: { projectId: string; hostId?: string; selection: LaunchProfileSelection; harness?: NamedProfileHarness; mode?: 'terminal' }; response: { id: string } };
  [Channels.agentProfileSignInStatus]: { request: { id: string }; response: ProfileSignInStatus };
  [Channels.agentProfileSignInOpen]: { request: { id: string }; response: void };
  [Channels.agentProfileSignInCancel]: { request: { id: string }; response: void };
  [Channels.agentProfileSignInSubmit]: { request: { id: string; code: string }; response: void };
  [Channels.agentProfileSignInTerminalInput]: { request: { id: string; input: ProfileTerminalInput }; response: void };
  [Channels.agentLaunchProfilesSet]: { request: LaunchProfileConfiguration & { expected: LaunchProfileRegistry }; response: LaunchProfileRegistry };
  [Channels.agentProjectProfileGet]: { request: { projectId: string }; response: { key: string | null } };
  [Channels.agentProjectProfileSet]: { request: { projectId: string; key: string | null; expected: string | null; generation?: string }; response: { key: string | null } };
  [Channels.agentStartChoices]: { request: { projectId: string; harness: HarnessId; hostId?: string; launchProfile?: LaunchProfileSelection }; response: { choices: AgentStartChoices } };
  [Channels.agentConsentCheck]: {
    request: { harness: HarnessId; dir: string };
    response: { consented: boolean; path: string | null };
  };
  [Channels.agentConsentRecord]: {
    request: { harness: HarnessId; dir: string };
    response: { path: string };
  };
  [Channels.agentConsentList]: { request: void; response: { entries: AgentConsentEntry[] } };
  [Channels.agentConsentRemove]: {
    request: { harness: HarnessId; path: string };
    response: { entries: AgentConsentEntry[] };
  };
  [Channels.agentList]: { request: { projectId: string }; response: { hosts: AgentHostInfo[] } };
  [Channels.agentAttach]: { request: AgentPaneRef; response: { ok: true } };
  [Channels.agentRestart]: { request: AgentPaneRef; response: { ok: true } };
  [Channels.agentReload]: { request: AgentPaneRef; response: { resumed: boolean } };
  [Channels.agentClose]: { request: AgentPaneRef & { switchToTerminal?: true }; response: { ok: true } };
  [Channels.agentSend]: { request: AgentPaneRef & { text: string; images?: AgentImage[] }; response: { note?: string } };
  [Channels.agentQueueCancel]: { request: AgentPaneRef & { queueId: string }; response: { text: string; images?: AgentImage[] } };
  [Channels.agentSetSetting]: {
    /** `confirmed`: the user explicitly confirmed a dangerous permission mode (main refuses one without it). */
    request: AgentPaneRef & { setting: string; value: string; confirmed?: boolean };
    response: { note?: string };
  };
  [Channels.agentSetPermissionDefaults]: {
    /** `confirmed`: the user explicitly confirmed each dangerous value that is new (main refuses one without it). */
    request: { permissions: AgentPermissions; confirmed?: boolean };
    response: { settings: AppSettings };
  };
  /** The one-time notice of the converted permission defaults, while it is due in this run (app-wide: names no project). */
  [Channels.agentPermissionDefaultsNotice]: { request: Record<string, never>; response: { notice: PermissionDefaultsNotice | null } };
  [Channels.agentPermissionDefaultsNoticeDismiss]: { request: Record<string, never>; response: { ok: true } };
  [Channels.agentMcp]: { request: AgentPaneRef & { server: string; action: McpAction }; response: { note?: string } };
  [Channels.agentRename]: { request: AgentPaneRef & { name: string }; response: { note?: string } };
  [Channels.agentCompact]: { request: AgentPaneRef; response: { note?: string } };
  [Channels.agentGoal]: {
    /** `objective` only with `set`. */
    request: AgentPaneRef & { action: AgentGoalAction; objective?: string };
    response: { note?: string };
  };
  [Channels.agentEarlierHistory]: { request: AgentPaneRef; response: { note?: string } };
  [Channels.agentSetModel]: { request: AgentPaneRef & { model: string }; response: { note?: string } };
  [Channels.agentQueueSendNow]: { request: AgentPaneRef & { queueId: string }; response: Record<string, never> };
  [Channels.agentQueueSendAllNow]: { request: AgentPaneRef; response: { sent: number } };
  [Channels.agentInterrupt]: { request: AgentPaneRef; response: { note?: string } };
  [Channels.agentApprove]: {
    request: AgentPaneRef & { requestId: string; choiceId: string; message?: string };
    response: { note?: string };
  };
  [Channels.agentAnswer]: {
    request: AgentPaneRef & { requestId: string; answers: Record<string, string[]> };
    response: { note?: string };
  };
  [Channels.agentDecline]: { request: AgentPaneRef & { requestId: string }; response: { note?: string } };
  [Channels.agentAvailability]: { request: { projectId: string; hostId?: string; grok?: boolean }; response: { availability: AgentAvailability } };
  [Channels.agentClaudeSdkInstall]: { request: Record<string, never>; response: { state: ClaudeSdkState } };
  [Channels.agentListSessions]: {
    /** `archived`: only the archived sessions (an older main ignores it). */
    request: { projectId: string; harness: HarnessId; cwd: string; archived?: boolean; hostId?: string; launchProfile?: LaunchProfileSelection };
    response: { sessions: AgentSessionInfo[] };
  };
  [Channels.agentSessionAction]: {
    /** `archived`: the state the list showed. A delete is confirmed by main itself; `cancelled`: the user declined. */
    request: {
      projectId: string;
      harness: HarnessId;
      cwd: string;
      sessionId: string;
      action: AgentSessionAction;
      archived: boolean;
      hostId?: string;
      launchProfile?: LaunchProfileSelection;
    };
    response: { ok: true; cancelled?: true };
  };
  [Channels.agentHarnessStatus]: { request: { projectId: string }; response: ParsedHarnessStatus };
  [Channels.agentSnapshot]: { request: AgentPaneRef; response: { snapshot: AgentSnapshot | null } };
  [Channels.agentPanesReconcile]: { request: { projectId: string }; response: AgentPanesReport };
  [Channels.agentStatusWatch]: { request: { projectId: string }; response: { statuses: AgentStatusEntry[] } };
  [Channels.evtAgent]: { request: void; response: AgentPushEvent };
  [Channels.agentNotifyNeed]: { request: AgentPaneRef & { title: string; body: string }; response: { shown: boolean } };
  [Channels.agentPickImages]: { request: void; response: { images: AgentImage[]; refused: string[] } };
  [Channels.agentFork]: { request: AgentPaneRef & { title?: string }; response: { agentId: string; harness: HarnessId; cwd: string; title: string } };
  [Channels.agentSubagentStop]: { request: AgentPaneRef & { itemId: string }; response: { note?: string } };
  [Channels.agentTaskStop]: { request: AgentPaneRef & { itemId: string }; response: { note?: string } };
  [Channels.agentBackgroundStop]: { request: AgentPaneRef; response: { note?: string } };
  [Channels.agentSendNowWithdraw]: { request: AgentPaneRef & { sendId: string }; response: { note?: string } };
  [Channels.agentShell]: { request: AgentPaneRef & { command: string; excludeFromContext?: boolean; confirmed: true }; response: { note?: string } };
  [Channels.agentChangeDirectory]: { request: AgentPaneRef & { path: string }; response: AgentChangeDirectoryResult };
  [Channels.agentFiles]: { request: AgentPaneRef & { query: string }; response: MentionSearch };
  [Channels.agentRewind]: { request: AgentPaneRef & { point: string }; response: AgentRewindResult };
  [Channels.evtAgentStatus]: { request: void; response: AgentStatusPush };
  [Channels.evtAgentPanes]: { request: void; response: AgentPanesReport };
  [Channels.evtAgentNotifyOpen]: { request: void; response: AgentPaneRef };
  [Channels.attentionList]: { request: void; response: { snapshot: InboxSnapshot } };
  [Channels.attentionDismiss]: { request: { id: string }; response: { dismissed: boolean } };
  [Channels.attentionClearFinished]: { request: { projectId: string | null }; response: { ok: true } };
  [Channels.attentionMarkSeen]: { request: void; response: { ok: true } };
  [Channels.attentionSetVisible]: { request: { projectId: string | null; agentId: string | null }; response: { ok: true } };
  [Channels.evtAttention]: { request: void; response: InboxSnapshot };
  [Channels.evtHostsChanged]: { request: void; response: { at: string } };

  [Channels.evtTerminalData]: { request: void; response: TerminalDataEvent };
  [Channels.evtTerminalExit]: { request: void; response: TerminalExitEvent };
  [Channels.evtWatch]: { request: void; response: WatchPushEvent };
  [Channels.evtStatus]: { request: void; response: StatusEvent };
  [Channels.evtProjectsChanged]: { request: void; response: { at: string } };
  [Channels.evtCallbackOpen]: { request: void; response: CallbackOpenPushEvent };

  [Channels.notesCreate]: {
    request: {
      projectId: string;
      targetKind: ReviewTargetKind;
      targetId: string;
      body: string;
      line?: number | null;
      anchorText?: string | null;
      /** The location the note is about; absent or the project's home: no location is recorded. */
      location?: LocationAddress;
    };
    response: { note: NoteRecord };
  };
  [Channels.notesUpdate]: {
    request: { id: number; body: string };
    response: { note: NoteRecord | null };
  };
  [Channels.notesSetResolved]: {
    request: { id: number; resolved: boolean };
    response: { note: NoteRecord | null };
  };
  [Channels.notesDelete]: { request: { id: number }; response: { ok: true } };
  [Channels.notesList]: {
    /** With `location`: only the project's notes about that location. */
    request: { projectId: string; targetKind?: ReviewTargetKind; targetId?: string; location?: LocationAddress };
    response: { notes: NoteRecord[] };
  };
  [Channels.notesExport]: { request: { projectId: string }; response: { markdown: string } };

  /** The project's sent messages, newest first. */
  [Channels.promptHistoryList]: { request: { projectId: string }; response: { entries: string[] } };
  /** Record a message just sent from the project's message box (ignored when it is not recordable). */
  [Channels.promptHistoryAdd]: { request: { projectId: string; text: string }; response: { ok: true } };
  /** Clear history: one project, or every project named explicitly. */
  [Channels.promptHistoryClear]: { request: { projectId: string } | { all: true }; response: { ok: true } };
  /** "Remember sent messages": whether new messages are kept across restarts. */
  [Channels.promptHistoryRemember]: { request: void; response: { remember: boolean } };
  [Channels.promptHistorySetRemember]: { request: { remember: boolean }; response: { remember: boolean } };
  /** The agent message box's key set (Preferences > Keyboard), kept in the profile's database. */
  [Channels.composerKeySet]: { request: void; response: { keySet: 'readline' | 'system' } };
  [Channels.composerSetKeySet]: {
    request: { keySet: 'readline' | 'system' };
    response: { keySet: 'readline' | 'system' };
  };

  [Channels.settingsGet]: { request: void; response: { settings: AppSettings } };
  [Channels.settingsSet]: {
    request: { patch: Partial<AppSettings> };
    response: { settings: AppSettings };
  };
  [Channels.settingsFonts]: { request: void; response: { fonts: string[] } };
  /** Where the settings file is, for Preferences to show. */
  [Channels.settingsFile]: { request: void; response: { path: string } };
  /** Show the settings file in the system file manager (its folder when the file is not written yet). */
  [Channels.settingsReveal]: { request: void; response: { ok: true } };

  [Channels.evtSettingsChanged]: { request: void; response: AppSettings };

  [Channels.logsGet]: { request: void; response: { entries: LogEntry[] } };
  [Channels.logsAppend]: { request: RendererLogInput; response: void };
  [Channels.logsReadEarlier]: { request: LogsReadEarlierRequest; response: LogsReadEarlierResult };
  [Channels.logsReveal]: { request: void; response: { ok: true } };
  [Channels.logsExport]: { request: { text: string; suggestedName: string }; response: { path: string | null } };
  [Channels.logsTakeFilter]: { request: void; response: { filter: LogsFilter | null } };
  [Channels.evtLog]: { request: void; response: LogEntry };
  [Channels.evtLogsFilter]: { request: void; response: LogsFilter };
  [Channels.windowOpenDiagnostics]: { request: { filter?: LogsFilter } | void; response: { ok: true } };
  [Channels.setupCheck]: { request: void; response: SetupCheckResult };
  [Channels.logsGoTo]: { request: LogsGoTo; response: { ok: boolean } };
  [Channels.evtLogsGoTo]: { request: void; response: LogsGoTo };
  [Channels.userSchemesList]: { request: void; response: UserSchemesState };
  [Channels.userSchemesReload]: { request: void; response: UserSchemesState };
  [Channels.userSchemesOpenFolder]: { request: void; response: { ok: true } };
  [Channels.evtUserSchemes]: { request: void; response: UserSchemesState };

  [Channels.windowsList]: { request: { projectId: string }; response: { windows: AgentWindowInfo[] } };
  [Channels.evtWindowsChanged]: { request: void; response: WindowsChangedEvent };
  [Channels.windowsCreate]: { request: WindowCreateRequest; response: { result: WindowCreateResult } };
  [Channels.windowsListTerminals]: { request: { projectId: string }; response: { windows: TerminalWindowInfo[] } };
  [Channels.windowsForgetTerminal]: { request: { projectId: string; windowId: string }; response: WindowForgetResult };
  [Channels.windowsTerminalFolders]: { request: { projectId: string }; response: { folders: TerminalFolders } };
  [Channels.foldersCheck]: { request: FolderCheckRequest; response: { result: FolderCheckResult } };
  [Channels.foldersList]: { request: FolderListRequest; response: { result: FolderListResult } };
  [Channels.foldersRecent]: { request: { hostId: string }; response: { folders: string[] } };
  [Channels.windowsMove]: { request: WindowMoveRequest; response: { result: WindowMoveResult } };
  [Channels.windowsListOrphans]: { request: void; response: OrphanWindowsList };
  [Channels.windowsAcknowledgeOrphans]: { request: { ids: string[] }; response: OrphanAcknowledgeResult };
  [Channels.windowsForgetOrphan]: { request: { windowId: string }; response: OrphanForgetResult };
  [Channels.projectsCreate]: { request: { label: string }; response: { result: ProjectCreateResult } };
  [Channels.projectsRename]: { request: { projectId: string; label: string }; response: { result: ProjectRenameResult } };
  [Channels.projectsListNameOnly]: { request: void; response: { projects: NameOnlyProjectInfo[] } };
  [Channels.projectsDelete]: {
    request: { projectId: string; disposition: ProjectDeleteDisposition };
    response: { result: ProjectDeleteResult };
  };
  [Channels.projectsMerge]: { request: { from: string; into: string }; response: { result: ProjectDeleteResult } };
  [Channels.navSet]: { request: NavSetRequest; response: { ok: true } };
  [Channels.scopesStatuses]: { request: void; response: { scopes: ScopeStatusEvent[] } };
  [Channels.evtScopeStatus]: { request: void; response: ScopeStatusEvent };
}

export type Request<C extends ChannelName> = IpcContract[C]['request'];
export type Response<C extends ChannelName> = IpcContract[C]['response'];
