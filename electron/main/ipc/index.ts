/**
 * Provider IPC bridge. Registers typed handlers that route renderer calls to
 * the WorkspaceProvider of the project, scope or location each call names (via
 * SessionManager and the LocationService) and the SQLite project store, and
 * forwards provider push events (terminal/watch/status) to the renderer. Every
 * call is explicitly addressed (`./addressing.ts`); the one ambient resolution
 * is `activeProvider()`, for an on-screen tmux command. Inputs are validated at
 * this boundary; errors surface as rejected invocations.
 */
import { homedir } from 'node:os';
import { BrowserWindow, dialog, ipcMain, Notification } from 'electron';
import { Channels } from '@shared/ipc/channels';
import type { BeadsCreateInput, ProjectInfo } from '@shared/ipc/channels';
import type {
  ConnectionStatus,
  FileReadOptions,
  TerminalWriteKind,
  WorkspaceProvider,
} from '../providers/types';
import { callbackBroker, localCallbackEnvironment, sessionManager } from '../providers';
import { ScopeNotAProjectError } from '../providers/sessionManager';
import type { TerminalRecorder } from '../windows/terminalRecords';
import { describeScopeId, isHomeScopeId, parseTerminalScopeId } from '@shared/hostProject/scope';
import { forwardCallbackOpens } from '../callback/rendererForward';
import { runSetupCheck } from '../setupCheck';
import { diffCache, locationCacheId } from '../providers/diffCache';
import { NO_LOCATIONS, type LocationService } from '../locations/service';
import { LocationReadUnsupportedError } from '../locations/errors';
import {
  adoptPanelLocations,
  markNewProjectFollows,
  setProjectPanelLocation,
  withPanelInfo,
  type PanelLocationDeps,
} from '../locations/panelLocations';
import { parseLocation } from '../locations/service';
import { locationKey, parseLocationKey } from '@shared/hostProject/keys';
import { sameLocation } from '@shared/hostProject/panelLocation';
import { getNoteLocationOn, listNotesAtLocationOn, setNoteLocationOn } from '../store/noteLocations';
import type { LocationReads } from '../locations/types';
import {
  addProject,
  getProject,
  listProjects,
  removeProject,
  reorderProjects,
  setActiveProjectId,
  setProjectRunCommand,
  getActiveProjectId,
  touchProject,
  relabelRemoteProjects,
  updateProject,
} from '../store/projects';
import type { NoteRecord, ReviewTargetKind } from '@shared/ipc/channels';
import { createNote, deleteNote, exportNotesMarkdown, listNotes, setNoteResolved, updateNote } from '../store/notes';
import type { AppSettings } from '@shared/settings';
import { configPath, loadSettings, onSettingsSaved, revealSettingsFile, saveSettings } from '../config';
import { applyTerminalBackendChange } from '../providers/terminalBackendChange';
import { activeOrRestore } from '../providers/activeRestore';
import { listSystemFonts } from '../fonts';
import { killCockpitSession, killDetachedCockpitSessions, listCockpitSessions } from '../sessions';
import type { LocalTmuxControlManager } from '../providers/local/tmuxControl';
import { createLocalControlManager } from '../providers/local/controlManager';
import { RemoteProvider } from '../providers/remote';
import { shutdownMuxDaemons } from '../providers/remote/muxConnection';
import {
  refreshClientPauseAfter,
  tmuxAtLeast,
  tmuxVersionQuery,
  toWireNotification,
} from '@shared/tmux';
import { logger, getBuffer, record, subscribe } from '../logger';
import { createRendererLogIntake } from '../rendererLog';
import { activeLogFilePath, readEarlierEntries } from '../logFiles';
import { checkExportSize, safeExportName, writeExport } from '../logsExport';
import { projectLogScope } from '../logScope';
import { normalizeLogsGoTo, type LogsFilter } from '@shared/logs';
import {
  agentManager,
  agentPanes,
  agentRestorer,
  agentHeldSessions,
  agentTerminalCaveats,
  agentTerminalSessions,
  attentionLedger,
  consentScopeOf,
  setAgentPanesPublisher,
  setAttentionWindowFocus,
  listHarnessSessions,
  localSessionAction,
  probeHarnesses,
  piLevelFor,
} from '../agent';
import { registerAttentionIpc } from '../agent/attentionIpc';
import { destroyMuxSessionChecked, destroyMuxWindowChecked } from '../agent/muxPanes';
import { registerAgentIpc } from '../agent/ipc';
import { createNeedNotifier, forgetOnEnd } from '../agent/notify';
import { withoutConsent } from '../agent/consent';
import { guardHarnessSpec, resumeHarnessGuarded } from './harnessTerminal';
import { requireAddress } from './addressing';

type WinGetter = () => BrowserWindow | null;
/** The Logs window (electron/main/logsWindow.ts): open it, optionally filtered, and hand it its filter once. */
export interface LogsWindowPort {
  open(filter?: unknown): void;
  take(): LogsFilter | null;
}

/**
 * The project active in main RIGHT NOW. The ONE ambient resolution left (step 4, P4.7): it is called only by
 * `onScreenControl`, for a tmux control command the renderer sends with `onScreen: true` (a single-shot user action
 * on the terminal on screen: a chord, a tab or pane click, a separator drag). Every other call names its project,
 * scope or location (`./addressing.ts`). An ESLint rule bans the name outside this file.
 */
function activeProvider(): WorkspaceProvider {
  const p = sessionManager.getActive();
  if (!p) throw new Error('no active project');
  return p;
}

/**
 * Structured "the addressed session no longer exists" error. Thrown by
 * providerFor() when an explicit projectId has no live session (e.g. it
 * disconnected/was removed between the renderer issuing a read and main
 * handling it). Carries a `kind` discriminant that survives the IPC boundary
 * (electron serializes own-enumerable props), so panelDataSync can treat it as
 * a transient clear-to-disconnected rather than a hard panel error.
 */
export class SessionGoneError extends Error {
  readonly kind = 'session-gone' as const;
  readonly projectId: string;
  constructor(projectId: string) {
    super(`session gone: ${describeScopeId(projectId)}`);
    this.name = 'SessionGoneError';
    this.projectId = projectId;
  }
}

/**
 * Resolve the provider of a project-addressed call: that project's live home session (throwing SessionGoneError if
 * it is gone). There is no ambient form; a request without a project is refused before this (`requireAddress`).
 */
function providerFor(projectId: string): WorkspaceProvider {
  // A terminal scope of another host (P4.5) is not a project: only the terminal and mux channels take one
  // (`terminalProviderFor`), so no read, tmux control call or agent call can reach an attachment by it.
  if (!isHomeScopeId(projectId)) throw new ScopeNotAProjectError(projectId);
  const p = sessionManager.get(projectId);
  if (!p) throw new SessionGoneError(projectId);
  return p;
}

/**
 * Resolve the provider of a TERMINAL or MUX call (step 4, P4.5): `scopeId` is a terminal scope id, i.e. a project id
 * (its home session, exactly as `providerFor`) or `projectId NUL hostId` (the project's attachment to another host).
 * There is no ambient form (P4.7).
 */
function terminalProviderFor(scopeId: string): WorkspaceProvider {
  const p = sessionManager.get(scopeId);
  if (!p) throw new SessionGoneError(scopeId);
  return p;
}

/**
 * The scope a live provider is keyed by in the terminal caches and events: its project id at its home, the scope id
 * of an attachment. A session manager that knows no scopes (an older seam) keys every provider by its project.
 */
function scopeOfProvider(provider: WorkspaceProvider): string | undefined {
  const manager: { scopeOf?: (p: WorkspaceProvider) => string | undefined } = sessionManager;
  return manager.scopeOf?.(provider);
}
function scopeKeyOf(provider: WorkspaceProvider): string {
  return scopeOfProvider(provider) ?? provider.projectId;
}

/**
 * A harness (agent) terminal runs only at a project's home (P4.5): its consent, permission record and remembered
 * session are the home's. An attachment to another host refuses one before anything spawns.
 */
function refuseHarnessOffHome(provider: WorkspaceProvider, harness: unknown): void {
  if (harness === undefined || harness === null) return;
  const scope = scopeOfProvider(provider);
  if (scope !== undefined && !isHomeScopeId(scope))
    throw new Error('agent-other-host: an agent runs only on its project\'s own host');
}

/**
 * A project id read from a project call (`projects:*`): a terminal scope of another host is refused
 * (`ScopeNotAProjectError`), so no project action (disconnect, reconnect, remove, edit) can reach an attachment.
 */
function requireProjectId(value: unknown, name: string): string {
  const id = requireString(value, name);
  if (!isHomeScopeId(id)) throw new ScopeNotAProjectError(id);
  return id;
}

/** The project of a scope id (a home scope id is the project id). */
function projectOfScope(id: string): string {
  return parseTerminalScopeId(id)?.projectId ?? id;
}

/**
 * Wait for a LOCAL session's pending callback-socket bind. Every terminal and
 * control-mode attach injects the socket path as it stands when it is created,
 * and this IPC layer addresses the provider directly (`providerFor`), not through
 * `SessionManager.open()`; `connected` reaches the renderer before the bind
 * completes. Without the wait an attach could carry no socket, and the
 * server-wide `update-environment` entries would then strip the values its session
 * already held. A remote session has nothing to wait for. Delays no status event.
 */
function callbackReadyFor(provider: WorkspaceProvider): Promise<void> {
  return provider.kind === 'local'
    ? sessionManager.callbackReady(provider.projectId)
    : Promise.resolve();
}

/**
 * The location service (step 4, P4.2): which `{hostId, root}` main serves and how.
 * Wired by `registerIpc`; until then (and in suites that do not wire one) every
 * location-addressed call is refused.
 */
let locationService: LocationService = NO_LOCATIONS;
/** Panel locations (step 4, P4.3); null (tests that do not wire the store) leaves projects without panel info. */
let panelDeps: PanelLocationDeps | null = null;

/** A project's home location (P4.3), or null (no record, no panel deps, or a spec main cannot key). */
function homeOfProject(projectId: string): ReturnType<PanelLocationDeps['homeOf']> | null {
  const spec = getProject(projectId)?.connection;
  if (!spec || !panelDeps) return null;
  try {
    return panelDeps.homeOf(spec);
  } catch {
    return null;
  }
}

/**
 * The read surface a provider read names: its `location` (`{hostId, root}`,
 * refused unless a record main owns names it on that host, and one of
 * `projectId`'s when both are given) or else its project's home provider. A
 * request naming neither is refused (`AddressRequiredError`): no read resolves
 * through the active project (P4.7).
 */
