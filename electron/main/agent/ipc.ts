/**
 * IPC for harness panels (experimental). Every request names its project and
 * agent id explicitly; nothing resolves through "the active project".
 */
import { BrowserWindow, dialog, ipcMain } from 'electron';
import { Channels } from '@shared/ipc/channels';
import {
  AGENT_TEXT_LIMIT,
  HARNESS_IDS,
  HARNESS_LABELS,
  type AgentAvailability,
  type AgentPushEvent,
  type AgentReply,
  type AgentSessionInfo,
  type HarnessId,
} from '@shared/agent/types';
import type { AgentStatusPush } from '@shared/agent/attention';
import type { AgentPanePlace } from '@shared/agent/panes';
import { isDangerousPermissionChoice, newlyDangerous, parseAgentPermissions, PERMISSION_SETTING } from '@shared/agent/permissions';
import { logger } from '../logger';
import { projectLogScope } from '../logScope';
import {
  checkConsent,
  LOCAL_SCOPE,
  type ConsentScope,
  consentedRoot,
  listConsent,
  recordConsent,
  removeConsent,
  type ConsentStore,
} from './consent';
import type { BrokerAgentManager, PaneRef } from './brokerManager';
import { prepareImages, registerAgentImageIpc } from './images';
import type { MuxAgentPanes } from './muxPanes';
import type { NeedNotifier } from './notify';
import type { SessionRestorer } from './restore';
import { ForkFailed, forkTitle } from './fork';
import { listEarlierSessions, runSessionAction } from './sessionActions';
import type { TerminalCaveats } from './terminalHolds';
import { runRewind, type RewindConfirm } from './rewind';
import { isRewindPoint } from '@shared/agent/types';
import type { AgentSessionAction } from '@shared/agent/sessionActions';
import { checkShellCommand } from '@shared/agent/shell';
import { checkMentionFiles, MENTION_QUERY_LIMIT } from '@shared/agent/mention';

export interface AgentIpcDeps {
  manager: BrokerAgentManager;
  /** Agent panes of a local cockpit-mux project: bind, reconcile, app-first close. */
  panes: MuxAgentPanes;
  getWindow: () => BrowserWindow | null;
  send: (push: AgentPushEvent) => void;
  /** The per-host attention feed (`evt:agent-status`). */
  sendStatus: (push: AgentStatusPush) => void;
  probe: () => Promise<AgentAvailability>;
  /** Prior sessions of a harness for a directory on this machine (reads only); `archived`: only the archived ones. */
  listSessions: (harness: HarnessId, cwd: string, opts?: { archived?: boolean }) => Promise<AgentSessionInfo[]>;
  /** Archive, unarchive or delete a prior session on this machine (sessionActions.ts checked it first). */
  sessionAction: (harness: HarnessId, cwd: string, id: string, action: AgentSessionAction, archived: boolean) => Promise<void>;
  /** Throws unless `projectId` is a live session (local or remote). */
  assertLiveProject: (projectId: string) => void;
  /** Whether the project runs on another host. */
  isRemote: (projectId: string) => boolean;
  /** Where the project's directories live, for the consent record. */
  consentScope: (projectId: string) => ConsentScope;
  /** The app's own settings file: where per-directory consent is kept. */
  consentStore: ConsentStore;
  /** Whether the project is a live, connected session right now (not merely known). */
  isConnected: (projectId: string) => boolean;
  /** Raises the OS notification of a new need. */
  notifier: NeedNotifier;
  /** The project's remembered agent tabs: started again once per connection, and listed with the helper's. */
  restorer: Pick<SessionRestorer, 'restore' | 'tabs'>;
  /** Every remembered, not closed agent session of this profile, any project and host (throws when not known). */
  heldSessions: () => Array<{ harness: string; sessionId: string; agentId?: string }>;
  /** Every harness window of this profile's cockpit-mux daemon, any project (rejects when it cannot be read). */
  terminalSessions: () => Promise<Array<{ harness: string; sessionId: string }>>;
  /** Which terminal tabs main did not read may hold the session (the delete dialog says so). */
  terminalCaveats: () => Promise<TerminalCaveats>;
  /** Main's confirm of an earlier session's delete (default: `confirmDeleteDialog`, a native dialog naming it). */
  confirmSessionDelete?: (harness: HarnessId, session: AgentSessionInfo, cwd: string) => Promise<boolean>;
  /** Main's confirm of a rewind (default: `confirmRewindDialog`, a native dialog saying what changes). */
  confirmRewind?: (text: RewindConfirm) => Promise<boolean>;
}

