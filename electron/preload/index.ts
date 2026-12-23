import { contextBridge, ipcRenderer } from 'electron';
import { Channels } from '@shared/ipc/channels';
import type { ParsedHarnessStatus } from '@shared/agent/harnessStatus';
import type { RendererApi } from '@shared/ipc/api';
import type { AppSettings } from '@shared/settings';
import type { WindowForgetResult } from '@shared/windows';
import { initialSchemeFromArgv } from '@shared/schemes';
import type {
  FileBytesResult,
  MuxSessionInfo,
  MuxTopologySnapshot,
  TerminalPaneState,
  HarnessTerminalInfo,
  HarnessTerminalSupport,
  TerminalScrollbackLine,
} from '@shared/providers/types';

const invoke = <T>(channel: string, payload?: unknown): Promise<T> =>
  ipcRenderer.invoke(channel, payload) as Promise<T>;

function on<T>(channel: string, handler: (e: T) => void): () => void {
  const listener = (_e: unknown, payload: unknown) => handler(payload as T);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

// Main names the scheme in force on the window's command line (additionalArguments), so the page paints in it
// before the settings arrive.
const initialScheme = initialSchemeFromArgv(process.argv);

const api: RendererApi = {
  ping: () => invoke(Channels.appPing),
  homeDir: () => invoke<{ home: string }>(Channels.appHomeDir).then((r) => r.home),

  projects: {
    list: () => invoke<{ projects: never }>(Channels.projectsList).then((r) => r.projects),
    add: (input) => invoke<{ project: never }>(Channels.projectsAdd, input).then((r) => r.project),
    remove: (id) => invoke<{ ok: true }>(Channels.projectsRemove, { id }).then(() => undefined),
    update: (id, patch) =>
      invoke<{ project: never }>(Channels.projectsUpdate, { id, patch }).then((r) => r.project),
    openDialog: () =>
      invoke<{ path: string | null }>(Channels.projectsOpenDialog).then((r) => r.path),
    activate: (id) => invoke<{ ok: true }>(Channels.projectsActivate, { id }).then(() => undefined),
    getActive: () => invoke<{ id: string | null }>(Channels.projectsGetActive).then((r) => r.id),
    reorder: (ids) => invoke<{ ok: true }>(Channels.projectsReorder, { ids }).then(() => undefined),
    setRunCommand: (id, command) =>
      invoke<{ ok: true }>(Channels.projectsSetRunCommand, { id, command }).then(() => undefined),
    disconnect: (id) =>
      invoke<{ ok: true }>(Channels.projectsDisconnect, { id }).then(() => undefined),
    reconnect: (id) =>
      invoke<{ ok: true }>(Channels.projectsReconnect, { id }).then(() => undefined),
    connect: (id) => invoke<{ ok: true }>(Channels.projectsConnect, { id }).then(() => undefined),
    setPanelLocation: (id, panel) =>
      invoke<{ panel: never }>(Channels.projectsSetPanelLocation, { id, panel }).then((r) => r.panel),
  },

  hosts: {
    list: () => invoke<{ hosts: never }>(Channels.hostsList).then((r) => r.hosts),
    connect: (hostId) => invoke<{ result: never }>(Channels.hostsConnect, { hostId }).then((r) => r.result),
    disconnect: (hostId) => invoke<{ result: never }>(Channels.hostsDisconnect, { hostId }).then((r) => r.result),
    rename: (hostId, name) => invoke<{ host: never }>(Channels.hostsRename, { hostId, name }).then((r) => r.host),
    add: (name, address) => invoke<{ host: never }>(Channels.hostsAdd, { name, address }).then((r) => r.host),
    previewEdit: (hostId, address) =>
      invoke<{ preview: never }>(Channels.hostsPreviewEdit, { hostId, address }).then((r) => r.preview),
    edit: (hostId, address, confirm) =>
      invoke<{ result: never }>(Channels.hostsEdit, { hostId, address, confirm }).then((r) => r.result),
    remove: (hostId, address) => invoke(Channels.hostsRemove, { hostId, address }).then(() => undefined),
  },

  // Every read names its project (no ambient form; main refuses a request without one).
  provider: {
    listWorktrees: (projectId) =>
      invoke<{ worktrees: never }>(Channels.providerListWorktrees, { projectId }).then(
        (r) => r.worktrees,
      ),
    getChangeset: (worktreePath, baseline, projectId) =>
      invoke<{ changeset: never }>(Channels.providerGetChangeset, {
        worktreePath,
        baseline,
        projectId,
      }).then((r) => r.changeset),
    getFileDiff: (worktreePath, filePath, baseline, projectId) =>
      invoke<{ patch: string }>(Channels.providerGetFileDiff, {
        worktreePath,
        filePath,
        baseline,
        projectId,
      }).then((r) => r.patch),
    getDiffBundle: (worktreePath, filePath, baseline, projectId) =>
      invoke<{ bundle: never }>(Channels.providerGetDiffBundle, {
        worktreePath,
        filePath,
        baseline,
        projectId,
      }).then((r) => r.bundle),
    readFile: (path, opts, projectId) =>
      invoke<{ file: never }>(Channels.providerReadFile, { path, opts, projectId }).then(
        (r) => r.file,
      ),
    readFileBytes: (path, opts, projectId) =>
      invoke<{ bytes: FileBytesResult }>(Channels.providerReadFileBytes, {
        path,
        opts,
        projectId,
      }).then((r) => r.bytes),
    stat: (path, projectId) =>
      invoke<{ stat: never }>(Channels.providerStat, { path, projectId }).then((r) => r.stat),
    listDir: (dirPath, worktreePath, projectId) =>
      invoke<{ entries: never }>(Channels.providerListDir, {
        dirPath,
        worktreePath,
        projectId,
      }).then((r) => r.entries),
    resolvePath: (input, opts, projectId) =>
      invoke<{ resolved: never }>(Channels.providerResolvePath, {
        input,
        base: opts?.base,
        projectId,
      }).then((r) => r.resolved),
    detectBeads: (projectId, base) =>
      invoke<{ hasBeads: boolean }>(Channels.providerDetectBeads, { projectId, base }).then(
        (r) => r.hasBeads,
      ),
    getTaskGraph: (projectId, base) =>
      invoke<{ graph: never }>(Channels.providerGetTaskGraph, { projectId, base }).then((r) => r.graph),
    getTask: (issueId, projectId, base) =>
      invoke<{ issue: never }>(Channels.providerGetTask, { issueId, projectId, base }).then(
        (r) => r.issue,
      ),
    beadsClose: (issueId, reason, projectId, base) =>
      invoke<{ ok: true }>(Channels.providerBeadsClose, { issueId, reason, projectId, base }).then(
        () => undefined,
      ),
    beadsReopen: (issueId, projectId, base) =>
      invoke<{ ok: true }>(Channels.providerBeadsReopen, { issueId, projectId, base }).then(
        () => undefined,
      ),
    beadsComment: (issueId, message, projectId, base) =>
      invoke<{ ok: true }>(Channels.providerBeadsComment, { issueId, message, projectId, base }).then(
        () => undefined,
      ),
    beadsCreate: (input, projectId, base) =>
      invoke<{ issueId: string | null }>(Channels.providerBeadsCreate, { input, projectId, base }).then(
        (r) => r.issueId,
      ),
    beadsListComments: (issueId, projectId, base) =>
      invoke<{ comments: never }>(Channels.providerBeadsListComments, { issueId, projectId, base }).then(
        (r) => r.comments,
      ),
    getStatuses: () =>
      invoke<{ statuses: never }>(Channels.providerGetStatuses).then((r) => r.statuses),
    resolveBranchPoint: (worktreePath, projectId) =>
      invoke<{ branchPoint: never }>(Channels.providerResolveBranchPoint, {
        worktreePath,
        projectId,
      }).then((r) => r.branchPoint),
  },

  files: {
    saveAs: (path, opts) =>
      invoke<{ savedPath: string | null }>(Channels.filesSaveAs, { path, ...opts }).then(
        (r) => r.savedPath,
      ),
  },

  watch: {
    setActiveWorktree: (projectId, worktreePath) =>
      invoke<{ ok: true }>(Channels.watchSetActiveWorktree, { projectId, worktreePath }).then(
        () => undefined,
      ),
    setActiveWorktreeAt: (location, worktreePath) =>
      invoke<{ ok: true }>(Channels.watchSetActiveWorktree, { location, worktreePath }).then(() => undefined),
    holdPanelLocation: (projectId, location) =>
      invoke<{ ok: true }>(Channels.watchHoldPanelLocation, { projectId, location }).then(() => undefined),
  },

  // Location-addressed reads (step 4, P4.2): the provider channels with `location` instead of `projectId`.
  location: {
    listWorktrees: (location) =>
      invoke<{ worktrees: never }>(Channels.providerListWorktrees, { location }).then((r) => r.worktrees),
    getChangeset: (location, worktreePath, baseline) =>
      invoke<{ changeset: never }>(Channels.providerGetChangeset, { location, worktreePath, baseline }).then(
        (r) => r.changeset,
      ),
    getFileDiff: (location, worktreePath, filePath, baseline) =>
      invoke<{ patch: string }>(Channels.providerGetFileDiff, { location, worktreePath, filePath, baseline }).then(
        (r) => r.patch,
      ),
    getDiffBundle: (location, worktreePath, filePath, baseline) =>
      invoke<{ bundle: never }>(Channels.providerGetDiffBundle, { location, worktreePath, filePath, baseline }).then(
        (r) => r.bundle,
      ),
    readFile: (location, path, opts) =>
      invoke<{ file: never }>(Channels.providerReadFile, { location, path, opts }).then((r) => r.file),
    readFileBytes: (location, path, opts) =>
      invoke<{ bytes: FileBytesResult }>(Channels.providerReadFileBytes, { location, path, opts }).then(
        (r) => r.bytes,
      ),
    stat: (location, path) =>
      invoke<{ stat: never }>(Channels.providerStat, { location, path }).then((r) => r.stat),
    listDir: (location, dirPath, worktreePath) =>
      invoke<{ entries: never }>(Channels.providerListDir, { location, dirPath, worktreePath }).then((r) => r.entries),
    resolvePath: (location, input, opts) =>
      invoke<{ resolved: never }>(Channels.providerResolvePath, { location, input, base: opts?.base }).then(
        (r) => r.resolved,
      ),
    detectBeads: (location, base) =>
      invoke<{ hasBeads: boolean }>(Channels.providerDetectBeads, { location, base }).then((r) => r.hasBeads),
    getTaskGraph: (location, base) =>
      invoke<{ graph: never }>(Channels.providerGetTaskGraph, { location, base }).then((r) => r.graph),
    getTask: (location, issueId, base) =>
      invoke<{ issue: never }>(Channels.providerGetTask, { location, issueId, base }).then((r) => r.issue),
    beadsClose: (location, issueId, reason, base) =>
      invoke<{ ok: true }>(Channels.providerBeadsClose, { location, issueId, reason, base }).then(() => undefined),
    beadsReopen: (location, issueId, base) =>
      invoke<{ ok: true }>(Channels.providerBeadsReopen, { location, issueId, base }).then(() => undefined),
    beadsComment: (location, issueId, message, base) =>
      invoke<{ ok: true }>(Channels.providerBeadsComment, { location, issueId, message, base }).then(() => undefined),
    beadsCreate: (location, input, base) =>
      invoke<{ issueId: string | null }>(Channels.providerBeadsCreate, { location, input, base }).then(
        (r) => r.issueId,
      ),
    beadsListComments: (location, issueId, base) =>
      invoke<{ comments: never }>(Channels.providerBeadsListComments, { location, issueId, base }).then(
        (r) => r.comments,
      ),
    resolveBranchPoint: (location, worktreePath) =>
      invoke<{ branchPoint: never }>(Channels.providerResolveBranchPoint, { location, worktreePath }).then(
        (r) => r.branchPoint,
      ),
    saveAs: (location, path, opts) =>
      invoke<{ savedPath: string | null }>(Channels.filesSaveAs, { location, path, ...opts }).then((r) => r.savedPath),
  },

  terminal: {
    open: (opts, projectId) =>
      invoke<{ terminalId: string }>(Channels.terminalOpen, { opts, projectId }).then(
        (r) => r.terminalId,
      ),
    split: (sourceId, terminalId, direction, projectId) =>
      invoke<{ terminalId: string }>(Channels.terminalSplit, {
        sourceId,
        terminalId,
        direction,
        projectId,
      }).then((r) => r.terminalId),
    newWindow: (sourceId, terminalId, projectId, cwd, harness) =>
      invoke<{ terminalId: string }>(Channels.terminalNewWindow, {
        sourceId,
        terminalId,
        projectId,
        ...(cwd ? { cwd } : {}),
        ...(harness ? { harness } : {}),
      }).then((r) => r.terminalId),
    harnessSupport: (projectId) =>
      invoke<{ support: HarnessTerminalSupport }>(Channels.terminalHarnessSupport, { projectId }).then(
        (r) => r.support,
      ),
    harnessInfo: (terminalId, projectId) =>
      invoke<{ info: HarnessTerminalInfo | null }>(Channels.terminalHarnessInfo, { terminalId, projectId }).then(
        (r) => r.info,
      ),
    harnessResume: (terminalId, projectId) =>
      invoke<{ ok: true }>(Channels.terminalHarnessResume, { terminalId, projectId }).then(() => undefined),
    write: (terminalId, data, kind, projectId) =>
      invoke<{ ok: true }>(Channels.terminalWrite, { terminalId, data, kind, projectId }).then(
        () => undefined,
      ),
    resize: (terminalId, cols, rows, projectId) =>
      invoke<{ ok: true }>(Channels.terminalResize, { terminalId, cols, rows, projectId }).then(
        () => undefined,
      ),
    paneState: (terminalId, projectId) =>
      invoke<{ state: TerminalPaneState | null }>(Channels.terminalPaneState, { terminalId, projectId }).then(
        (r) => r.state,
      ),
    setBroadcast: (terminalId, enabled, projectId) =>
      invoke<{ ok: true }>(Channels.terminalBroadcast, { terminalId, enabled, projectId }).then(
        () => undefined,
      ),
    setBroadcastScope: (terminalId, scope, projectId) =>
      invoke<{ ok: true }>(Channels.terminalBroadcastScope, { terminalId, scope, projectId }).then(
        () => undefined,
      ),
    scrollback: (terminalId, before, count, projectId) =>
      invoke<{ lines: TerminalScrollbackLine[] }>(Channels.terminalScrollback, {
        terminalId,
        before,
        count,
        projectId,
      }).then((r) => r.lines),
    close: (terminalId, kill, projectId) =>
      invoke<{ ok: true }>(Channels.terminalClose, { terminalId, kill, projectId }).then(
        () => undefined,
      ),
    list: (projectId) =>
      invoke<{ keys: string[] }>(Channels.terminalList, { projectId }).then((r) => r.keys),
  },

  muxSessions: {
    list: () =>
      invoke<{ sessions: Array<MuxSessionInfo & { projectId: string }> }>(
        Channels.muxSessionsList,
      ).then((r) => r.sessions),
    destroy: (projectId, sessionId) =>
      invoke<{ ok: true }>(Channels.muxSessionsDestroy, { projectId, sessionId }).then(
        () => undefined,
      ),
    pin: (projectId, sessionId, pinned) =>
      invoke<{ ok: true }>(Channels.muxSessionsPin, { projectId, sessionId, pinned }).then(
        () => undefined,
      ),
    shutdown: () =>
      invoke<{ failedProjectIds: string[]; stopped: boolean; unreached: boolean }>(
        Channels.muxSessionsShutdown,
      ),
    topology: (projectId) =>
      invoke<MuxTopologySnapshot>(Channels.muxTopologyList, { projectId }),
    selectWindow: (projectId, sessionId, windowId) =>
      invoke<MuxTopologySnapshot>(Channels.muxTopologySelectWindow, {
        projectId,
        sessionId,
        windowId,
      }),
    selectPane: (projectId, sessionId, windowId, paneId) =>
      invoke<MuxTopologySnapshot>(Channels.muxTopologySelectPane, {
        projectId,
        sessionId,
        windowId,
        paneId,
      }),
    zoomPane: (projectId, sessionId, windowId, paneId) =>
      invoke<MuxTopologySnapshot>(Channels.muxTopologyZoomPane, {
        projectId,
        sessionId,
        windowId,
        paneId,
      }),
    resizeSplit: (projectId, sessionId, windowId, paneId, ratio) =>
      invoke<MuxTopologySnapshot>(Channels.muxTopologyResizeSplit, {
        projectId,
        sessionId,
        windowId,
        paneId,
        ratio,
      }),
    destroyWindow: (projectId, sessionId, windowId) =>
      invoke<MuxTopologySnapshot>(Channels.muxTopologyDestroyWindow, {
        projectId,
        sessionId,
        windowId,
      }),
  },

  tmuxControl: {
    open: (opts, projectId) =>
      invoke<{ sessionName: string }>(Channels.tmuxControlOpen, {
        ...(opts ?? {}),
        projectId,
      }).then((r) => r.sessionName),
    close: (kill, projectId) =>
      invoke<{ ok: true }>(Channels.tmuxControlClose, { kill, projectId }).then(() => undefined),
    command: (args, projectId) =>
      invoke<{ reply: never }>(Channels.tmuxControlCommand, { args, projectId }).then(
        (r) => r.reply,
      ),
    // The one tmux call main resolves against the project on screen (a single-shot user action): it names no
    // project and says so, so a missing projectId on `command` is refused rather than read as "on screen".
    commandOnScreen: (args) =>
      invoke<{ reply: never }>(Channels.tmuxControlCommand, { args, onScreen: true }).then((r) => r.reply),
    input: (paneId, hex, projectId) =>
      invoke<{ ok: true }>(Channels.tmuxControlInput, { paneId, hex, projectId }).then(
        () => undefined,
      ),
    resize: (cols, rows, projectId) =>
      invoke<{ ok: true }>(Channels.tmuxControlResize, { cols, rows, projectId }).then(
        () => undefined,
      ),
    capturePane: (paneId, startLine, projectId) =>
      invoke<{ lines: string[] }>(Channels.tmuxControlCapturePane, {
        paneId,
        startLine,
        projectId,
      }).then((r) => r.lines),
  },

  notes: {
    create: (input) => invoke<{ note: never }>(Channels.notesCreate, input).then((r) => r.note),
    update: (id, body) =>
      invoke<{ note: never }>(Channels.notesUpdate, { id, body }).then((r) => r.note),
    setResolved: (id, resolved) =>
      invoke<{ note: never }>(Channels.notesSetResolved, { id, resolved }).then((r) => r.note),
    remove: (id) => invoke<{ ok: true }>(Channels.notesDelete, { id }).then(() => undefined),
    list: (projectId, filter) =>
      invoke<{ notes: never }>(Channels.notesList, { projectId, ...filter }).then((r) => r.notes),
    exportMarkdown: (projectId) =>
      invoke<{ markdown: string }>(Channels.notesExport, { projectId }).then((r) => r.markdown),
  },

  settings: {
    get: () => invoke<{ settings: never }>(Channels.settingsGet).then((r) => r.settings),
    set: (patch) =>
      invoke<{ settings: never }>(Channels.settingsSet, { patch }).then((r) => r.settings),
    listFonts: () => invoke<{ fonts: string[] }>(Channels.settingsFonts).then((r) => r.fonts),
    filePath: () => invoke<{ path: string }>(Channels.settingsFile).then((r) => r.path),
    reveal: () => invoke<{ ok: true }>(Channels.settingsReveal).then(() => undefined),
    ...(initialScheme ? { initialScheme } : {}),
  },

  sessions: {
    list: () => invoke<{ sessions: never }>(Channels.sessionsList).then((r) => r.sessions),
    kill: (name) => invoke<{ ok: true }>(Channels.sessionsKill, { name }).then(() => undefined),
    killDetached: () =>
      invoke<{ killed: string[] }>(Channels.sessionsKillDetached).then((r) => r.killed),
  },

  agent: {
    chooseDir: (defaultPath) =>
      invoke<{ path: string | null }>(Channels.agentChooseDir, { defaultPath }).then((r) => r.path),
    availability: (projectId) =>
      invoke<{ availability: never }>(Channels.agentAvailability, { projectId }).then((r) => r.availability),
    harnessStatus: (projectId) => invoke<ParsedHarnessStatus>(Channels.agentHarnessStatus, { projectId }),
    listSessions: (projectId, harness, cwd, opts) =>
      invoke<{ sessions: never }>(Channels.agentListSessions, {
        projectId,
        harness,
        cwd,
        ...(opts?.archived ? { archived: true } : {}),
      }).then((r) => r.sessions),
    sessionAction: (req) =>
      invoke<{ ok: true; cancelled?: true }>(Channels.agentSessionAction, req).then((r) => ({ cancelled: r.cancelled === true })),
    start: (req) => invoke<{ agentId: string }>(Channels.agentStart, req).then((r) => r.agentId),
    consentCheck: (harness, dir, projectId) =>
      invoke<{ consented: boolean; path: string | null }>(Channels.agentConsentCheck, { harness, dir, projectId }),
    consentRecord: (harness, dir, projectId) =>
      invoke<{ path: string }>(Channels.agentConsentRecord, { harness, dir, projectId }).then((r) => r.path),
    consentList: () => invoke<{ entries: never }>(Channels.agentConsentList).then((r) => r.entries),
    consentRemove: (harness, path) =>
      invoke<{ entries: never }>(Channels.agentConsentRemove, { harness, path }).then((r) => r.entries),
    list: (projectId) => invoke<{ hosts: never }>(Channels.agentList, { projectId }).then((r) => r.hosts),
    attach: (ref) => invoke<{ ok: true }>(Channels.agentAttach, ref).then(() => undefined),
    restart: (ref) => invoke<{ ok: true }>(Channels.agentRestart, ref).then(() => undefined),
    close: (ref) => invoke<{ ok: true }>(Channels.agentClose, ref).then(() => undefined),
    send: (ref, text, images) => invoke<{ note?: string }>(Channels.agentSend, { ...ref, text, ...(images?.length ? { images } : {}) }).then((r) => r.note),
    setSetting: (ref, setting, value, confirmed) =>
      invoke<{ note?: string }>(Channels.agentSetSetting, { ...ref, setting, value, ...(confirmed === true ? { confirmed: true } : {}) }).then(
        () => undefined,
      ),
    setPermissionDefaults: (permissions, confirmed) =>
      invoke<{ settings: AppSettings }>(Channels.agentSetPermissionDefaults, { permissions, ...(confirmed === true ? { confirmed: true } : {}) }).then(
        (r) => r.settings,
      ),
    cancelQueued: (ref, queueId) => invoke<{ text: string }>(Channels.agentQueueCancel, { ...ref, queueId }).then((r) => r.text),
    mcpAction: (ref, server, action) => invoke<{ note?: string }>(Channels.agentMcp, { ...ref, server, action }).then(() => undefined),
    rename: (ref, name) => invoke<{ note?: string }>(Channels.agentRename, { ...ref, name }).then(() => undefined),
    compact: (ref, instructions) =>
      invoke<{ note?: string }>(Channels.agentCompact, { ...ref, ...(instructions ? { instructions } : {}) }).then(() => undefined),
    goal: (ref, action, objective) =>
      invoke<{ note?: string }>(Channels.agentGoal, { ...ref, action, ...(action === 'set' ? { objective } : {}) }).then((r) => r.note),
    earlierHistory: (ref) => invoke<{ note?: string }>(Channels.agentEarlierHistory, ref).then(() => undefined),
    setModel: (ref, model) => invoke<{ note?: string }>(Channels.agentSetModel, { ...ref, model }).then(() => undefined),
    sendQueuedNow: (ref, queueId) => invoke<Record<string, never>>(Channels.agentQueueSendNow, { ...ref, queueId }).then(() => undefined),
    sendAllQueuedNow: (ref) => invoke<{ sent: number }>(Channels.agentQueueSendAllNow, ref).then((r) => ({ sent: r.sent })),
    interrupt: (ref) => invoke<{ note?: string }>(Channels.agentInterrupt, ref).then(() => undefined),
    approve: (ref, requestId, choiceId, message) =>
      invoke<{ note?: string }>(Channels.agentApprove, { ...ref, requestId, choiceId, message }).then(() => undefined),
    answer: (ref, requestId, answers) =>
      invoke<{ note?: string }>(Channels.agentAnswer, { ...ref, requestId, answers }).then(() => undefined),
    decline: (ref, requestId) =>
      invoke<{ note?: string }>(Channels.agentDecline, { ...ref, requestId }).then(() => undefined),
    snapshot: (ref) => invoke<{ snapshot: never }>(Channels.agentSnapshot, ref).then((r) => r.snapshot),
    statusWatch: (projectId) =>
      invoke<{ statuses: never }>(Channels.agentStatusWatch, { projectId }).then((r) => r.statuses),
    reconcilePanes: (projectId) => invoke<never>(Channels.agentPanesReconcile, { projectId }),
    notifyNeed: (ref, text) =>
      invoke<{ shown: boolean }>(Channels.agentNotifyNeed, { ...ref, ...text }).then((r) => r.shown),
    pickImages: () => invoke<{ images: never; refused: string[] }>(Channels.agentPickImages),
    takeBackQueued: (ref, queueId) =>
      invoke<{ text: string; images?: never }>(Channels.agentQueueCancel, { ...ref, queueId }).then((r) => ({ text: r.text, images: r.images ?? [] })),
    fork: (ref, title) => invoke<{ agentId: string; harness: never; cwd: string; title: string }>(Channels.agentFork, { ...ref, ...(title ? { title } : {}) }),
    stopSubagent: (ref, itemId) => invoke<{ note?: string }>(Channels.agentSubagentStop, { ...ref, itemId }).then(() => undefined),
    shell: (ref, command, opts) =>
      invoke<{ note?: string }>(Channels.agentShell, {
        ...ref,
        command,
        ...(opts.excludeFromContext === true ? { excludeFromContext: true } : {}),
        ...(opts.confirmed === true ? { confirmed: true } : {}),
      }).then(() => undefined),
    searchFiles: (ref, query) => invoke<never>(Channels.agentFiles, { ...ref, query }),
    rewind: (ref, point) => invoke<never>(Channels.agentRewind, { ...ref, point }),
  },

  attention: {
    list: () => invoke<{ snapshot: never }>(Channels.attentionList).then((r) => r.snapshot),
    dismiss: (id) => invoke<{ dismissed: boolean }>(Channels.attentionDismiss, { id }).then((r) => r.dismissed),
    clearFinished: (projectId) =>
      invoke<{ ok: true }>(Channels.attentionClearFinished, { projectId }).then(() => undefined),
    markSeen: () => invoke<{ ok: true }>(Channels.attentionMarkSeen).then(() => undefined),
    setVisible: (projectId, agentId) =>
      invoke<{ ok: true }>(Channels.attentionSetVisible, { projectId, agentId }).then(() => undefined),
  },

  logs: {
    get: () => invoke<{ entries: never }>(Channels.logsGet).then((r) => r.entries),
    append: (entry) => invoke<void>(Channels.logsAppend, entry),
    readEarlier: (req) => invoke<never>(Channels.logsReadEarlier, req),
    reveal: () => invoke<{ ok: true }>(Channels.logsReveal).then(() => undefined),
    export: (text, suggestedName) =>
      invoke<{ path: string | null }>(Channels.logsExport, { text, suggestedName }).then((r) => r.path),
    takeFilter: () => invoke<{ filter: never }>(Channels.logsTakeFilter).then((r) => r.filter),
    goTo: (target) => invoke<{ ok: boolean }>(Channels.logsGoTo, target).then((r) => r.ok),
  },

  userSchemes: {
    list: () => invoke<never>(Channels.userSchemesList),
    reload: () => invoke<never>(Channels.userSchemesReload),
    openFolder: () => invoke<{ ok: true }>(Channels.userSchemesOpenFolder).then(() => undefined),
  },

  openDiagnostics: (filter) =>
    invoke<{ ok: true }>(Channels.windowOpenDiagnostics, filter ? { filter } : undefined).then(() => undefined),

  setup: {
    check: () => invoke<never>(Channels.setupCheck),
  },

  events: {
    onSettingsChanged: (h) => on(Channels.evtSettingsChanged, h),
    onTerminalData: (h) => on(Channels.evtTerminalData, h),
    onTerminalExit: (h) => on(Channels.evtTerminalExit, h),
    onTmux: (h) => on(Channels.evtTmux, h),
    onWatch: (h) => on(Channels.evtWatch, h),
    onStatus: (h) => on(Channels.evtStatus, h),
    onProjectsChanged: (h) => on(Channels.evtProjectsChanged, h),
    onCallbackOpen: (h) => on(Channels.evtCallbackOpen, h),
    onLog: (h) => on(Channels.evtLog, h),
    onLogsFilter: (h) => on(Channels.evtLogsFilter, h),
    onLogsGoTo: (h) => on(Channels.evtLogsGoTo, h),
    onUserSchemes: (h) => on(Channels.evtUserSchemes, h),
    onAgent: (h) => on(Channels.evtAgent, h),
    onAgentStatus: (h) => on(Channels.evtAgentStatus, h),
    onAgentPanes: (h) => on(Channels.evtAgentPanes, h),
    onAgentNotifyOpen: (h) => on(Channels.evtAgentNotifyOpen, h),
    onAttention: (h) => on(Channels.evtAttention, h),
    onHostsChanged: (h) => on(Channels.evtHostsChanged, h),
  },

  windows: {
    list: (projectId) => invoke<{ windows: never }>(Channels.windowsList, { projectId }).then((r) => r.windows),
    onChanged: (h) => on(Channels.evtWindowsChanged, h),
    create: (req) => invoke<{ result: never }>(Channels.windowsCreate, req).then((r) => r.result),
    listTerminals: (projectId) =>
      invoke<{ windows: never }>(Channels.windowsListTerminals, { projectId }).then((r) => r.windows),
    forgetTerminal: (projectId, windowId) =>
      invoke<WindowForgetResult>(Channels.windowsForgetTerminal, { projectId, windowId }),
    move: (req) => invoke<{ result: never }>(Channels.windowsMove, req).then((r) => r.result),
    listOrphans: () => invoke<never>(Channels.windowsListOrphans),
    acknowledgeOrphans: (ids) => invoke<never>(Channels.windowsAcknowledgeOrphans, { ids }),
    forgetOrphan: (windowId) => invoke<never>(Channels.windowsForgetOrphan, { windowId }),
    createProject: (label) => invoke<{ result: never }>(Channels.projectsCreate, { label }).then((r) => r.result),
    listNameOnlyProjects: () =>
      invoke<{ projects: never }>(Channels.projectsListNameOnly).then((r) => r.projects),
    deleteProject: (projectId, disposition) =>
      invoke<{ result: never }>(Channels.projectsDelete, { projectId, disposition }).then((r) => r.result),
    mergeProjects: (from, into) => invoke<{ result: never }>(Channels.projectsMerge, { from, into }).then((r) => r.result),
  },

  nav: {
    set: (req) => invoke<{ ok: true }>(Channels.navSet, req).then(() => undefined),
  },

  scopes: {
    statuses: () => invoke<{ scopes: never }>(Channels.scopesStatuses).then((r) => r.scopes),
    onStatus: (h) => on(Channels.evtScopeStatus, h),
  },
};

contextBridge.exposeInMainWorld('api', api);