function readsFor(req: { projectId?: string; location?: unknown } | undefined, channel: string): LocationReads {
  if (req?.location !== undefined && req.location !== null) {
    return locationService.target(req.location, req.projectId).reads;
  }
  return providerFor(requireAddress(req?.projectId, channel));
}

function requireString(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.length === 0) throw new Error(`invalid ${name}`);
  return v;
}

/** An optional absolute directory a beads call works in (the active worktree or an agent tab's directory). */
function optionalBase(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || !(v.startsWith('/') || /^[A-Za-z]:[\\/]/.test(v))) throw new Error('invalid base');
  return v;
}

function optionalTerminalWriteKind(v: unknown): TerminalWriteKind | undefined {
  if (v === undefined) return undefined;
  if (v === 'input' || v === 'reply') return v;
  throw new Error('invalid terminal write kind');
}

/**
 * Opt-in tmux flow control: query the server version and, on tmux >= 3.2, enable
 * pause-mode (`refresh-client -fpause-after`). Works on both transports via the
 * control stream. Best-effort and version-gated so it is a safe no-op on older
 * tmux and never blocks/breaks open(). Gated by the `tmuxPauseMode` setting at
 * the call site. NOTE: the resume-on-focus + re-seed loop for a paused pane is
 * not yet wired in the renderer — enabling this is experimental until verified.
 */
async function maybeEnablePauseMode(
  mgr: { command(args: string): Promise<{ error: boolean; lines: string[] }> },
  projectId: string,
): Promise<void> {
  try {
    const reply = await mgr.command(tmuxVersionQuery());
    const version = reply.lines[0]?.trim() ?? null;
    if (!tmuxAtLeast(version, '3.2')) {
      logger.info(
        `tmux pause-mode skipped for ${projectId}: version ${version ?? 'unknown'} < 3.2`,
        'tmux-control',
      );
      return;
    }
    await mgr.command(refreshClientPauseAfter());
    logger.info(`tmux pause-mode enabled for ${projectId} (tmux ${version})`, 'tmux-control');
  } catch (e) {
    logger.error(
      `tmux pause-mode enable failed for ${projectId}: ${e instanceof Error ? e.message : String(e)}`,
      'tmux-control',
    );
  }
}

/** Closes the OS notifications still showing (the app is quitting). Idempotent; a no-op before `registerIpc`. */
let disposeNeedNotifier: (() => void) | null = null;
let disposeSettingsFeed: (() => void) | null = null;
export function disposeIpcResources(): void {
  disposeNeedNotifier?.();
  disposeNeedNotifier = null;
  disposeSettingsFeed?.();
  disposeSettingsFeed = null;
}