/**
 * Harness-provided text for a native dialog: one plain line, at most `max` characters. Control, format and invisible
 * characters (bidi marks and isolates, zero-width, word joiner, soft hyphen, Arabic letter mark, BOM) are removed.
 */
const dialogText = (v: string, max = 200): string =>
  v
    // eslint-disable-next-line no-control-regex -- control characters are what is removed
    .replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/**
 * The line every delete and rewind dialog carries: what no terminal backend lets main see. A cockpit-mux window is counted by
 * the session it was started with only.
 */
export const TERMINAL_STANDING_CAVEAT =
  'The cockpit cannot see a session a terminal tab reached on its own: one started at a shell prompt, a new Codex window, or one switched to inside the harness (such as /resume or /clear). If it is open in one, close that tab first.';

/**
 * The caveat a delete or rewind dialog carries while a session-per-tab terminal tab may run a harness: main reads the harness
 * windows of the cockpit-mux backend only.
 */
export const TERMINAL_TAB_CAVEAT =
  'The cockpit does not detect a session open in a session-per-tab terminal tab (of any project). If it is open in one, close that tab first.';

/** The caveat while no cockpit-mux daemon answers but its store is kept: a harness in one of its windows may run. */
export const MUX_STOPPED_CAVEAT =
  'The cockpit-mux daemon is not running, so its terminal tabs were not checked: a session started in one may still be running, and the tab may offer to resume it.';

/** The dialog's terminal caveats: the standing one, and each backend one that applies or cannot be decided. */
async function caveatLines(caveats: () => Promise<TerminalCaveats>): Promise<string[]> {
  const found = await caveats().catch(() => ({ sessionPerTab: true, muxStopped: true }));
  return [
    TERMINAL_STANDING_CAVEAT,
    ...(found.sessionPerTab ? [TERMINAL_TAB_CAVEAT] : []),
    ...(found.muxStopped ? [MUX_STOPPED_CAVEAT] : []),
  ];
}

/**
 * Main's own confirm of an earlier session's delete: a native dialog on the asking window that names the session
 * (title, id) and its directory, says the delete cannot be undone, and carries the terminal-tab caveats that apply.
 * Cancel is the default and the Escape answer; only "Delete permanently" deletes.
 */
async function confirmDeleteDialog(
  win: BrowserWindow | null,
  harness: HarnessId,
  session: AgentSessionInfo,
  cwd: string,
  caveats: string[],
): Promise<boolean> {
  const recent = Date.now() - session.updatedAt < RECENT_MS;
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: ['Cancel', 'Delete permanently'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    message: `Delete "${dialogText(session.title) || 'Untitled session'}" permanently?`,
    detail:
      `${HARNESS_LABELS[harness]} session ${session.id} in ${dialogText(cwd, 400)}. Its conversation is removed and this cannot be undone.` +
      caveats.map((line) => `\n\n${line}`).join('') +
      (recent ? '\n\nThis session was active a moment ago: it may still be open somewhere, and would keep writing to it.' : ''),
  };
  const r = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return r.response === 1;
}

/**
 * Main's own confirm of a rewind (`rewind.ts` wrote the text): a native dialog on the asking window. Cancel is the
 * default and the Escape answer; only the rewind's own button rewinds.
 */
async function confirmRewindDialog(win: BrowserWindow | null, text: RewindConfirm): Promise<boolean> {
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: ['Cancel', text.button],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    message: text.message,
    detail: text.detail,
  };
  const r = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  return r.response === 1;
}

/** A session touched this recently may still be open in a terminal. */
const RECENT_MS = 5 * 60_000;

/** The window an IPC request came from, when it is one. */
function senderWindow(e: unknown): BrowserWindow | null {
  const sender = (e as { sender?: Electron.WebContents } | null)?.sender;
  try {
    return sender ? BrowserWindow.fromWebContents(sender) : null;
  } catch {
    return null;
  }
}

function str(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.length === 0) throw new Error(`invalid ${name}`);
  return v;
}

function harnessId(v: unknown): HarnessId {
  if (!HARNESS_IDS.includes(v as HarnessId)) throw new Error('invalid harness');
  return v as HarnessId;
}

function answersOf(v: unknown): Record<string, string[]> {
  const entries = v && typeof v === 'object' && !Array.isArray(v) ? Object.entries(v) : null;
  if (!entries || !entries.every(([, a]) => Array.isArray(a) && a.every((x) => typeof x === 'string'))) {
    throw new Error('invalid answers');
  }
  return Object.fromEntries(entries) as Record<string, string[]>;
}

