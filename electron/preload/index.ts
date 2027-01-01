import { contextBridge, ipcRenderer } from 'electron';
import { Channels } from '@shared/ipc/channels';
import type { ParsedHarnessStatus } from '@shared/agent/harnessStatus';
import type { RendererApi } from '@shared/ipc/api';
import type { AppSettings } from '@shared/settings';
import type { PermissionDefaultsNotice } from '@shared/agent/permissions';
import type { WindowForgetResult } from '@shared/windows';
import { initialSchemeFromArgv } from '@shared/schemes';
import type {
  FileBytesResult,
  MuxSessionInfo,
  MuxTopologySnapshot,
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
      invoke<{ ok: true; unwatched?: boolean }>(Channels.watchHoldPanelLocation, { projectId, location }).then((r) => ({
        unwatched: r.unwatched === true,
      })),
  },

  // Location-addressed reads: the provider channels with `location` instead of `projectId`.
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
      invoke<{ sessions: Array<MuxSessionInfo & { projectId: string; hostId?: string; scopeId?: string }> }>(
        Channels.muxSessionsList,
        { presences: true },
      ).then((r) => r.sessions),
    inventory: () =>
      invoke<{ sessions: Array<MuxSessionInfo & { projectId: string }>; unreadProjectIds: string[] }>(
        Channels.muxSessionsList,
      ),
    destroy: (projectId, sessionId) =>
      invoke<{ ok: true }>(Channels.muxSessionsDestroy, { projectId, sessionId }).then(
        () => undefined,
      ),
    pin: (projectId, sessionId, pinned) =>
      invoke<{ ok: true }>(Channels.muxSessionsPin, { projectId, sessionId, pinned }).then(
        () => undefined,
      ),
    shutdown: () =>
      invoke<{ failedProjectIds: string[]; refusedProjectIds: string[]; stopped: boolean; unreached: boolean }>(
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

  promptHistory: {
    list: (projectId) => invoke<{ entries: string[] }>(Channels.promptHistoryList, { projectId }).then((r) => r.entries),
    add: (projectId, text) => invoke<{ ok: true }>(Channels.promptHistoryAdd, { projectId, text }).then(() => undefined),
    clear: (target) => invoke<{ ok: true }>(Channels.promptHistoryClear, target).then(() => undefined),
    remember: () => invoke<{ remember: boolean }>(Channels.promptHistoryRemember).then((r) => r.remember),
    setRemember: (remember) =>
      invoke<{ remember: boolean }>(Channels.promptHistorySetRemember, { remember }).then((r) => r.remember),
  },

  composer: {
    keySet: () => invoke<{ keySet: 'readline' | 'system' }>(Channels.composerKeySet).then((r) => r.keySet),
    setKeySet: (keySet) =>
      invoke<{ keySet: 'readline' | 'system' }>(Channels.composerSetKeySet, { keySet }).then((r) => r.keySet),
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

  agent: {
    launchProfiles: () => invoke<never>(Channels.agentLaunchProfilesGet),
    previewLaunchProfile: (projectId, hostId, override) =>
      invoke<never>(Channels.agentLaunchProfilePreview, { projectId, hostId, override }),
    startProfileSignIn: (projectId, hostId, selection, harness, mode) =>
      invoke<{ id: string }>(Channels.agentProfileSignInStart, { projectId, hostId, selection, harness, ...(mode ? { mode } : {}) }).then(({ id }) => id),
    profileSignInStatus: (id) => invoke<never>(Channels.agentProfileSignInStatus, { id }),
    openProfileSignInPage: (id) => invoke<void>(Channels.agentProfileSignInOpen, { id }),
    cancelProfileSignIn: (id) => invoke<void>(Channels.agentProfileSignInCancel, { id }),
    submitProfileSignInCode: (id, code) => invoke<void>(Channels.agentProfileSignInSubmit, { id, code }),
    sendProfileTerminalInput: (id, input) => invoke<void>(Channels.agentProfileSignInTerminalInput, { id, input }),
    setLaunchProfiles: (config, expected) => invoke<never>(Channels.agentLaunchProfilesSet, { ...config, expected }),
    projectLaunchProfile: (projectId) =>
      invoke<{ key: string | null }>(Channels.agentProjectProfileGet, { projectId }).then(({ key }) => key),
    setProjectLaunchProfile: (projectId, key, expected, generation) =>
      invoke<{ key: string | null }>(Channels.agentProjectProfileSet, { projectId, key, expected, generation }).then((result) => result.key),
    chooseDir: (defaultPath) =>
      invoke<{ path: string | null }>(Channels.agentChooseDir, { defaultPath }).then((r) => r.path),
    // A host is sent only when one is named: a call for the project folder's host is sent exactly as before.
    availability: (projectId, hostId, grok) =>
      invoke<{ availability: never }>(Channels.agentAvailability, {
        projectId,
        ...(hostId ? { hostId } : {}),
        ...(grok ? { grok } : {}),
      }).then((r) => r.availability),
    installClaudeSdk: () => invoke<{ state: never }>(Channels.agentClaudeSdkInstall, {}).then((r) => r.state),
    harnessStatus: (projectId, hostId) =>
      invoke<ParsedHarnessStatus>(Channels.agentHarnessStatus, { projectId, ...(hostId ? { hostId } : {}) }),
    listSessions: (projectId, harness, cwd, opts) =>
      invoke<{ sessions: never }>(Channels.agentListSessions, {
        projectId,
        harness,
        cwd,
        ...(opts?.archived ? { archived: true } : {}),
        ...(opts?.hostId ? { hostId: opts.hostId } : {}),
        ...(opts?.launchProfile ? { launchProfile: opts.launchProfile } : {}),
      }).then((r) => r.sessions),
    sessionAction: (req) =>
      invoke<{ ok: true; cancelled?: true }>(Channels.agentSessionAction, req).then((r) => ({ cancelled: r.cancelled === true })),
    start: (req) => invoke<{ agentId: string }>(Channels.agentStart, req).then((r) => r.agentId),
    startSession: (req) => invoke<never>(Channels.agentStart, req),
    startChoices: (projectId, harness, hostId, launchProfile) =>
      invoke<{ choices: never }>(Channels.agentStartChoices, { projectId, harness, ...(hostId ? { hostId } : {}), ...(launchProfile ? { launchProfile } : {}) }).then((r) => r.choices),
    consentCheck: (harness, dir, projectId, hostId) =>
      invoke<{ consented: boolean; path: string | null }>(Channels.agentConsentCheck, {
        harness,
        dir,
        projectId,
        ...(hostId ? { hostId } : {}),
      }),
    consentRecord: (harness, dir, projectId, hostId) =>
      invoke<{ path: string }>(Channels.agentConsentRecord, { harness, dir, projectId, ...(hostId ? { hostId } : {}) }).then((r) => r.path),
    consentList: () => invoke<{ entries: never }>(Channels.agentConsentList).then((r) => r.entries),
    consentRemove: (harness, path) =>
      invoke<{ entries: never }>(Channels.agentConsentRemove, { harness, path }).then((r) => r.entries),
    list: (projectId, hostId) =>
      invoke<{ hosts: never }>(Channels.agentList, { projectId, ...(hostId ? { hostId } : {}) }).then((r) => r.hosts),
    attach: (ref) => invoke<{ ok: true }>(Channels.agentAttach, ref).then(() => undefined),
    restart: (ref) => invoke<{ ok: true }>(Channels.agentRestart, ref).then(() => undefined),
    reload: (ref) => invoke<{ resumed: boolean }>(Channels.agentReload, ref),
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
    permissionDefaultsNotice: () =>
      invoke<{ notice: PermissionDefaultsNotice | null }>(Channels.agentPermissionDefaultsNotice, {}).then((r) => r.notice),
    dismissPermissionDefaultsNotice: () => invoke<{ ok: true }>(Channels.agentPermissionDefaultsNoticeDismiss, {}).then(() => undefined),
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
    statusWatch: (projectId, hostId) =>
      invoke<{ statuses: never }>(Channels.agentStatusWatch, { projectId, ...(hostId ? { hostId } : {}) }).then((r) => r.statuses),
    reconcilePanes: (projectId) => invoke<never>(Channels.agentPanesReconcile, { projectId }),
    notifyNeed: (ref, text) =>
      invoke<{ shown: boolean }>(Channels.agentNotifyNeed, { ...ref, ...text }).then((r) => r.shown),
    pickImages: () => invoke<{ images: never; refused: string[] }>(Channels.agentPickImages),
    takeBackQueued: (ref, queueId) =>
      invoke<{ text: string; images?: never }>(Channels.agentQueueCancel, { ...ref, queueId }).then((r) => ({ text: r.text, images: r.images ?? [] })),
    fork: (ref, title) => invoke<{ agentId: string; harness: never; cwd: string; title: string }>(Channels.agentFork, { ...ref, ...(title ? { title } : {}) }),
    stopSubagent: (ref, itemId) => invoke<{ note?: string }>(Channels.agentSubagentStop, { ...ref, itemId }).then(() => undefined),
    stopTask: (ref, itemId) => invoke<{ note?: string }>(Channels.agentTaskStop, { ...ref, itemId }).then(() => undefined),
    stopBackground: (ref) => invoke<{ note?: string }>(Channels.agentBackgroundStop, ref).then(() => undefined),
    withdrawSendNow: (ref, sendId) =>
      invoke<{ note?: string }>(Channels.agentSendNowWithdraw, { ...ref, sendId }).then(() => undefined),
    shell: (ref, command, opts) =>
      invoke<{ note?: string }>(Channels.agentShell, {
        ...ref,
        command,
        ...(opts.excludeFromContext === true ? { excludeFromContext: true } : {}),
        ...(opts.confirmed === true ? { confirmed: true } : {}),
      }).then(() => undefined),
    changeDirectory: (ref, path) => invoke<never>(Channels.agentChangeDirectory, { ...ref, path }),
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
    terminalFolders: (projectId) =>
      invoke<{ folders: never }>(Channels.windowsTerminalFolders, { projectId }).then((r) => r.folders),
    listTerminals: (projectId) =>
      invoke<{ windows: never }>(Channels.windowsListTerminals, { projectId }).then((r) => r.windows),
    forgetTerminal: (projectId, windowId) =>
      invoke<WindowForgetResult>(Channels.windowsForgetTerminal, { projectId, windowId }),
    move: (req) => invoke<{ result: never }>(Channels.windowsMove, req).then((r) => r.result),
    listOrphans: () => invoke<never>(Channels.windowsListOrphans),
    acknowledgeOrphans: (ids) => invoke<never>(Channels.windowsAcknowledgeOrphans, { ids }),
    forgetOrphan: (windowId) => invoke<never>(Channels.windowsForgetOrphan, { windowId }),
    createProject: (label) => invoke<{ result: never }>(Channels.projectsCreate, { label }).then((r) => r.result),
    renameProject: (projectId, label) =>
      invoke<{ result: never }>(Channels.projectsRename, { projectId, label }).then((r) => r.result),
    listNameOnlyProjects: () =>
      invoke<{ projects: never }>(Channels.projectsListNameOnly).then((r) => r.projects),
    deleteProject: (projectId, disposition) =>
      invoke<{ result: never }>(Channels.projectsDelete, { projectId, disposition }).then((r) => r.result),
    mergeProjects: (from, into) => invoke<{ result: never }>(Channels.projectsMerge, { from, into }).then((r) => r.result),
  },

  folders: {
    check: (req) => invoke<{ result: never }>(Channels.foldersCheck, req).then((r) => r.result),
    list: (req) => invoke<{ result: never }>(Channels.foldersList, req).then((r) => r.result),
    recent: (hostId) => invoke<{ folders: string[] }>(Channels.foldersRecent, { hostId }).then((r) => r.folders),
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