export function registerIpc(
  getWindow: WinGetter,
  logsWindow: LogsWindowPort,
  locations: LocationService = NO_LOCATIONS,
  panels: PanelLocationDeps | null = null,
  terminalRecorder: TerminalRecorder | null = null,
): void {
  locationService = locations;
  panelDeps = panels;
  // Adopt every project with no stored panel location once, at start (P4.3): pinned to its home unless "Follow
  // terminal cwd" is on. A project an older build adds later is adopted on the next listing (`withPanelInfo`).
  if (panelDeps) {
    try {
      adoptPanelLocations(
        panelDeps.db(),
        listProjects().map((p) => p.id),
        panelDeps.followTerminalCwd(),
      );
    } catch (err) {
      logger.warn(`panel locations: adoption failed: ${err instanceof Error ? err.message : String(err)}`, 'locations');
    }
  }
  // One-time idempotent relabel: fix remote project labels persisted before the
  // name-first fix (e15eaa0). Runs at IPC registration (once per app launch)
  // so the renderer always sees name-first labels from the first projectsList.
  relabelRemoteProjects();

  // Broadcast to ALL open BrowserWindows so the diagnostics pop-out receives
  // push events (evtLog, etc.) alongside the main window.
  const broadcast = (channel: string, payload: unknown): void => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
        win.webContents.send(channel, payload);
      }
    }
  };

  // sendToMainWindow() is for channels that should only go to the main window
  // (status, terminal data, watch, callback open, etc.); it reports whether a live
  // window received the push. Log events use broadcast().
  const sendToMainWindow = (channel: string, payload: unknown): boolean => {
    const win = getWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return false;
    win.webContents.send(channel, payload);
    return true;
  };
  const send = (channel: string, payload: unknown): void => {
    sendToMainWindow(channel, payload);
  };
  // Keyed by (projectId, terminalId): the renderer terminal id (`t1`/`run`) is
  // not unique across projects, so keying by id alone let a second project's
  // open overwrite and leak the first project's data/exit disposers.
  const termDisposers = new Map<string, Array<() => void>>();
  const termKey = (projectId: string, terminalId: string): string => `${projectId} ${terminalId}`;
  // The renderer polls the topology; a mux that cannot start fails every read. Log each distinct failure once per
  // scope (until a read succeeds) so the terminal's "Show in Logs" finds it without flooding the log. A read that
  // fails while the scope is not connected is the link, not the mux: the renderer shows the offline state for it,
  // so it is not logged.
  const muxTopologyFailure = new Map<string, string>();

  const notifyProjects = (): void => {
    send(Channels.evtProjectsChanged, { at: new Date().toISOString() });
    // The inbox names the projects it does not cover: a project added, removed or renamed changes that.
    attentionLedger.refresh();
  };

  // Forward provider status changes to the renderer. Wired into the
  // SessionManager so subscription happens at provider creation, BEFORE
  // connect() — the previous wire-after-connect ordering dropped the first
  // 'connected' transition into the void, leaving the UI stuck on the
  // 'disconnected' fallback. The manager owns subscription lifecycle (replace
  // on reconnect, dispose on close/failed connect) so there are no leaks.
  sessionManager.setStatusListener((projectId, status) => {
    // An attachment of a project to another host (P4.5) has its own channel: `evt:status` stays the project's own
    // status (its home session), so the renderer's session store and panel data never see a scope id. An
    // attachment holds no agent session, attention or panel data, so nothing below applies to it.
    const scope = parseTerminalScopeId(projectId);
    if (scope && scope.hostId !== null) {
      send(Channels.evtScopeStatus, { scopeId: projectId, projectId: scope.projectId, hostId: scope.hostId, status });
      return;
    }
    // Harness panels (experimental): a disconnect only detaches; the session hosts keep running.
    if (status.state === 'disconnected' || status.state === 'failed') {
      agentManager.detachProject(projectId);
      agentPanes.forgetProject(projectId);
      agentRestorer.forgetProject(projectId);
      // What its sessions need is no longer known; the inbox names the project as not covered instead.
      attentionLedger.dropNeeds(projectId);
    }
    send(Channels.evtStatus, { projectId, status });
    // Covered or not follows the project's status.
    attentionLedger.refresh();
  });

  // Forward each live session's watch events to the renderer, tagged with the
  // originating projectId. Main owns one watch per live session over its
  // lifecycle (started on connect, stopped on disconnect/close); the renderer no
  // longer drives watch.subscribe — the watchSubscribe/Unsubscribe IPC channels
  // were removed. The renderer hub routes these by (projectId, category).
  // `worktreePath` is present only for a batch from the EXTRA active-external-
  // worktree watch (SessionManager.setActiveWorktree, local_repo_explorer-g1je)
  // — absent for the primary watch's events, exactly as before this tag existed.
  // `hostId`/`root` name the location the batch was watched at (step 4, P4.2):
  // one location held by several projects sends one tagged event per project.
  sessionManager.setWatchListener((projectId, event, worktreePath, location) => {
    // Precise diff-bundle invalidation: drop changed paths (or clear the project
    // on a git-state/baseline change) BEFORE the renderer reacts and re-reads.
    diffCache.onWatch(projectId, event.paths, worktreePath);
    if (location) diffCache.onWatch(locationCacheId(location), event.paths, worktreePath);
    send(Channels.evtWatch, {
      projectId,
      ...(location ? { hostId: location.hostId, root: location.root } : {}),
      worktreePath,
      event,
    });
  });

  // A terminal's `cockpit open` (CallbackBroker, after path classification) goes
  // to the MAIN window only, tagged with the project whose socket carried it. The
  // renderer records the tab in that project's slice and reveals the Content panel
  // only for the active project; main never switches projects for it.
  forwardCallbackOpens(callbackBroker, (payload) =>
    sendToMainWindow(Channels.evtCallbackOpen, payload),
  );

  // The optional OS notification for a new agent need (agentNotify; off by default).
  const needNotifier = createNeedNotifier({
    isSupported: () => Notification.isSupported(),
    create: (options) => {
      const n = new Notification(options);
      return {
        show: () => n.show(),
        close: () => n.close(),
        on: (event, listener) => {
          if (event === 'click') n.on('click', () => listener());
          else n.on('close', () => listener());
        },
      };
    },
    getWindow,
    enabled: () => loadSettings().agentNotify === true,
    sendOpen: (ref) => {
      send(Channels.evtAgentNotifyOpen, ref);
    },
  });
  // What a project still shows is closed with its session's eviction (disconnect, removal), below; an ended
  // or closed tab drops its own through the status feed; the quit closes the rest (`disposeIpcResources`).
  disposeNeedNotifier = () => needNotifier.dispose();

  // IPC cache cleanup on provider eviction (D2/FR5).
  // When a provider is evicted (disconnect/reconnect/close/failed-connect), the
  // stale tmuxControl, tmuxDisposers, and termDisposers entries for that project
  // are disposed and removed. This ensures a reconnected provider always wires
  // fresh notification subscriptions in activeControl() — the old has(pid) guard
  // was the root cause of D2: after reconnect the stale disposer prevented the
  // new manager from ever being wired to the renderer.
  sessionManager.onEviction((projectId) => {
    // An attachment to another host (P4.5): only its terminal subscriptions and topology state go; it has no tmux
    // control session, diff cache, agent session or attention of its own (they are the home session's).
    if (!isHomeScopeId(projectId)) {
      for (const [key, disposers] of [...termDisposers.entries()]) {
        if (key.startsWith(`${projectId} `)) {
          disposers.forEach((d) => d());
          termDisposers.delete(key);
        }
      }
      muxTopologyFailure.delete(projectId);
      logger.info(`IPC cache evicted for ${projectId.replace('\0', ' on host ')}`, 'ipc-eviction');
      return;
    }
    // Dispose and remove the tmux notification forwarder for this project.
    const offTmux = tmuxDisposers.get(projectId);
    if (offTmux) {
      offTmux();
      tmuxDisposers.delete(projectId);
    }
    // Drop the control manager reference (local or remote).
    if (tmuxControl.has(projectId)) {
      tmuxControl.get(projectId)!.close();
      tmuxControl.delete(projectId);
    }
    // Drop the remote wired-instance marker so a reconnect's fresh manager
    // instance is never compared against a now-defunct one.
    remoteControlWired.delete(projectId);
    // Dispose and remove all terminal data/exit subscriptions for this project.
    for (const [key, disposers] of [...termDisposers.entries()]) {
      if (key.startsWith(`${projectId} `)) {
        disposers.forEach((d) => d());
        termDisposers.delete(key);
      }
    }
    // Drop this project's cached diff bundles (a reconnect re-reads fresh).
    diffCache.evictProject(projectId);
    // Harness panels (experimental): same symmetric teardown as the status edge above.
    agentManager.detachProject(projectId);
    agentPanes.forgetProject(projectId);
    agentRestorer.forgetProject(projectId);
    needNotifier.forgetProject(projectId);
    attentionLedger.dropNeeds(projectId);
    logger.info(`IPC cache evicted for project ${projectId}`, 'ipc-eviction');
  });

  // ---- Harness panels (experimental) ----
  const consentStore = { load: loadSettings, save: saveSettings };
  setAgentPanesPublisher((report) => send(Channels.evtAgentPanes, report));
  registerAgentIpc({
    manager: agentManager,
    panes: agentPanes,
    getWindow,
    send: (push) => send(Channels.evtAgent, push),
    sendStatus: forgetOnEnd(needNotifier, (push) => {
      // The attention inbox reads the same feed, in main, before the renderer sees it.
      attentionLedger.apply(push);
      send(Channels.evtAgentStatus, push);
    }),
    probe: probeHarnesses,
    consentStore,
    listSessions: listHarnessSessions,
    sessionAction: localSessionAction,
    assertLiveProject: (projectId) => {
      providerFor(projectId);
    },
    isRemote: (projectId) => providerFor(projectId).kind === 'remote',
    consentScope: consentScopeOf,
    isConnected: (projectId) => sessionManager.statusOf(projectId)?.state === 'connected',
    notifier: needNotifier,
    restorer: agentRestorer,
    heldSessions: agentHeldSessions,
    terminalSessions: agentTerminalSessions,
    terminalCaveats: agentTerminalCaveats,
  });

  // ---- Attention inbox ----
  setAttentionWindowFocus(() => {
    const win = getWindow();
    return !!win && !win.isDestroyed() && win.isFocused();
  });
  registerAttentionIpc({ ledger: attentionLedger, send: (snapshot) => send(Channels.evtAttention, snapshot) });

  // ---- Logs ----
  ipcMain.handle(Channels.logsGet, () => ({ entries: getBuffer() }));
  // Broadcast new log entries to ALL BrowserWindows so both the main window
  // and the Logs window receive live entries.
  subscribe((entry) => broadcast(Channels.evtLog, entry));
  // A renderer's own entries join the stream: bounded, redacted, rate-limited per window (rendererLog.ts).
  const rendererLogs = createRendererLogIntake(record);
  // A closed window's limiter is dropped with it (ids are not reused, but the map would only grow).
  const watchedSenders = new WeakSet<object>();
  ipcMain.handle(Channels.logsAppend, (e, raw: unknown) => {
    const sender = e?.sender;
    const id = sender?.id ?? -1;
    if (sender && !watchedSenders.has(sender) && typeof sender.once === 'function') {
      watchedSenders.add(sender);
      sender.once('destroyed', () => rendererLogs.forget(id));
    }
    rendererLogs.accept(id, raw);
  });
  ipcMain.handle(Channels.logsReadEarlier, (_e, req: { before?: { ts: string; skip: number }; limit?: number }) => {
    const before =
      req?.before && typeof req.before.ts === 'string'
        ? { ts: req.before.ts, skip: Number(req.before.skip) || 0 }
        : undefined;
    return readEarlierEntries({ ...(before ? { before } : {}), limit: Number(req?.limit) || 1000 });
  });
  // First run: a PATH lookup of the fixed tool list; nothing is run or installed.
  ipcMain.handle(Channels.setupCheck, () => runSetupCheck());
  ipcMain.handle(Channels.logsReveal, async () => {
    const path = activeLogFilePath();
    if (!path) throw new Error('the log file is not set up');
    await revealSettingsFile(path);
    return { ok: true as const };
  });
  ipcMain.handle(Channels.logsExport, async (e, req: { text?: unknown; suggestedName?: unknown }) => {
    const text = typeof req?.text === 'string' ? req.text : '';
    checkExportSize(text); // refused before the user is asked where to save it
    const defaultPath = safeExportName(req?.suggestedName);
    const win = BrowserWindow.fromWebContents(e.sender) ?? getWindow();
    const res = win ? await dialog.showSaveDialog(win, { defaultPath }) : await dialog.showSaveDialog({ defaultPath });
    if (res.canceled || !res.filePath) return { path: null };
    // Temp file renamed into place: a failed write leaves no partial file and keeps an existing one intact.
    await writeExport(res.filePath, text);
    return { path: res.filePath };
  });
  ipcMain.handle(Channels.logsTakeFilter, () => ({ filter: logsWindow.take() }));
  // "Go to window" / "Open Hosts" from the Logs view: checked, forwarded to the main window only, which finds the
  // project and tab itself (it does nothing for a project or tab it does not have), and brought to the front.
  ipcMain.handle(Channels.logsGoTo, (_e, raw: unknown) => {
    const target = normalizeLogsGoTo(raw);
    if (!target) throw new Error('invalid go-to request');
    const win = getWindow();
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return { ok: false };
    win.webContents.send(Channels.evtLogsGoTo, target);
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
    return { ok: true };
  });

  // ---- Logs window ----
  ipcMain.handle(Channels.windowOpenDiagnostics, (_e, req?: { filter?: unknown }) => {
    logsWindow.open(req?.filter);
    return { ok: true as const };
  });

  ipcMain.handle(Channels.appPing, () => ({ ok: true as const, at: new Date().toISOString() }));
  // This machine's home directory: the renderer's half of the directory floor for local projects.
  ipcMain.handle(Channels.appHomeDir, () => ({ home: homedir() }));

  // ---- Projects ----
  ipcMain.handle(Channels.projectsList, () => {
    const projects = listProjects() as ProjectInfo[];
    return { projects: panelDeps ? withPanelInfo(projects, panelDeps) : projects };
  });
  ipcMain.handle(Channels.projectsAdd, (_e, req: { label: string; connection: never }) => {
    const project = addProject({
      label: requireString(req?.label, 'label'),
      connection: req.connection,
    });
    // A project this build adds follows the active window (P4.3, plan Q6).
    if (panelDeps) {
      try {
        markNewProjectFollows(panelDeps.db(), project.id);
      } catch (err) {
        logger.warn(`panel locations: new project not marked: ${err instanceof Error ? err.message : String(err)}`, 'locations');
      }
    }
    notifyProjects();
    return { project: project as ProjectInfo };
  });
  ipcMain.handle(Channels.projectsRemove, async (_e, req: { id: string }) => {
    const id = requireProjectId(req?.id, 'id');
    if (sessionManager.get(id)) await sessionManager.close(id);
    // Its attachments to other hosts go with it (P4.5); its window records stay, as every removed project's do.
    await sessionManager.closeAttachments(id);
    removeProject(id);
    attentionLedger.removeProject(id);
    notifyProjects();
    return { ok: true as const };
  });
  ipcMain.handle(
    Channels.projectsUpdate,
    async (_e, req: { id: string; patch: { label?: string; connection?: never } }) => {
      const id = requireProjectId(req?.id, 'id');
      // Drop the cached provider so reactivation creates a fresh one with the
      // new connection spec — do not silently reconnect to a changed host.
      if (sessionManager.get(id)) await sessionManager.close(id);
      // A new address can move the home onto a host an attachment holds: rebuild them from the records.
      if (req?.patch?.connection !== undefined) await sessionManager.closeAttachments(id);
      const project = updateProject(id, req?.patch ?? {});
      notifyProjects();
      return { project: project as ProjectInfo };
    },
  );
  ipcMain.handle(Channels.projectsOpenDialog, async () => {
    const win = getWindow();
    const res = win
      ? await dialog.showOpenDialog(win, { properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ properties: ['openDirectory'] });
    return { path: res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]! };
  });
  ipcMain.handle(Channels.projectsActivate, async (_e, req: { id: string }) => {
    const id = requireProjectId(req?.id, 'id');
    try {
      await sessionManager.activate(id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Provide phase context for typed remote connect errors.
      const phase = (err as { phase?: string }).phase;
      logger.error(
        phase
          ? `projectsActivate: connect failed at phase=${phase}: ${msg}`
          : `projectsActivate: connect failed: ${msg}`,
        { context: 'ipc', event: 'connection.connect.failed', scope: projectLogScope(id), ...(phase ? { fields: { phase } } : {}) },
      );
      throw err;
    }
    // Status forwarding is wired in SessionManager.setStatusListener.
    touchProject(id);
    // Refresh the runtime idle clock so focusing a session resets aging-out.
    sessionManager.touch(id);
    notifyProjects();
    return { ok: true as const };
  });
  // Navigation (step 4, P4.5): the project is the active one at once and its home and its recorded windows' hosts
  // connect in the background. Nothing here waits for a host: a host that is down is that host's status, and a
  // switch never fails for it.
  ipcMain.handle(Channels.navSet, (_e, req: { projectId?: unknown; windowId?: unknown } | undefined) => {
    const id = requireProjectId(req?.projectId, 'projectId');
    if (!getProject(id)) throw new Error(`unknown project: ${id}`);
    if (req?.windowId !== undefined && (typeof req.windowId !== 'string' || req.windowId.length > 1024))
      throw new Error('invalid windowId');
    void sessionManager.navigate(id).then(
      () => {
        touchProject(id);
        sessionManager.touch(id);
        notifyProjects();
      },
      (err: unknown) =>
        logger.warn(`nav: ${id} did not connect: ${err instanceof Error ? err.message : String(err)}`, {
          context: 'ipc',
          event: 'connection.connect.failed',
          scope: projectLogScope(id),
        }),
    );
    if (terminalRecorder && loadSettings().terminalBackend === 'cockpit-mux') {
      const home = sessionManager.homeLocationOf(id);
      const byHost = new Map<string, string>();
      for (const r of terminalRecorder.records(id)) {
        // A record the user closed (`closed_at`) is no tab: it never makes a host connect.
        if (r.closedAt !== null) continue;
        if (r.hostId !== home?.hostId && !byHost.has(r.hostId)) byHost.set(r.hostId, r.directory);
      }
      for (const [hostId, directory] of byHost) {
        void sessionManager.attach(id, hostId, directory).catch((err: unknown) =>
          logger.warn(`nav: ${id} on host ${hostId} did not connect: ${err instanceof Error ? err.message : String(err)}`, {
            context: 'ipc',
            event: 'connection.connect.failed',
            scope: projectLogScope(id),
          }),
        );
      }
    }
    return { ok: true as const };
  });
  // The live attachments to other hosts and their status (the renderer's first read; `evt:scope-status` follows).
  ipcMain.handle(Channels.scopesStatuses, () => ({
    scopes: sessionManager.listScopes().flatMap((scopeId) => {
      const scope = parseTerminalScopeId(scopeId);
      const status = sessionManager.statusOf(scopeId);
      if (!scope || scope.hostId === null || !status) return [];
      return [{ scopeId, projectId: scope.projectId, hostId: scope.hostId, status }];
    }),
  }));
  // Where a project's panels show (step 4, P4.3). A pin must be one of the project's own locations.
  ipcMain.handle(Channels.projectsSetPanelLocation, (_e, req: { id?: unknown; panel?: unknown }) => {
    const id = requireString(req?.id as string, 'id');
    if (!panelDeps) throw new Error('panel locations are not available');
    if (!getProject(id)) throw new Error(`unknown project ${describeScopeId(id)}`);
    const home = homeOfProject(id);
    const panel = setProjectPanelLocation(panelDeps.db(), id, req?.panel, home, locationService.owned());
    return { panel };
  });
  ipcMain.handle(Channels.projectsReorder, (_e, req: { ids: string[] }) => {
    const ids = Array.isArray(req?.ids) ? req.ids.map((id) => requireString(id, 'id')) : [];
    reorderProjects(ids);
    notifyProjects();
    return { ok: true as const };
  });
  ipcMain.handle(Channels.projectsDisconnect, async (_e, req: { id: string }) => {
    const id = requireProjectId(req?.id, 'id');
    await sessionManager.disconnect(id);
    return { ok: true as const };
  });
  ipcMain.handle(Channels.projectsReconnect, async (_e, req: { id: string }) => {
    const id = requireProjectId(req?.id, 'id');
    try {
      await sessionManager.reconnect(id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const phase = (err as { phase?: string }).phase;
      logger.error(
        phase
          ? `projectsReconnect: connect failed at phase=${phase}: ${msg}`
          : `projectsReconnect: connect failed: ${msg}`,
        { context: 'ipc', event: 'connection.connect.failed', scope: projectLogScope(id), ...(phase ? { fields: { phase } } : {}) },
      );
      throw err;
    }
    // Status forwarding is wired in SessionManager.setStatusListener.
    return { ok: true as const };
  });
  // The attention inbox's Connect: connect the project's session WITHOUT making it the active project (activate and
  // reconnect both switch to it). A cached session that dropped or failed is rebuilt; a connected one is unchanged.
  ipcMain.handle(Channels.projectsConnect, async (_e, req: { id: string }) => {
    const id = requireProjectId(req?.id, 'id');
    if (!getProject(id)) throw new Error(`unknown project: ${id}`);
    try {
      await sessionManager.connect(id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const phase = (err as { phase?: string }).phase;
      logger.error(phase ? `projectsConnect: connect failed at phase=${phase}: ${msg}` : `projectsConnect: connect failed: ${msg}`, {
        context: 'ipc',
        event: 'connection.connect.failed',
        scope: projectLogScope(id),
        ...(phase ? { fields: { phase } } : {}),
      });
      throw err;
    }
    return { ok: true as const };
  });
  ipcMain.handle(
    Channels.projectsSetRunCommand,
    (_e, req: { id: string; command: string | null }) => {
      const command =
        typeof req?.command === 'string' && req.command.length > 0 ? req.command : null;
      setProjectRunCommand(requireString(req?.id, 'id'), command);
      notifyProjects();
      return { ok: true as const };
    },
  );
  // Returns the *live* active session id. On cold boot, lazily restore the
  // persisted active project's session so the renderer never sees an active id
  // without a backing session (which would make every provider call fail).
  ipcMain.handle(Channels.projectsGetActive, async () => ({
    id: await activeOrRestore({
      sessions: sessionManager,
      persisted: getActiveProjectId,
      exists: (projectId) => Boolean(getProject(projectId)),
    }),
  }));

  // ---- Provider reads (by project or by location; never the active project) ----
  // `projectId` reads that project's home through its live session; `location`
  // reads a `{hostId, root}` main owns. A request naming neither is refused
  // (`AddressRequiredError`).
  ipcMain.handle(Channels.providerListWorktrees, async (_e, req?: { projectId?: string; location?: unknown }) => ({
    worktrees: await readsFor(req, Channels.providerListWorktrees).listWorktrees(),
  }));
  ipcMain.handle(
    Channels.providerGetChangeset,
    async (_e, req: { worktreePath: string; baseline?: string; projectId?: string; location?: unknown }) => ({
      changeset: await readsFor(req, Channels.providerGetChangeset).getChangeset(req.worktreePath, req.baseline),
    }),
  );
  ipcMain.handle(
    Channels.providerGetFileDiff,
    async (
      _e,
      req: { worktreePath: string; filePath: string; baseline?: string; projectId?: string; location?: unknown },
    ) => ({
      patch: await readsFor(req, Channels.providerGetFileDiff).getFileDiff(
        req.worktreePath,
        req.filePath,
        req.baseline,
      ),
    }),
  );
  ipcMain.handle(
    Channels.providerGetDiffBundle,
    async (
      _e,
      req: { worktreePath: string; filePath: string; baseline?: string; projectId?: string; location?: unknown },
    ) => {
      // Cache by the addressed project id so re-opens / mode toggles hit the
      // cache; the watch invalidates.
      // A location-addressed bundle is cached under the location, and only while
      // the location is live (held, so its watch invalidates and its release drops it).
      let reads: LocationReads;
      let cacheId: string | null;
      if (req?.location !== undefined && req.location !== null) {
        const target = locationService.target(req.location, req.projectId);
        reads = target.reads;
        cacheId = sessionManager.locationManager().isLive(target.location) ? locationCacheId(target.location) : null;
      } else {
        const provider = providerFor(requireAddress(req?.projectId, Channels.providerGetDiffBundle));
        reads = provider;
        cacheId = provider.projectId;
      }
      const hit = cacheId === null ? null : diffCache.get(cacheId, req.worktreePath, req.filePath, req.baseline);
      if (hit) return { bundle: hit };
      const bundle = await reads.getDiffBundle(req.worktreePath, req.filePath, req.baseline);
      if (cacheId !== null) diffCache.set(cacheId, req.worktreePath, req.filePath, req.baseline, bundle);
      return { bundle };
    },
  );
  // Unlike providerReadFileBytes below, this handler forwards `opts` wholesale
  // (no field whitelist) — the type here is the real shared `FileReadOptions`
  // (matching the `IpcMap` entry in @shared/ipc/channels.ts) rather than the
  // previous `opts?: never`, which was honesty-only: it never actually
  // constrained what crossed the boundary (electron structured-clones the
  // request regardless of the handler's inline type), it just mis-described
  // the real, already-wholesale-forwarding behavior. `maxBytes` (local_repo_
  // explorer-ftbq) now deliberately crosses here for json/yaml structural-fold
  // reads — see RawFile.tsx/FoldingView.tsx's `maxBytes` prop.
  ipcMain.handle(
    Channels.providerReadFile,
    async (_e, req: { path: string; opts?: FileReadOptions; projectId?: string; location?: unknown }) => ({
      file: await readsFor(req, Channels.providerReadFile).readFile(requireString(req?.path, 'path'), req.opts),
    }),
  );
  // Whitelists opts to { worktreePath, ref } ONLY — deliberately does not
  // forward req.opts wholesale like providerReadFile above does. `ref` was
  // added to FileBytesOptions by local_repo_explorer-bn8a (the image-diff
  // baseline preview); extending this whitelist is the deliberate boundary
  // enforcement for that addition, so an untyped renderer/IPC payload still
  // cannot smuggle an arbitrary option through — only the two named fields
  // ever cross this boundary.
  ipcMain.handle(
    Channels.providerReadFileBytes,
    async (
      _e,
      req: { path: string; opts?: { worktreePath?: string; ref?: string }; projectId?: string; location?: unknown },
    ) => ({
      bytes: await readsFor(req, Channels.providerReadFileBytes).readFileBytes(requireString(req?.path, 'path'), {
        worktreePath: req?.opts?.worktreePath,
        ref: req?.opts?.ref,
      }),
    }),
  );
  ipcMain.handle(Channels.providerStat, async (_e, req: { path: string; projectId?: string; location?: unknown }) => ({
    stat: await readsFor(req, Channels.providerStat).stat(requireString(req?.path, 'path')),
  }));
  ipcMain.handle(
    Channels.providerListDir,
    async (_e, req: { dirPath: string; worktreePath?: string; projectId?: string; location?: unknown }) => ({
      entries: await readsFor(req, Channels.providerListDir).listDir(req?.dirPath ?? '', req?.worktreePath),
    }),
  );
  ipcMain.handle(
    Channels.providerResolvePath,
    async (_e, req: { input: string; base?: string; projectId?: string; location?: unknown }) => ({
      resolved: await readsFor(req, Channels.providerResolvePath).resolvePath(requireString(req?.input, 'input'), {
        base: req?.base,
      }),
    }),
  );
  ipcMain.handle(Channels.providerDetectBeads, async (_e, req?: { projectId?: string; location?: unknown; base?: string }) => ({
    hasBeads: await readsFor(req, Channels.providerDetectBeads).detectBeads(optionalBase(req?.base)),
  }));
  ipcMain.handle(Channels.providerGetTaskGraph, async (_e, req?: { projectId?: string; location?: unknown; base?: string }) => ({
    graph: await readsFor(req, Channels.providerGetTaskGraph).getTaskGraph(optionalBase(req?.base)),
  }));
  ipcMain.handle(
    Channels.providerGetTask,
    async (_e, req: { issueId: string; projectId?: string; location?: unknown; base?: string }) => ({
      issue: await readsFor(req, Channels.providerGetTask).getTask(requireString(req?.issueId, 'issueId'), optionalBase(req?.base)),
    }),
  );
  // Beads writes — all route through the provider's `br` CLI seam (local
  // spawnSync / remote helper exec). A br failure rejects; the renderer store
  // surfaces the message inline.
  ipcMain.handle(
    Channels.providerBeadsClose,
    async (_e, req: { issueId: string; reason?: string; projectId?: string; location?: unknown; base?: string }) => {
      await readsFor(req, Channels.providerBeadsClose).beadsClose(
        requireString(req?.issueId, 'issueId'),
        req?.reason,
        optionalBase(req?.base),
      );
      return { ok: true as const };
    },
  );
  ipcMain.handle(
    Channels.providerBeadsReopen,
    async (_e, req: { issueId: string; projectId?: string; location?: unknown; base?: string }) => {
      await readsFor(req, Channels.providerBeadsReopen).beadsReopen(requireString(req?.issueId, 'issueId'), optionalBase(req?.base));
      return { ok: true as const };
    },
  );
  ipcMain.handle(
    Channels.providerBeadsComment,
    async (_e, req: { issueId: string; message: string; projectId?: string; location?: unknown; base?: string }) => {
      await readsFor(req, Channels.providerBeadsComment).beadsComment(
        requireString(req?.issueId, 'issueId'),
        requireString(req?.message, 'message'),
        optionalBase(req?.base),
      );
      return { ok: true as const };
    },
  );
  ipcMain.handle(
    Channels.providerBeadsCreate,
    async (_e, req: { input: BeadsCreateInput; projectId?: string; location?: unknown; base?: string }) => {
      const input = req?.input;
      if (!input || typeof input.title !== 'string' || input.title.trim() === '') {
        throw new Error('beadsCreate: title is required');
      }
      const issueId = await readsFor(req, Channels.providerBeadsCreate).beadsCreate(input, optionalBase(req?.base));
      return { issueId };
    },
  );
  ipcMain.handle(
    Channels.providerBeadsListComments,
    async (_e, req: { issueId: string; projectId?: string; location?: unknown; base?: string }) => ({
      comments: await readsFor(req, Channels.providerBeadsListComments).beadsListComments(
        requireString(req?.issueId, 'issueId'),
        optionalBase(req?.base),
      ),
    }),
  );
  // Snapshot of every live session's current connection status. The renderer
  // pulls this on (re)load to hydrate the session store — a reload resets the
  // renderer store to empty and main only PUSHES evt:status on transitions, so
  // without this a still-connected session would render as 'disconnected' until
  // the next transition. Main's ConnectionMachine remains the single source.
  ipcMain.handle(Channels.providerGetStatuses, () => {
    const statuses: Record<string, ConnectionStatus> = {};
    for (const projectId of sessionManager.listOpen()) {
      const status = sessionManager.statusOf(projectId);
      if (status) statuses[projectId] = status;
    }
    return { statuses };
  });
  ipcMain.handle(
    Channels.providerResolveBranchPoint,
    async (_e, req: { worktreePath: string; projectId?: string; location?: unknown }) => ({
      branchPoint: await readsFor(req, Channels.providerResolveBranchPoint).resolveBranchPoint(
        requireString(req?.worktreePath, 'worktreePath'),
      ),
    }),
  );

  // ---- Files (bounded export — Download capability) ----
  // One of the two writes this app performs outside the embedded terminal (the
  // other is exporting the Logs view, above): streams a
  // project file OUT to a user-chosen destination via a native Save-as dialog.
  // Never proxied through window.api.provider; the renderer only ever reaches
  // this through window.api.files.saveAs.
  ipcMain.handle(
    Channels.filesSaveAs,
    async (
      _e,
      req: { path: string; worktreePath?: string; projectId?: string; location?: unknown; suggestedName?: string },
    ) => {
      const path = requireString(req?.path, 'path');
      // Resolve the provider BEFORE showing the dialog so a session that is
      // already gone (SessionGoneError) fails fast instead of flashing a save
      // dialog for a write that can never complete. A location without
      // byte-exact reads (a remote location: no SFTP of its own) fails here too.
      let provider: LocationReads;
      if (req?.location !== undefined && req.location !== null) {
        const target = locationService.target(req.location, req.projectId);
        if (!target.byteExact) throw new LocationReadUnsupportedError('a download from a remote location');
        provider = target.reads;
      } else {
        provider = providerFor(requireAddress(req?.projectId, Channels.filesSaveAs));
      }
      // Repo paths are POSIX on both transports; basename via a plain split
      // avoids introducing a node:path import into this file.
      const defaultPath = req?.suggestedName || path.split('/').pop() || path;
      const win = getWindow();
      const res = win
        ? await dialog.showSaveDialog(win, { defaultPath })
        : await dialog.showSaveDialog({ defaultPath });
      // Cancel is a clean no-op: nothing written, resolves savedPath: null.
      if (res.canceled || !res.filePath) return { savedPath: null };
      if (req?.location !== undefined && req.location !== null) {
        // The dialog can stay open for minutes: resolve the location again, so the write uses an SFTP that is still
        // there (the project lent it may have disconnected meanwhile; another connected one on the host serves it)
        // and fails with a typed error naming why when none is left.
        const target = locationService.target(req.location, req.projectId);
        if (!target.byteExact) {
          throw new LocationReadUnsupportedError('a download from a remote location with no connected project on its host');
        }
        provider = target.reads;
      }
      await provider.exportFile(path, res.filePath, { worktreePath: req?.worktreePath });
      return { savedPath: res.filePath };
    },
  );

  // ---- Terminal (by terminal scope: a project's home or its attachment to another host) ----
  const bindTerminal = (provider: WorkspaceProvider, id: string): void => {
    const pid = scopeKeyOf(provider);
    const offData = provider.onTerminalData(id, (data) =>
      send(Channels.evtTerminalData, { projectId: pid, terminalId: id, data }),
    );
    const offExit = provider.onTerminalExit(id, (info) =>
      send(Channels.evtTerminalExit, { projectId: pid, terminalId: id, info }),
    );
    const dkey = termKey(pid, id);
    termDisposers.get(dkey)?.forEach((off) => off());
    termDisposers.set(dkey, [offData, offExit]);
  };
  // The terminal error state offers "Show in Logs": every way an open can fail, a guard that refuses it included,
  // must leave an entry in the log it opens.
  const loggedOpen = async <T>(
    what: string,
    scope: string,
    projectId: string | undefined,
    run: () => Promise<T>,
    windowKey?: unknown,
  ): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      // Logs are about the project (an attachment's open is logged under its project). An open that named none was
      // refused (`AddressRequiredError`) and is logged as such, never under the active project.
      const targetId = projectId === undefined || projectId === '' ? undefined : projectOfScope(projectId);
      const logScope = projectLogScope(targetId);
      // The terminal tab the open was for, when the renderer named one ("Go to window" in the Logs view).
      if (logScope && typeof windowKey === 'string' && windowKey && windowKey.length <= 200) {
        logScope.window = windowKey;
        logScope.windowKind = 'terminal';
      }
      const target = logScope?.projectName ?? targetId ?? 'a request that named no project';
      logger.error(`${what} failed for ${target}: ${err instanceof Error ? err.message : String(err)}`, {
        context: scope,
        event: `${what.replace(/ /g, '.')}.failed`,
        ...(logScope ? { scope: logScope } : {}),
      });
      throw err;
    }
  };
  ipcMain.handle(Channels.terminalOpen, (_e, req: { opts: never; projectId?: string }) =>
    loggedOpen('terminal open', 'terminal', req?.projectId, () => openTerminalRequest(req), (req?.opts as { key?: unknown } | undefined)?.key),
  );
  async function openTerminalRequest(req: { opts: never; projectId?: string }): Promise<{ terminalId: string }> {
    const provider = terminalProviderFor(requireAddress(req?.projectId, Channels.terminalOpen));
    await callbackReadyFor(provider);
    // A renderer reload re-opens a named mux terminal while its main-process
    // manager survives. Drop the stale renderer binding before the manager
    // re-attaches and produces its fresh screen seed; the new binding below
    // drains that buffered seed into the reloaded renderer.
    const requestedId = (req?.opts as { key?: unknown } | undefined)?.key;
    if (typeof requestedId === 'string') {
      const dkey = termKey(scopeKeyOf(provider), requestedId);
      termDisposers.get(dkey)?.forEach((off) => off());
      termDisposers.delete(dkey);
    }
    refuseHarnessOffHome(provider, (req.opts as { harness?: unknown } | undefined)?.harness);
    const harness = await guardHarnessSpec(provider, (req.opts as { harness?: unknown } | undefined)?.harness, consentStore, piLevelFor(provider.projectId));
    const { id } = await provider.openTerminal(harness ? { ...(req.opts as object), harness } as never : req.opts);
    const cwd = (req.opts as { cwd?: unknown } | undefined)?.cwd;
    if (typeof cwd === 'string') terminalRecorder?.created(scopeKeyOf(provider), id, cwd);
    bindTerminal(provider, id);
    return { terminalId: id };
  }
  ipcMain.handle(
    Channels.terminalSplit,
    async (
      _e,
      req: { sourceId: string; terminalId: string; direction?: unknown; projectId?: string },
    ) => {
      const direction = req?.direction;
      if (direction !== undefined && direction !== 'horizontal' && direction !== 'vertical')
        throw new Error('direction must be horizontal or vertical');
      const provider = terminalProviderFor(requireAddress(req?.projectId, Channels.terminalSplit));
      await callbackReadyFor(provider);
      const { id } = await provider.splitMuxTerminal(
        requireString(req?.sourceId, 'sourceId'),
        requireString(req?.terminalId, 'terminalId'),
        direction,
      );
      bindTerminal(provider, id);
      return { terminalId: id };
    },
  );
  ipcMain.handle(
    Channels.terminalNewWindow,
    async (
      _e,
      req: { sourceId: string; terminalId: string; projectId?: string; cwd?: string; harness?: unknown },
    ) => {
      const provider = terminalProviderFor(requireAddress(req?.projectId, Channels.terminalNewWindow));
      await callbackReadyFor(provider);
      refuseHarnessOffHome(provider, req?.harness);
      const harness = await guardHarnessSpec(provider, req?.harness, consentStore, piLevelFor(provider.projectId));
      const { id } = await provider.newMuxWindow(
        requireString(req?.sourceId, 'sourceId'),
        requireString(req?.terminalId, 'terminalId'),
        typeof req?.cwd === 'string' && req.cwd ? req.cwd : undefined,
        harness,
      );
      if (typeof req?.cwd === 'string' && req.cwd) terminalRecorder?.created(scopeKeyOf(provider), id, req.cwd);
      bindTerminal(provider, id);
      return { terminalId: id };
    },
  );
  ipcMain.handle(Channels.terminalHarnessSupport, async (_e, req: { projectId?: string }) => ({
    support: await terminalProviderFor(requireAddress(req?.projectId, Channels.terminalHarnessSupport)).harnessTerminalSupport(),
  }));
  ipcMain.handle(Channels.terminalHarnessInfo, async (_e, req: { terminalId: string; projectId?: string }) => ({
    info: await terminalProviderFor(requireAddress(req?.projectId, Channels.terminalHarnessInfo)).harnessTerminalInfo(requireString(req?.terminalId, 'terminalId')),
  }));
  ipcMain.handle(Channels.terminalHarnessResume, async (_e, req: { terminalId: string; projectId?: string }) => {
    const provider = terminalProviderFor(requireAddress(req?.projectId, Channels.terminalHarnessResume));
    refuseHarnessOffHome(provider, true);
    // The recorded directory must still be approved: a removed approval means asked again, here as for a restart.
    await resumeHarnessGuarded(provider, requireString(req?.terminalId, 'terminalId'), consentStore, piLevelFor(provider.projectId));
    return { ok: true as const };
  });
  ipcMain.handle(
    Channels.terminalWrite,
    async (_e, req: { terminalId: string; data: string; kind?: unknown; projectId?: string }) => {
      await terminalProviderFor(requireAddress(req?.projectId, Channels.terminalWrite)).writeTerminal(
        requireString(req?.terminalId, 'terminalId'),
        req.data ?? '',
        optionalTerminalWriteKind(req?.kind),
      );
      return { ok: true as const };
    },
  );
  ipcMain.handle(
    Channels.terminalResize,
    async (_e, req: { terminalId: string; cols: number; rows: number; projectId?: string }) => {
      await terminalProviderFor(requireAddress(req?.projectId, Channels.terminalResize)).resizeTerminal(
        requireString(req?.terminalId, 'terminalId'),
        req.cols,
        req.rows,
      );
      return { ok: true as const };
    },
  );
  ipcMain.handle(
    Channels.terminalPaneState,
    async (_e, req: { terminalId: string; projectId?: string }) => ({
      state: await terminalProviderFor(requireAddress(req?.projectId, Channels.terminalPaneState)).terminalPaneState(requireString(req?.terminalId, 'terminalId')),
    }),
  );
  ipcMain.handle(
    Channels.terminalBroadcast,
    async (_e, req: { terminalId: string; enabled: boolean; projectId?: string }) => {
      await terminalProviderFor(requireAddress(req?.projectId, Channels.terminalBroadcast)).setTerminalBroadcast(
        requireString(req?.terminalId, 'terminalId'),
        req?.enabled === true,
      );
      return { ok: true as const };
    },
  );
  ipcMain.handle(
    Channels.terminalBroadcastScope,
    async (_e, req: { terminalId: string; scope: 'window' | 'session'; projectId?: string }) => {
      const scope = req?.scope;
      if (scope !== 'window' && scope !== 'session')
        throw new Error('scope must be window or session');
      await terminalProviderFor(requireAddress(req?.projectId, Channels.terminalBroadcastScope)).setTerminalBroadcastScope(
        requireString(req?.terminalId, 'terminalId'),
        scope,
      );
      return { ok: true as const };
    },
  );
  ipcMain.handle(
    Channels.terminalScrollback,
    async (_e, req: { terminalId: string; before: number; count: number; projectId?: string }) => ({
      lines: await terminalProviderFor(requireAddress(req?.projectId, Channels.terminalScrollback)).scrollbackTerminal(
        requireString(req?.terminalId, 'terminalId'),
        Math.max(0, Math.floor(req?.before ?? 0)),
        Math.max(1, Math.min(1_000, Math.floor(req?.count ?? 200))),
      ),
    }),
  );
  ipcMain.handle(
    Channels.terminalClose,
    async (_e, req: { terminalId: string; kill?: boolean; projectId?: string }) => {
      const id = requireString(req?.terminalId, 'terminalId');
      const provider = terminalProviderFor(requireAddress(req?.projectId, Channels.terminalClose));
      const dkey = termKey(scopeKeyOf(provider), id);
      await provider.closeTerminal(id, { kill: req?.kill ?? false });
      termDisposers.get(dkey)?.forEach((off) => off());
      termDisposers.delete(dkey);
      return { ok: true as const };
    },
  );
  ipcMain.handle(Channels.terminalList, async (_e, req: { projectId?: string } | undefined) => ({
    keys: await terminalProviderFor(requireAddress(req?.projectId, Channels.terminalList)).listTerminals(),
  }));

  // ---- tmux control-mode (-CC) — local and remote projects ----
  // Per-project control-session managers, kept alongside (not replacing) the
  // existing terminal path. Local projects use LocalTmuxControlManager; remote
  // projects use RemoteTmuxControlManager (via RemoteProvider.tmuxControl()).
  const tmuxControl = new Map<string, LocalTmuxControlManager>();
  const tmuxDisposers = new Map<string, () => void>();
  /** Tracks, per pid, the exact remote manager INSTANCE last wired in
   *  activeControl() below — remote's analogue of `tmuxControl` above serving
   *  as local's "already created for this pid" signal. RemoteProvider owns and
   *  caches its own RemoteTmuxControlManager instance (`provider.tmuxControl()`
   *  returns the SAME instance across calls until a reconnect rebuilds the
   *  provider), so comparing against the instance actually returned — not just
   *  disposer-map presence — is what lets activeControl() wire onNotification
   *  once per instance instead of on every IPC call. */
  const remoteControlWired = new Map<
    string,
    import('../providers/remote/tmuxControl').RemoteTmuxControlManager
  >();

  /** Unified control-mode accessor. Returns a manager that exposes at least
   *  command/input/capturePane/resizeClient/close methods plus onNotification. */
  interface AnyControlManager {
    command(args: string): Promise<{ num: number; error: boolean; lines: string[] }>;
    input(paneId: string, data: string | Uint8Array): Promise<unknown>;
    capturePane(paneId: string, opts?: { startLine?: number }): Promise<string[]>;
    resizeClient(cols: number, rows: number): Promise<unknown>;
    onNotification(handler: (n: import('@shared/tmux').TmuxNotification) => void): () => void;
    close(): void;
    sessionName?(): string;
    tmuxControlSessionName?(): string;
  }

  /**
   * The control-mode manager of `targetProjectId`: that specific live session
   * (active or backgrounded — via `providerFor`, which throws `SessionGoneError`
   * if it no longer exists), never "whichever project is active on main right
   * now" (local_repo_explorer-0255). The one on-screen form is
   * {@link onScreenControl}.
   */
  function activeControl(targetProjectId: string): {
    mgr: AnyControlManager;
    sessionName: string;
    projectId: string;
  } {
    return controlOf(providerFor(targetProjectId));
  }

  /**
   * The control-mode manager of the project active in main right now, for a tmux
   * command the renderer marked `onScreen` (a single-shot user action on the
   * terminal on screen). The only caller of `activeProvider()`.
   */
  function onScreenControl(): { mgr: AnyControlManager; sessionName: string; projectId: string } {
    return controlOf(activeProvider());
  }

  function controlOf(provider: WorkspaceProvider): {
    mgr: AnyControlManager;
    sessionName: string;
    projectId: string;
  } {
    const pid = provider.projectId;

    if (provider.kind === 'local') {
      let mgr = tmuxControl.get(pid);
      if (!mgr) {
        const project = getProject(pid);
        const rootPath =
          project && project.connection.kind === 'local'
            ? project.connection.rootPath
            : process.cwd();
        // ONE settings read names this manager's session AND decides whether
        // callback injection may write to it; it is captured here and never
        // re-read (a rebuilt manager reads again, and names a different session).
        mgr = createLocalControlManager({
          projectId: pid,
          rootPath,
          deterministicSessionNames: loadSettings().deterministicSessionNames,
          callbackEnvironment: localCallbackEnvironment(pid),
        });
        // Background %output counts as session activity (idle aging-out).
        mgr.onOutputActivity = () => sessionManager.touch(pid);
        // Surface a wedged control link to diagnostics (the FAIL threshold drops
        // the transport on its own — see the watchdog in the manager).
        mgr.onUnresponsive = (info) =>
          logger.error(
            `tmux control unresponsive for ${pid}: oldest command ${Math.round(info.oldestAgeMs)}ms, ${info.pendingCount} pending`,
            { context: 'tmux-control', event: 'tmux.control.unresponsive', scope: projectLogScope(pid) },
          );
        tmuxControl.set(pid, mgr);
        const off = mgr.onNotification((notification) => {
          // The renderer shows an ended session as an error with "Show in Logs" (the remote manager logs its own).
          if (notification.type === 'exit')
            logger.warn(
              `tmux control session for ${pid} ended${notification.reason ? `: ${notification.reason}` : ''}`,
              { context: 'tmux-control', event: 'tmux.control.ended', scope: projectLogScope(pid) },
            );
          send(Channels.evtTmux, {
            projectId: pid,
            notification: toWireNotification(notification),
          });
        });
        tmuxDisposers.set(pid, off);
      }
      return { mgr, sessionName: mgr.sessionName(), projectId: pid };
    }

    if (provider instanceof RemoteProvider) {
      const remoteCtrl = provider.tmuxControl();
      // Wire onNotification once per manager INSTANCE (mirrors local's `if
      // (!mgr)` pattern above), not on every activeControl() call — this used
      // to unconditionally unwire+rewire on every single tmux IPC call
      // (open/command/input/resize/capturePane/...).
      //
      // History: an EARLIER version gated this on a bare `!tmuxDisposers.has(pid)`
      // check, which was the root cause of D2 — after a reconnect built a new
      // RemoteTmuxControlManager instance, a stale disposer entry that had
      // somehow survived incorrectly suppressed rewiring the new instance, so
      // its notifications never reached the renderer. That was fixed by making
      // eviction (SessionManager.onEviction, wired above) reliably clear
      // tmuxDisposers/tmuxControl/remoteControlWired BEFORE `reconnect()`
      // constructs the replacement provider (and thus its new manager
      // instance) — verified via sessionManager.ts's `reconnect()`/`close()`/
      // failed-`open()` all calling `notifyEviction()` ahead of any new
      // instance ever existing. Comparing the actual instance here (rather
      // than re-adding that same has(pid) shape) keeps this correct by
      // construction — independent of that eviction-ordering guarantee —
      // instead of silently depending on it again.
      if (remoteControlWired.get(pid) !== remoteCtrl) {
        const priorOff = tmuxDisposers.get(pid);
        if (priorOff) priorOff();
        // Background %output counts as session activity (idle aging-out).
        remoteCtrl.onOutputActivity = () => sessionManager.touch(pid);
        remoteCtrl.onUnresponsive = (info) =>
          logger.error(
            `tmux control unresponsive for ${pid}: oldest command ${Math.round(info.oldestAgeMs)}ms, ${info.pendingCount} pending`,
            { context: 'tmux-control', event: 'tmux.control.unresponsive', scope: projectLogScope(pid) },
          );
        const off = remoteCtrl.onNotification((notification) => {
          // A remote `exit` is not forwarded: tmux's %exit arrives before the manager reattaches, and a Disconnect
          // closes the manager before the status changes, so the renderer would show "could not start" for a
          // link that is reconnecting or was closed on purpose. The connection status carries the outcome
          // instead: the manager's hooks move it to reconnecting, back to connected on a reattach, and to failed
          // when it gives up (RemoteProvider.tmuxControl, also from a flapping channel's `connected`); a user
          // Disconnect is `disconnected`. The manager logs tmux's %exit reason.
          if (notification.type === 'exit') return;
          send(Channels.evtTmux, {
            projectId: pid,
            notification: toWireNotification(notification),
          });
        });
        tmuxDisposers.set(pid, off);
        remoteControlWired.set(pid, remoteCtrl);
      }
      return { mgr: remoteCtrl, sessionName: provider.tmuxControlSessionName(), projectId: pid };
    }

    throw new Error('tmux control-mode is not available for this provider kind');
  }

  /**
   * Close a project's control manager in this layer and drop its notification forwarder (a backend switch away
   * from tmux control mode). The remote provider drops its own manager in `closeTmuxControl`.
   */
  function evictControl(projectId: string): void {
    // Forget first, so a dispose or close that throws still leaves nothing cached.
    const dispose = tmuxDisposers.get(projectId);
    const mgr = tmuxControl.get(projectId);
    tmuxDisposers.delete(projectId);
    tmuxControl.delete(projectId);
    remoteControlWired.delete(projectId);
    try {
      dispose?.();
    } finally {
      mgr?.close();
    }
  }

  ipcMain.handle(Channels.tmuxControlOpen, (_e, req: { cols?: number; rows?: number; projectId?: string }) =>
    loggedOpen('tmux control open', 'tmux-control', req?.projectId, () => openControlRequest(req)),
  );
  function refuseControlUnderMux(): void {
    if (loadSettings().terminalBackend === 'cockpit-mux') {
      throw new Error('tmux control mode is not available while the terminal backend is Cockpit mux');
    }
  }
  async function openControlRequest(req: {
    cols?: number;
    rows?: number;
    projectId?: string;
  }): Promise<{ sessionName: string }> {
    // Cockpit mux never runs tmux control mode: opening it would start a tmux server
    // and session (locally, or on the host) beside the mux. Checked again after the
    // wait below: a backend switch can land while this open waits.
    refuseControlUnderMux();
    // `req.projectId`, when supplied, EXPLICITLY addresses this open at that
    // live session, matching tmuxControlCommand (local_repo_explorer-0255).
    // This call fires on EVERY acquireControlSession (every project switch,
    // not just first-visit) — an earlier version resolved ambiently here
    // even after the command-routing fix, so a project switch racing main's
    // own activeId update could open/attach the WRONG project's control
    // manager under the guise of "opening" the intended one.
    //
    // Resolve the addressed session ONCE (an ambient request must not drift to
    // another project across the wait), then wait for a local session's pending
    // callback-socket bind BEFORE the manager is built or opened, so the attach
    // carries the socket. The wait delays no status event.
    const target = providerFor(requireAddress(req?.projectId, Channels.tmuxControlOpen));
    await callbackReadyFor(target);
    refuseControlUnderMux();
    const { mgr, sessionName, projectId: pid } = activeControl(target.projectId);
    const provider = providerFor(pid);
    if (provider.kind === 'local') {
      // LocalTmuxControlManager.open() is synchronous; cast for unified call.
      (mgr as LocalTmuxControlManager).open({ cols: req?.cols, rows: req?.rows });
    } else {
      // RemoteTmuxControlManager.open() is async.
      await (mgr as import('../providers/remote/tmuxControl').RemoteTmuxControlManager).open();
    }
    // Opt-in tmux flow control (pause-mode). Off by default; version-gated to
    // tmux >= 3.2. Best-effort and non-blocking — failure never breaks open.
    if (loadSettings().tmuxPauseMode) void maybeEnablePauseMode(mgr, pid);
    return { sessionName };
  }
  ipcMain.handle(
    Channels.tmuxControlClose,
    async (_e, req: { kill?: boolean; projectId?: string }) => {
      const { mgr, projectId } = activeControl(requireAddress(req?.projectId, Channels.tmuxControlClose));
      const provider = providerFor(requireAddress(req?.projectId, Channels.tmuxControlClose));
      if (req?.kill && provider.kind === 'local') {
        // Local: killSession() detaches and kills the tmux session in one call.
        (mgr as LocalTmuxControlManager).killSession();
      } else if (req?.kill && provider instanceof RemoteProvider) {
        // Remote: detach the control channel, then kill the host session (a
        // one-shot kill-session over the SSH transport). Mirrors local's kill so
        // remote honors `kill` exactly like local.
        mgr.close();
        await provider.killControlSession();
      } else {
        mgr.close();
      }
      tmuxDisposers.get(projectId)?.();
      tmuxDisposers.delete(projectId);
      tmuxControl.delete(projectId);
      return { ok: true as const };
    },
  );
  ipcMain.handle(
    Channels.tmuxControlCommand,
    async (_e, req: { args: string; projectId?: string; onScreen?: true }) => {
      // `req.projectId` addresses this command at that live session (any live
      // session, active or backgrounded) — see the request type's doc comment in
      // channels.ts (local_repo_explorer-0255). The one ambient form is
      // `onScreen: true` with no project (a single-shot user action on the
      // terminal on screen); a request with neither is refused. `pid` (the
      // project the command ACTUALLY ran against) is echoed on the reply.
      const { mgr, projectId: pid } =
        req?.projectId === undefined && (req as { onScreen?: unknown } | undefined)?.onScreen === true
          ? onScreenControl()
          : activeControl(requireAddress(req?.projectId, Channels.tmuxControlCommand));
      const reply = await mgr.command(requireString(req?.args, 'args'));
      return { reply: { ...reply, projectId: pid } };
    },
  );
  ipcMain.handle(
    Channels.tmuxControlInput,
    async (_e, req: { paneId: string; hex: string; projectId?: string }) => {
      const { mgr } = activeControl(requireAddress(req?.projectId, Channels.tmuxControlInput));
      await mgr.input(requireString(req?.paneId, 'paneId'), req?.hex ?? '');
      return { ok: true as const };
    },
  );
  ipcMain.handle(
    Channels.tmuxControlResize,
    async (_e, req: { cols: number; rows: number; projectId?: string }) => {
      const { mgr } = activeControl(requireAddress(req?.projectId, Channels.tmuxControlResize));
      await mgr.resizeClient(req.cols, req.rows);
      return { ok: true as const };
    },
  );
  ipcMain.handle(
    Channels.tmuxControlCapturePane,
    async (_e, req: { paneId: string; startLine?: number; projectId?: string }) => {
      const { mgr } = activeControl(requireAddress(req?.projectId, Channels.tmuxControlCapturePane));
      const opts = req?.startLine != null ? { startLine: req.startLine } : undefined;
      const lines = await mgr.capturePane(requireString(req?.paneId, 'paneId'), opts);
      return { lines };
    },
  );

  // ---- Watch ----
  // No renderer-facing watch SUBSCRIPTION IPC: main owns one watch per live
  // session over its lifecycle (SessionManager) and forwards events via
  // setWatchListener above. The watchSubscribe/watchUnsubscribe channels were
  // removed. The ONE exception is watch:set-active-worktree below: main has no
  // other way to learn which worktree the renderer's worktreeStore currently
  // considers active, and needs it to (de)establish the lazy, at-most-one-per-
  // project active-external-worktree watch (local_repo_explorer-g1je) — see
  // SessionManager.setActiveWorktree's doc comment.
  ipcMain.handle(
    Channels.watchSetActiveWorktree,
    async (_e, req: { projectId?: string; location?: unknown; worktreePath: string | null }) => {
      // By location (step 4, P4.2): the selection of that location, which must be
      // one a record main owns (and the project's, when both are named).
      if (req?.location !== undefined && req.location !== null) {
        const location = locationService.resolve(req.location, req.projectId);
        await sessionManager.locationManager().setActiveWorktree(location, req.worktreePath ?? null);
        return { ok: true as const };
      }
      await sessionManager.setActiveWorktree(
        requireString(req?.projectId, 'projectId'),
        req?.worktreePath ?? null,
      );
      return { ok: true as const };
    },
  );

  // The location a project's panels show (step 4, P4.3): held for the project while it is connected, so a location
  // other than its home is watched. Only one of the project's own locations is accepted; null releases.
  ipcMain.handle(Channels.watchHoldPanelLocation, async (_e, req: { projectId?: unknown; location?: unknown }) => {
    const projectId = requireString(req?.projectId as string, 'projectId');
    const location =
      req?.location === undefined || req.location === null ? null : locationService.resolve(req.location, projectId);
    await sessionManager.holdPanelLocation(projectId, location);
    return { ok: true as const };
  });

  // ---- Notes (app-local, by project; from P4.3 also by location) ----
  /** Each note with the location it was taken at when that is not its project's home (absent: the home). */
  const withNoteLocations = (notes: NoteRecord[]): NoteRecord[] => {
    if (!panelDeps || notes.length === 0) return notes;
    let db: ReturnType<typeof panelDeps.db>;
    try {
      db = panelDeps.db();
    } catch {
      return notes;
    }
    return notes.map((n) => {
      const key = getNoteLocationOn(db, n.id);
      const at = key ? parseLocationKey(key) : null;
      return at && !sameLocation(at, homeOfProject(n.projectId)) ? { ...n, location: at } : n;
    });
  };
  ipcMain.handle(
    Channels.notesCreate,
    (
      _e,
      req: {
        projectId: string;
        targetKind: ReviewTargetKind;
        targetId: string;
        body: string;
        line?: number | null;
        anchorText?: string | null;
        location?: unknown;
      },
    ) => {
      const projectId = requireString(req?.projectId, 'projectId');
      // A location must be one of the project's (refused before anything is written); the home records none.
      const location = req?.location === undefined || req.location === null ? null : locationService.resolve(req.location, projectId);
      const note = createNote({
        projectId,
        targetKind: req.targetKind,
        targetId: req.targetId,
        body: req.body ?? '',
        line: req.line ?? null,
        anchorText: req.anchorText ?? null,
      });
      if (location && panelDeps && !sameLocation(location, homeOfProject(projectId))) {
        setNoteLocationOn(panelDeps.db(), note.id, locationKey(location.hostId, location.root));
        return { note: { ...note, location: { hostId: location.hostId, root: location.root } } };
      }
      return { note };
    },
  );
  ipcMain.handle(Channels.notesUpdate, (_e, req: { id: number; body: string }) => ({
    note: updateNote(req.id, req.body ?? ''),
  }));
  ipcMain.handle(Channels.notesSetResolved, (_e, req: { id: number; resolved: boolean }) => ({
    note: setNoteResolved(req.id, req.resolved === true),
  }));
  ipcMain.handle(Channels.notesDelete, (_e, req: { id: number }) => {
    deleteNote(req.id);
    return { ok: true as const };
  });
  ipcMain.handle(
    Channels.notesList,
    (_e, req: { projectId: string; targetKind?: ReviewTargetKind; targetId?: string; location?: unknown }) => {
      const projectId = requireString(req?.projectId, 'projectId');
      const filter: { targetKind?: ReviewTargetKind; targetId?: string } = {};
      if (req.targetKind) filter.targetKind = req.targetKind;
      if (req.targetId) filter.targetId = req.targetId;
      const notes = listNotes(projectId, filter);
      if (req?.location === undefined || req.location === null || !panelDeps) return { notes: withNoteLocations(notes) };
      // Only the project's notes about that location: a side row naming it, or none and the project's home is it.
      const at = parseLocation(req.location);
      const key = locationKey(at.hostId, at.root);
      const db = panelDeps.db();
      const here = new Set(
        listNotesAtLocationOn(db, key, (pid) => {
          const home = homeOfProject(pid);
          return home ? locationKey(home.hostId, home.root) : null;
        }).map((n) => n.id),
      );
      return { notes: withNoteLocations(notes.filter((n) => here.has(n.id))) };
    },
  );
  // The export names the directory of a note taken away from the project's home (the same path in two locations).
  ipcMain.handle(Channels.notesExport, (_e, req: { projectId: string }) => ({
    markdown: exportNotesMarkdown(withNoteLocations(listNotes(requireString(req?.projectId, 'projectId')))),
  }));

  // ---- Settings (persisted config file) ----
  ipcMain.handle(Channels.settingsGet, () => ({ settings: loadSettings() }));
  ipcMain.handle(Channels.settingsSet, async (_e, req: { patch: Partial<AppSettings> }) => {
    const previousBackend = loadSettings().terminalBackend;
    // Consent records are owned by the agent consent IPC (main resolves real paths); a
    // patch from the renderer can never write them, so a stale copy cannot revert one.
    const settings = saveSettings(withoutConsent(req?.patch ?? {}));
    // The app's own backend switch: no tmux control may stay attached (or reattach)
    // under the new backend. Done before the reply, so the terminal panel the reply
    // remounts never meets a manager of the old backend.
    if (settings.terminalBackend !== previousBackend) {
      await applyTerminalBackendChange(previousBackend, settings.terminalBackend, {
        liveProjects: () => sessionManager.listOpen(),
        remoteOf: (pid) => {
          const provider = sessionManager.get(pid);
          return provider instanceof RemoteProvider ? provider : null;
        },
        evictControl,
        log: (level, message) => logger[level](message, 'terminal'),
      });
    }
    // evtSettingsChanged carries the bare AppSettings (matching the api.ts
    // handler type). Wrapping it in `{ settings }` made the renderer write the
    // wrapper into the store and every Select.value read undefined for one
    // render — triggering Radix's "controlled to uncontrolled" warning.
    // Every window: the Logs window applies the scheme and font like the main window.
    broadcast(Channels.evtSettingsChanged, settings);
    return { settings };
  });
  // Another writer changed the settings file (config.ts re-reads it when it changed on disk): every window
  // applies what is now in force. A save by this process is broadcast by its own handler above.
  disposeSettingsFeed?.();
  disposeSettingsFeed = onSettingsSaved((settings, change) => {
    if (change.origin === 'external') broadcast(Channels.evtSettingsChanged, settings);
  });
  ipcMain.handle(Channels.settingsFonts, async () => ({ fonts: await listSystemFonts() }));
  ipcMain.handle(Channels.settingsFile, () => ({ path: configPath() }));
  ipcMain.handle(Channels.settingsReveal, async () => {
    await revealSettingsFile(configPath());
    return { ok: true as const };
  });

  // ---- Terminal sessions (cockpit tmux socket) ----
  ipcMain.handle(Channels.sessionsList, () => ({ sessions: listCockpitSessions() }));
  ipcMain.handle(Channels.sessionsKill, (_e, req: { name: string }) => {
    killCockpitSession(requireString(req?.name, 'name'));
    return { ok: true as const };
  });
  ipcMain.handle(Channels.sessionsKillDetached, () => ({ killed: killDetachedCockpitSessions() }));
  ipcMain.handle(Channels.muxSessionsList, async () => {
    const sessions = await Promise.all(
      sessionManager.listOpen().map(async (projectId) => {
        const provider = sessionManager.get(projectId);
        if (!provider) return [];
        // Mux inventory is supplementary to the legacy tmux inventory. A
        // provider without a started mux daemon must not make the complete
        // Sessions dialog unavailable.
        try {
          return (await provider.listMuxSessions()).map((session) => ({ ...session, projectId }));
        } catch {
          return [];
        }
      }),
    );
    return { sessions: sessions.flat() };
  });
  ipcMain.handle(
    Channels.muxSessionsDestroy,
    async (_e, req: { projectId: string; sessionId: string }) => {
      const projectId = requireString(req?.projectId, 'projectId');
      // An agent pane of this profile is destroyed only once its agent was closed here (never while it is live or
      // open in a tab); the renderer's orphan view is not trusted for that.
      await destroyMuxSessionChecked(terminalProviderFor(projectId), agentPanes, projectOfScope(projectId), requireString(req?.sessionId, 'sessionId'));
      return { ok: true as const };
    },
  );
  ipcMain.handle(
    Channels.muxSessionsPin,
    async (_e, req: { projectId: string; sessionId: string; pinned: boolean }) => {
      await terminalProviderFor(requireString(req?.projectId, 'projectId')).pinMuxSession(
        requireString(req?.sessionId, 'sessionId'),
        Boolean(req?.pinned),
      );
      return { ok: true as const };
    },
  );
  // Every live session takes part, attachments to other hosts included (P4.5): an attachment shares its host's one
  // daemon (remote) or this computer's (local) with the home sessions there, and is held and latched like them, so
  // its bridge cannot start the stopped daemon again. Results name projects, never scope ids.
  ipcMain.handle(Channels.muxSessionsShutdown, async () => {
    const result = await shutdownMuxDaemons(
      sessionManager.listScopes().flatMap((scopeId) => {
        const provider = sessionManager.get(scopeId);
        return provider
          ? [
              {
                projectId: provider.projectId,
                muxDaemonKey: () => provider.muxDaemonKey(),
                shutdownMux: () => provider.shutdownMux(),
                releaseMuxShutdown: () => provider.releaseMuxShutdown(),
                latchMuxShutdown: () => provider.latchMuxShutdown(),
              },
            ]
          : [];
      }),
    );
    return { ...result, failedProjectIds: [...new Set(result.failedProjectIds)] };
  });
  ipcMain.handle(Channels.muxTopologyList, async (_e, req: { projectId?: string }) => {
    const provider = terminalProviderFor(requireAddress(req?.projectId, Channels.muxTopologyList));
    const scopeId = scopeKeyOf(provider);
    try {
      const snapshot = await provider.listMuxTopology();
      muxTopologyFailure.delete(scopeId);
      // A mux terminal window of an attachment to another host is recorded on its first listing (P4.5).
      terminalRecorder?.listed(scopeId, snapshot);
      return snapshot;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const connected = sessionManager.statusOf(scopeId)?.state === 'connected';
      if (connected && muxTopologyFailure.get(scopeId) !== message) {
        muxTopologyFailure.set(scopeId, message);
        logger.error(`cockpit-mux topology read failed for ${describeScopeId(scopeId)}: ${message}`, {
          context: 'mux',
          event: 'mux.topology.read.failed',
          scope: projectLogScope(provider.projectId),
        });
      }
      throw err;
    }
  });
  ipcMain.handle(
    Channels.muxTopologySelectWindow,
    async (_e, req: { projectId: string; sessionId: string; windowId: string }) =>
      terminalProviderFor(requireString(req?.projectId, 'projectId')).selectMuxWindow(
        requireString(req?.sessionId, 'sessionId'),
        requireString(req?.windowId, 'windowId'),
      ),
  );
  ipcMain.handle(
    Channels.muxTopologySelectPane,
    async (
      _e,
      req: { projectId: string; sessionId: string; windowId: string; paneId: string },
    ) =>
      terminalProviderFor(requireString(req?.projectId, 'projectId')).selectMuxPane(
        requireString(req?.sessionId, 'sessionId'),
        requireString(req?.windowId, 'windowId'),
        requireString(req?.paneId, 'paneId'),
      ),
  );
  ipcMain.handle(
    Channels.muxTopologyZoomPane,
    async (
      _e,
      req: { projectId: string; sessionId: string; windowId: string; paneId: string | null },
    ) => {
      if (req?.paneId !== null && typeof req?.paneId !== 'string')
        throw new Error('invalid paneId');
      return terminalProviderFor(requireString(req?.projectId, 'projectId')).zoomMuxPane(
          requireString(req?.sessionId, 'sessionId'),
          requireString(req?.windowId, 'windowId'),
          req.paneId,
      );
    },
  );
  ipcMain.handle(
    Channels.muxTopologyResizeSplit,
    async (
      _e,
      req: {
        projectId: string;
        sessionId: string;
        windowId: string;
        paneId: string;
        ratio: number;
      },
    ) => {
      if (typeof req?.ratio !== 'number' || !Number.isFinite(req.ratio))
        throw new Error('invalid ratio');
      return terminalProviderFor(requireString(req?.projectId, 'projectId')).resizeMuxSplit(
          requireString(req?.sessionId, 'sessionId'),
          requireString(req?.windowId, 'windowId'),
          requireString(req?.paneId, 'paneId'),
          req.ratio,
      );
    },
  );
  ipcMain.handle(
    Channels.muxTopologyDestroyWindow,
    async (_e, req: { projectId: string; sessionId: string; windowId: string }) => {
      const projectId = requireString(req?.projectId, 'projectId');
      // Every pane of the window goes: an agent pane of this profile in it must be removable (as in the Sessions
      // dialog's destroy), whatever the renderer's view of the window says.
      const snapshot = await destroyMuxWindowChecked(
        terminalProviderFor(projectId),
        agentPanes,
        projectOfScope(projectId),
        requireString(req?.sessionId, 'sessionId'),
        requireString(req?.windowId, 'windowId'),
        // The daemon destroyed it: the record of a terminal window on another host leaves with it (P4.5).
        (window) => terminalRecorder?.closed(projectId, window.panes.map((p) => p.key)),
      );
      return snapshot;
    },
  );

  void setActiveProjectId; // reserved for future explicit active persistence paths
}