/** A daemon pane id as the renderer read it from the topology: short, printable, no separators of another protocol. */
const PANE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

function placeOf(v: unknown): AgentPanePlace | undefined {
  if (v === undefined) return undefined;
  const p = v as Partial<AgentPanePlace> | null;
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error('invalid place');
  if (Object.keys(p).some((k) => k !== 'paneId' && k !== 'direction')) throw new Error('invalid place');
  const direction = p.direction;
  if (direction !== undefined && direction !== 'horizontal' && direction !== 'vertical') throw new Error('invalid place');
  const paneId = str(p.paneId, 'place.paneId');
  if (!PANE_ID_RE.test(paneId)) throw new Error('invalid place.paneId');
  return { paneId, ...(direction ? { direction } : {}) };
}

function paneRef(req: Partial<PaneRef> | undefined): PaneRef {
  return {
    projectId: str(req?.projectId, 'projectId'),
    agentId: str(req?.agentId, 'agentId'),
  };
}

export function registerAgentIpc(deps: AgentIpcDeps): void {
  const { manager } = deps;
  manager.setListener(deps.send);
  manager.setStatusListener(deps.sendStatus);
  // A session's harness session id is kept for its resume path (Codex reports it only later).
  manager.setSessionListener((ref, sessionId) => deps.panes.noteSession(ref, sessionId));
  /**
   * Start again, in the background, the project's remembered sessions whose broker is gone (once per connection;
   * every caller shares the pass, and the first one to ask starts it). Nothing waits for it: the sessions it starts
   * are `restoring` from this call on, and each one's tab turns running or not running through the status push when
   * its start settles. A pass that fails is logged by the restorer and tried again by the next call.
   */
  const restoreInBackground = (projectId: string): void => void deps.restorer.restore(projectId).catch(() => undefined);
  registerAgentImageIpc(deps.getWindow);

  ipcMain.handle(Channels.agentChooseDir, async (_e, req: { defaultPath?: string }) => {
    const win = deps.getWindow();
    const options: Electron.OpenDialogOptions = {
      title: 'Directory for the agent',
      properties: ['openDirectory'],
      ...(typeof req?.defaultPath === 'string' && req.defaultPath ? { defaultPath: req.defaultPath } : {}),
    };
    const res = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
    return { path: res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0]! };
  });

  /** The scope of a request: a project's host when one is named, this machine otherwise. */
  const scopeOf = (projectId: unknown): ConsentScope => {
    if (projectId === undefined) return LOCAL_SCOPE;
    const id = str(projectId, 'projectId');
    deps.assertLiveProject(id);
    return deps.consentScope(id);
  };
  ipcMain.handle(Channels.agentConsentCheck, (_e, req: { harness?: string; dir?: string; projectId?: string }) =>
    checkConsent(deps.consentStore, harnessId(req?.harness), str(req?.dir, 'dir'), scopeOf(req?.projectId)),
  );
  ipcMain.handle(Channels.agentConsentRecord, async (_e, req: { harness?: string; dir?: string; projectId?: string }) => ({
    path: await recordConsent(deps.consentStore, harnessId(req?.harness), str(req?.dir, 'dir'), scopeOf(req?.projectId)),
  }));
  ipcMain.handle(Channels.agentConsentList, async () => ({ entries: await listConsent(deps.consentStore) }));
  ipcMain.handle(Channels.agentConsentRemove, async (_e, req: { harness?: string; path?: string }) => {
    removeConsent(deps.consentStore, harnessId(req?.harness), str(req?.path, 'path'));
    return { entries: await listConsent(deps.consentStore) };
  });

  ipcMain.handle(Channels.agentAvailability, async (_e, req: { projectId?: string }) => {
    const projectId = str(req?.projectId, 'projectId');
    deps.assertLiveProject(projectId);
    // The host's own CLIs are not probed from here: a start reports one that is missing.
    if (deps.isRemote(projectId)) {
      return { availability: Object.fromEntries(HARNESS_IDS.map((h) => [h, { available: true }])) as AgentAvailability };
    }
    return { availability: await deps.probe() };
  });

  // Notices about the config file (an unknown item, a rejected file) are logged once per project and text.
  const seenStatusNotices = new Set<string>();
  ipcMain.handle(Channels.agentHarnessStatus, async (_e, req: { projectId?: string }) => {
    const projectId = str(req?.projectId, 'projectId');
    deps.assertLiveProject(projectId);
    const parsed = await manager.harnessStatus(projectId);
    for (const notice of parsed.notices) {
      if (seenStatusNotices.has(`${projectId} ${notice}`)) continue;
      seenStatusNotices.add(`${projectId} ${notice}`);
      console.warn(`[agent] harness status config: ${notice}`);
    }
    return parsed;
  });

  // The earlier sessions and what each offers: sessionActions.ts (main gates the actions, never the renderer).
  const hold = {
    brokers: (projectId: string) => manager.brokerSessions(projectId),
    remembered: () => deps.heldSessions(),
    terminals: () => deps.terminalSessions(),
    starting: (harness: HarnessId, sessionId: string) => manager.resumeStarting(harness, sessionId),
  };
  const listLocal = (h: HarnessId, dir: string, opts: { archived: boolean }) => deps.listSessions(h, dir, opts);
  const listHost = (id: string, h: HarnessId, dir: string, opts: { archived: boolean }) => manager.hostSessions(id, h, dir, opts);
  ipcMain.handle(
    Channels.agentListSessions,
    async (_e, req: { projectId?: string; harness?: string; cwd?: string; archived?: boolean }) => {
      const projectId = str(req?.projectId, 'projectId');
      const harness = harnessId(req?.harness);
      const cwd = str(req?.cwd, 'cwd');
      deps.assertLiveProject(projectId);
      const sessions = await listEarlierSessions(
        {
          isRemote: deps.isRemote,
          listLocal,
          listHost,
          markCockpit: (id, h, found) => manager.markCockpit(id, h, found),
          ...hold,
          consentStore: deps.consentStore,
          consentScope: deps.consentScope,
        },
        { projectId, harness, cwd, archived: req?.archived === true },
      );
      return { sessions };
    },
  );

  ipcMain.handle(
    Channels.agentSessionAction,
    async (
      e,
      req: { projectId?: string; harness?: string; cwd?: string; sessionId?: unknown; action?: unknown; archived?: unknown },
    ) => {
      const projectId = str(req?.projectId, 'projectId');
      const harness = harnessId(req?.harness);
      const cwd = str(req?.cwd, 'cwd');
      deps.assertLiveProject(projectId);
      const outcome = await runSessionAction(
        {
          isRemote: deps.isRemote,
          listLocal,
          listHost,
          ...hold,
          // On the window that asked (else the app's window).
          confirmDelete:
            deps.confirmSessionDelete ??
            (async (h, session, dir) =>
              confirmDeleteDialog(senderWindow(e) ?? deps.getWindow(), h, session, dir, await caveatLines(deps.terminalCaveats))),
          actLocal: deps.sessionAction,
          actHost: (id, r) => manager.hostSessionAction(id, r),
        },
        { projectId, harness, cwd, sessionId: req?.sessionId, action: req?.action, archived: req?.archived },
      );
      return outcome === 'cancelled' ? { ok: true as const, cancelled: true as const } : { ok: true as const };
    },
  );

  ipcMain.handle(
    Channels.agentStart,
    async (_e, req: { projectId?: string; cwd?: string; harness?: string; resume?: string; title?: string; place?: unknown }) => {
      const projectId = str(req?.projectId, 'projectId');
      const harness = harnessId(req?.harness);
      const cwd = str(req?.cwd, 'cwd');
      deps.assertLiveProject(projectId);
      // Consent is enforced here, not in the renderer: a refused start spawns nothing.
      const root = await consentedRoot(deps.consentStore, harness, cwd, deps.consentScope(projectId));
      // The session may have gone while the directory was checked.
      deps.assertLiveProject(projectId);
      const resume = req?.resume === undefined ? undefined : str(req.resume, 'resume');
      if (resume !== undefined && !/^[A-Za-z0-9_-]{8,128}$/.test(resume)) throw new Error('invalid resume id');
      const title = (typeof req?.title === 'string' ? req.title : '').replace(/\s+/g, ' ').trim().slice(0, 200);
      const place = placeOf(req?.place);
      const agentId = await manager.start({
        projectId,
        harness,
        root,
        title: title || HARNESS_LABELS[harness],
        ...(resume ? { resume } : {}),
      });
      // The host exists now; a pane is placed for it (a no-op off the local mux; a failure never fails the start).
      // Whether it has a conversation is not claimed here: a resume id alone does not prove one, so the pane layer
      // carries `conversed` over only from the resumed session's own facts.
      await deps.panes.bind({ projectId, agentId }, place, { harness, cwd: root, sessionId: resume ?? null });
      const scope = projectLogScope(projectId);
      logger.info(`${HARNESS_LABELS[harness]} agent session started`, {
        context: 'agent',
        event: 'agent.session.started',
        // The tab the session is: "Go to window" in the Logs view selects it.
        ...(scope ? { scope: { ...scope, window: agentId, windowKind: 'agent' as const, windowName: title || HARNESS_LABELS[harness] } } : {}),
      });
      return { agentId };
    },
  );

  /**
   * The project's agent tabs, at once: the sessions the helper lists and the remembered ones it does not, those being
   * started again shown restoring (`restore.ts`, which this starts in the background) and the rest not running (the
   * tab says why and offers a restart). A helper that cannot be asked rejects: the tab list is then not known.
   */
  ipcMain.handle(Channels.agentList, async (_e, req: { projectId?: string }) => {
    const projectId = str(req?.projectId, 'projectId');
    deps.assertLiveProject(projectId);
    restoreInBackground(projectId);
    return { hosts: deps.restorer.tabs(projectId, await manager.listed(projectId)) };
  });

  ipcMain.handle(Channels.agentAttach, (_e, req: Partial<PaneRef>) => {
    const ref = paneRef(req);
    deps.assertLiveProject(ref.projectId);
    if (!deps.isConnected(ref.projectId)) throw new Error(`project is not connected: ${ref.projectId}`);
    manager.attach(ref);
    return { ok: true as const };
  });

  /** Main stops a host that still listens and starts the new one itself. */
  ipcMain.handle(Channels.agentRestart, async (_e, req: Partial<PaneRef>) => {
    const ref = paneRef(req);
    deps.assertLiveProject(ref.projectId);
    await manager.restart(ref, (harness, root) => consentedRoot(deps.consentStore, harness, root, deps.consentScope(ref.projectId)));
    return { ok: true as const };
  });

  /** A person closed the tab: the only request that ends a session for good. */
  ipcMain.handle(Channels.agentClose, async (_e, req: Partial<PaneRef>) => {
    const ref = paneRef(req);
    // App-first: the session is stopped before its pane is destroyed.
    await deps.panes.close(ref);
    return { ok: true as const };
  });

  /** The host's answer goes back to the view that issued the command. */
  const replied = async (reply: Promise<AgentReply>): Promise<{ note?: string }> => {
    const { ok, error, note } = await reply;
    if (!ok) throw new Error(error ?? 'the agent session refused the command');
    return note ? { note } : {};
  };

  ipcMain.handle(Channels.agentSend, async (_e, req: Partial<PaneRef> & { text?: string; images?: unknown }) => {
    const ref = paneRef(req);
    const text = str(req?.text, 'text');
    // Checked again here (type by the bytes, sizes, count) and given main's thumbnail; never logged.
    const images = req?.images === undefined ? [] : prepareImages(req.images);
    const answer = await replied(images.length ? manager.send(ref, text, images) : manager.send(ref, text));
    // The harness took a turn: an ended pane of this session can resume a conversation (kept for placed agents only).
    deps.panes.noteTurn(ref);
    return answer;
  });

  /** Resolves with the full text taken back, for the composer; rejects with why it was refused. */
  ipcMain.handle(Channels.agentQueueCancel, async (_e, req: Partial<PaneRef> & { queueId?: string }) => {
    const ref = paneRef(req);
    const { ok, error, text, images } = await manager.cancelQueued(ref, str(req?.queueId, 'queueId'));
    if (!ok) throw new Error(error ?? 'the agent session refused the command');
    return { text: text ?? '', ...(images?.length ? { images } : {}) };
  });

  ipcMain.handle(Channels.agentQueueSendNow, async (_e, req: Partial<PaneRef> & { queueId?: string }) => {
    const ref = paneRef(req);
    await replied(manager.sendQueuedNow(ref, str(req?.queueId, 'queueId')));
    return {};
  });

  /** Resolves with how many queued messages went into the running turn together; rejects with why it was refused. */
  ipcMain.handle(Channels.agentQueueSendAllNow, async (_e, req: Partial<PaneRef>) => {
    const ref = paneRef(req);
    const { ok, error, sent } = await manager.sendAllQueuedNow(ref);
    if (!ok) throw new Error(error ?? 'the agent session refused the command');
    return { sent: typeof sent === 'number' ? sent : 0 };
  });

  ipcMain.handle(Channels.agentInterrupt, (_e, req: Partial<PaneRef>) => {
    const ref = paneRef(req);
    return replied(manager.interrupt(ref));
  });

  ipcMain.handle(Channels.agentRename, (_e, req: Partial<PaneRef> & { name?: string }) => {
    const ref = paneRef(req);
    return replied(manager.rename(ref, str(req?.name, 'name')));
  });

  ipcMain.handle(Channels.agentCompact, (_e, req: Partial<PaneRef> & { instructions?: unknown }) => {
    const ref = paneRef(req);
    const instructions = req?.instructions;
    if (instructions === undefined) return replied(manager.compact(ref));
    if (typeof instructions !== 'string' || instructions.length > AGENT_TEXT_LIMIT) throw new Error('invalid instructions');
    return replied(instructions.trim() ? manager.compact(ref, instructions.trim()) : manager.compact(ref));
  });

  ipcMain.handle(Channels.agentGoal, (_e, req: Partial<PaneRef> & { action?: unknown; objective?: string }) => {
    const ref = paneRef(req);
    const action = req?.action;
    if (action !== 'set' && action !== 'clear' && action !== 'get' && action !== 'resume') throw new Error('invalid goal action');
    return replied(action === 'set' ? manager.goal(ref, action, str(req?.objective, 'objective')) : manager.goal(ref, action));
  });

  ipcMain.handle(Channels.agentEarlierHistory, (_e, req: Partial<PaneRef>) => replied(manager.earlierHistory(paneRef(req))));

  ipcMain.handle(Channels.agentSetModel, (_e, req: Partial<PaneRef> & { model?: string }) => {
    const ref = paneRef(req);
    return replied(manager.setModel(ref, str(req?.model, 'model')));
  });

  ipcMain.handle(
    Channels.agentSetSetting,
    async (_e, req: Partial<PaneRef> & { setting?: string; value?: string; confirmed?: boolean }) => {
      const ref = paneRef(req);
      const setting = str(req?.setting, 'setting');
      const value = str(req?.value, 'value');
      // A mode that runs tools with no approval or no sandbox (for Codex: a preset or custom value
      // with any such part, or one that is not known): only when the user confirmed it, and only in
      // a directory they approved for the harness (checked here, never in the renderer).
      if (isDangerousPermissionChoice(setting, value)) {
        if (req?.confirmed !== true) throw new Error('this permission mode needs an explicit confirmation');
        const snap = manager.snapshot(ref);
        if (!snap?.harness || !snap.cwd) throw new Error('this agent session is not attached');
        deps.assertLiveProject(ref.projectId);
        await consentedRoot(deps.consentStore, snap.harness, snap.cwd, deps.consentScope(ref.projectId));
      }
      // Pi's tools are launch arguments: the level is changed by restarting Pi on the same session, with the
      // directory checked again before it starts.
      if (setting === PERMISSION_SETTING.pi && manager.snapshot(ref)?.harness === 'pi') {
        deps.assertLiveProject(ref.projectId);
        return replied(
          manager.setToolAccess(ref, value, (harness, root) => consentedRoot(deps.consentStore, harness, root, deps.consentScope(ref.projectId))),
        );
      }
      // agy: Skip permissions is a launch flag, so entering or leaving it restarts agy on the same session (the manager
      // routes a plain mode to the adapter), with the directory checked again before it starts.
      if (setting === PERMISSION_SETTING.agy && manager.snapshot(ref)?.harness === 'agy') {
        deps.assertLiveProject(ref.projectId);
        return replied(
          manager.setAgyLevel(ref, value, (harness, root) => consentedRoot(deps.consentStore, harness, root, deps.consentScope(ref.projectId))),
        );
      }
      return replied(manager.setSetting(ref, setting, value));
    },
  );

  // The Preferences permission defaults. settings:set refuses a dangerous one; here a value that is
  // dangerous and new needs the user's explicit confirm.
  ipcMain.handle(Channels.agentSetPermissionDefaults, (_e, req: { permissions?: unknown; confirmed?: boolean }) => {
    const next = parseAgentPermissions(req?.permissions);
    if (!next) throw new Error('invalid agent permission defaults');
    if (newlyDangerous(next, deps.consentStore.load().agentPermissions).length > 0 && req?.confirmed !== true) {
      throw new Error('this permission default needs an explicit confirmation');
    }
    return { settings: deps.consentStore.save({ agentPermissions: next }) };
  });

  ipcMain.handle(Channels.agentMcp, (_e, req: Partial<PaneRef> & { server?: string; action?: string }) => {
    const ref = paneRef(req);
    const action = req?.action;
    if (action !== 'enable' && action !== 'disable' && action !== 'reconnect' && action !== 'sign-in') throw new Error('invalid action');
    return replied(manager.mcpAction(ref, str(req?.server, 'server'), action));
  });

  ipcMain.handle(
    Channels.agentApprove,
    (_e, req: Partial<PaneRef> & { requestId?: string; choiceId?: string; message?: string }) => {
      const ref = paneRef(req);
      return replied(
        manager.approve(
          ref,
          str(req?.requestId, 'requestId'),
          str(req?.choiceId, 'choiceId'),
          typeof req?.message === 'string' && req.message ? req.message : undefined,
        ),
      );
    },
  );

  ipcMain.handle(Channels.agentAnswer, (_e, req: Partial<PaneRef> & { requestId?: string; answers?: unknown }) => {
    const ref = paneRef(req);
    const requestId = str(req?.requestId, 'requestId');
    return replied(manager.answer(ref, requestId, answersOf(req?.answers)));
  });

  ipcMain.handle(Channels.agentDecline, (_e, req: Partial<PaneRef> & { requestId?: string }) => {
    const ref = paneRef(req);
    return replied(manager.decline(ref, str(req?.requestId, 'requestId')));
  });

  /**
   * The project's attention feed: attach to every host the registry lists and return what
   * each is doing now (a remote project's are the host's).
   */
  ipcMain.handle(Channels.agentStatusWatch, async (_e, req: { projectId?: string }) => {
    const projectId = str(req?.projectId, 'projectId');
    deps.assertLiveProject(projectId);
    // A late call after the project detached (disconnect) must not re-attach every host.
    if (!deps.isConnected(projectId)) throw new Error(`project is not connected: ${projectId}`);
    // The sessions being started again are attached by the restore and reach the feed as restoring.
    restoreInBackground(projectId);
    const statuses = await manager.watchProject(projectId);
    // A connect or a reconnect: line the project's agent panes up with the sessions just found (publishes the result).
    // A failure is logged there and leaves the renderer's last report standing.
    void deps.panes.reconcile(projectId).catch(() => undefined);
    return { statuses };
  });

  /** Local mux only: the explicit form of the reconcile above; resolves with the report (also pushed). */
  ipcMain.handle(Channels.agentPanesReconcile, async (_e, req: { projectId?: string }) => {
    const projectId = str(req?.projectId, 'projectId');
    deps.assertLiveProject(projectId);
    if (!deps.isConnected(projectId)) throw new Error(`project is not connected: ${projectId}`);
    // A pane whose session is being started again is reported live meanwhile, never ended (its Resume would start a
    // second); the restore reconciles again once its pass settled.
    restoreInBackground(projectId);
    return deps.panes.reconcile(projectId);
  });

  /** The renderer decided this is a new need; main re-checks the setting and shows the text it was given. */
  ipcMain.handle(Channels.agentNotifyNeed, (_e, req: Partial<PaneRef> & { title?: string; body?: string }) => {
    const ref = paneRef(req);
    deps.assertLiveProject(ref.projectId);
    const text = { title: str(req?.title, 'title'), body: typeof req?.body === 'string' ? req.body : '' };
    return { shown: deps.notifier.show(ref, text) };
  });

  ipcMain.handle(Channels.agentSnapshot, (_e, req: Partial<PaneRef>) => {
    const ref = paneRef(req);
    return { snapshot: manager.snapshot(ref) };
  });

  /** `@` mention: the session's host searches its directory; only checked relative paths come back, never contents. */
  ipcMain.handle(Channels.agentFiles, async (_e, req: Partial<PaneRef> & { query?: unknown }) => {
    const ref = paneRef(req);
    if (typeof req?.query !== 'string' || req.query.length > MENTION_QUERY_LIMIT) throw new Error('invalid query');
    const { ok, error, files, truncated } = await manager.searchFiles(ref, req.query);
    if (!ok) throw new Error(error ?? 'the agent session refused the command');
    return { files: checkMentionFiles(files), truncated: truncated === true };
  });

  ipcMain.handle(Channels.agentSubagentStop, (_e, req: Partial<PaneRef> & { itemId?: string }) => {
    const ref = paneRef(req);
    return replied(manager.stopSubagent(ref, str(req?.itemId, 'itemId')));
  });

  /**
   * The user's own `!command` (docs/design/agent-pane-controls.md "Shell escape"): the harness runs it with no sandbox
   * and full access, so only after the pane's confirm, as one plain line, in a directory the user approved for the
   * harness (checked here, never in the renderer). The command is never logged.
   */
  ipcMain.handle(Channels.agentShell, async (_e, req: Partial<PaneRef> & { command?: unknown; excludeFromContext?: unknown; confirmed?: unknown }) => {
    const ref = paneRef(req);
    if (req?.confirmed !== true) throw new Error('a shell command needs an explicit confirmation');
    const checked = checkShellCommand(req?.command);
    if ('refused' in checked) throw new Error(checked.refused);
    const exclude = req?.excludeFromContext;
    if (exclude !== undefined && typeof exclude !== 'boolean') throw new Error('invalid excludeFromContext');
    const snap = manager.snapshot(ref);
    if (!snap?.harness || !snap.cwd) throw new Error('this agent session is not attached');
    deps.assertLiveProject(ref.projectId);
    await consentedRoot(deps.consentStore, snap.harness, snap.cwd, deps.consentScope(ref.projectId));
    return replied(manager.shell(ref, checked.command, exclude === true));
  });

  /**
   * A new tab forked from a session (`fork.ts`): main takes the directory, harness and session from the source itself
   * (the renderer names only the tab), consent is checked there again, and the new session gets its own pane (a new
   * window on the local mux), as a start does.
   */
  ipcMain.handle(Channels.agentFork, async (_e, req: Partial<PaneRef> & { title?: unknown }) => {
    const ref = paneRef(req);
    deps.assertLiveProject(ref.projectId);
    const named = (typeof req?.title === 'string' ? req.title : '').replace(/\s+/g, ' ').trim().slice(0, 180);
    const snap = manager.snapshot(ref);
    const title = forkTitle(named, snap?.harness ? HARNESS_LABELS[snap.harness] : 'Agent');
    // A fork whose new session never ran leaves no tab: the manager stopped it; its resume facts go here.
    const dropFork = async (agentId: string): Promise<void> => {
      await deps.panes.close({ projectId: ref.projectId, agentId }).catch((err: unknown) =>
        logger.warn(`a failed fork was not closed: ${err instanceof Error ? err.message : String(err)}`, { context: 'agent' }),
      );
    };
    let forked: Awaited<ReturnType<typeof manager.fork>>;
    try {
      forked = await manager.fork(ref, title, (harness, root) =>
        consentedRoot(deps.consentStore, harness, root, deps.consentScope(ref.projectId)),
      );
    } catch (err) {
      if (err instanceof ForkFailed) await dropFork(err.agentId);
      throw err;
    }
    const next = { projectId: ref.projectId, agentId: forked.agentId };
    try {
      // The project may have gone while the fork started: its tab is not opened then.
      deps.assertLiveProject(ref.projectId);
    } catch (err) {
      await dropFork(forked.agentId);
      throw err;
    }
    await deps.panes.bind(next, undefined, { harness: forked.harness, cwd: forked.root, sessionId: null });
    const scope = projectLogScope(ref.projectId);
    logger.info(`${HARNESS_LABELS[forked.harness]} agent session forked`, {
      context: 'agent',
      event: 'agent.session.forked',
      ...(scope ? { scope: { ...scope, window: forked.agentId, windowKind: 'agent' as const, windowName: title } } : {}),
    });
    return { agentId: forked.agentId, harness: forked.harness, cwd: forked.root, title };
  });

  /**
   * Rewind a session to one of its messages (`rewind.ts`): the renderer names the pane and the point only; main
   * checks, dry-runs, asks with its own dialog, checks again and rewinds.
   */
  ipcMain.handle(Channels.agentRewind, async (e, req: Partial<PaneRef> & { point?: unknown }) => {
    const ref = paneRef(req);
    deps.assertLiveProject(ref.projectId);
    if (!isRewindPoint(req?.point)) throw new Error('invalid point');
    return runRewind(ref, req.point, {
      snapshot: (r) => manager.snapshot(r),
      command: (r, point, mode, expect) => manager.rewind(r, point, mode, expect),
      authorize: (harness, root) => consentedRoot(deps.consentStore, harness, root, deps.consentScope(ref.projectId)),
      otherHolders: (r, harness, sessionId) => manager.otherHolders(r, harness, sessionId),
      remembered: () => deps.heldSessions(),
      starting: (harness, sessionId) => manager.resumeStarting(harness, sessionId),
      terminals: () => deps.terminalSessions(),
      caveats: () => caveatLines(deps.terminalCaveats),
      remote: deps.isRemote(ref.projectId),
      confirm: deps.confirmRewind ?? ((text) => confirmRewindDialog(senderWindow(e) ?? deps.getWindow(), text)),
    });
  });
}
