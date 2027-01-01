/**
 * IPC for harness panels (experimental). Every request names its project and
 * agent id explicitly; nothing resolves through "the active project".
 *
 * The host of a request (docs/ARCHITECTURE.md "Agents on any host"): a request on an existing agent never names one;
 * main reads it from its own window record of that agent id (`agentHost`), so a renderer cannot point a call at
 * another host. A request that names no agent (a start, a consent check or record, a listing, the status feed) may
 * name a host explicitly; absent means the project folder's host, and a named one must be a host the project has a
 * live presence on (`namedHost`), checked here before consent is read and before anything spawns.
 */
import { BrowserWindow, dialog, ipcMain } from 'electron';
import { Channels } from '@shared/ipc/channels';
import {
  AGENT_TEXT_LIMIT,
  HARNESS_IDS,
  HARNESS_LABELS,
  type AgentAvailability,
  type HarnessAvailability,
  type AgentPushEvent,
  type AgentReply,
  type AgentSessionInfo,
  type HarnessId,
} from '@shared/agent/types';
import type { AgentStatusPush } from '@shared/agent/attention';
import type { AgentPanePlace } from '@shared/agent/panes';
import {
  ASK_PERMISSIONS,
  isDangerousPermissionChoice,
  newlyDangerous,
  parseAgentPermissions,
  PERMISSION_SETTING,
  type AgentPermissions,
} from '@shared/agent/permissions';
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
import type { DefaultsNotice } from './permissionDefaultsNotice';
import { ForkFailed, forkTitle } from './fork';
import { listEarlierSessions, runSessionAction } from './sessionActions';
import type { TerminalCaveats } from './terminalHolds';
import { runRewind, type RewindConfirm } from './rewind';
import { isRewindPoint } from '@shared/agent/types';
import type { AgentSessionAction } from '@shared/agent/sessionActions';
import { checkShellCommand } from '@shared/agent/shell';
import { cdTarget, realCdPath } from './changeDirectory';
import { checkMentionFiles, MENTION_QUERY_LIMIT } from '@shared/agent/mention';
import { checkStartApproval, startChoiceRefusal } from '@shared/agent/startOptions';
import { claudeSdkReason, type ClaudeSdkState } from '@shared/agent/claudeSdk';
import { LAUNCH_PROFILE_GENERATION, LAUNCH_PROFILE_KEY, supportsNamedLaunchProfile, type LaunchProfilePreview, type LaunchProfileSelection } from '@shared/agent/launchProfiles';
import type { ResolvedAgentLaunch } from './brokerManager';
import { ProfileSignIn, watchSignInOwner } from './profileSignIn';
import { openUrlExternally } from './host/elicitation';

export interface AgentIpcDeps {
  manager: BrokerAgentManager;
  previewLaunchProfile?: (projectId: string, hostId?: string, override?: string) => Promise<LaunchProfilePreview | null>;
  resolveLaunch?: (projectId: string, hostId: string | undefined, harness: HarnessId, selection?: LaunchProfileSelection) => Promise<ResolvedAgentLaunch>;
  ordinaryReplacement?: (projectId: string, hostId: string | undefined, agentId: string, paneId: string, harness: HarnessId, cwd: string, resume?: string) => Promise<ResolvedAgentLaunch>;
  assertTerminalSwitch?: (projectId: string, agentId: string) => void;
  /** Agent panes of a local cockpit-mux project: bind, reconcile, app-first close. */
  panes: MuxAgentPanes;
  getWindow: () => BrowserWindow | null;
  send: (push: AgentPushEvent) => void;
  /** The per-host attention feed (`evt:agent-status`). */
  sendStatus: (push: AgentStatusPush) => void;
  probe: () => Promise<AgentAvailability>;
  /**
   * Anthropic's Claude Agent SDK in the app's profile: its state (a session on another host runs on it too, in this
   * app) and the Install / Retry action, which asks in main's own dialog. Absent: always installed (development).
   */
  claudeSdk?: { state(): ClaudeSdkState; install(): Promise<ClaudeSdkState> };
  /** Prior sessions of a harness for a directory on this machine (reads only); `archived`: only the archived ones. */
  listSessions: (harness: HarnessId, cwd: string, opts?: { archived?: boolean }) => Promise<AgentSessionInfo[]>;
  /** Archive, unarchive or delete a prior session on this machine (sessionActions.ts checked it first). */
  sessionAction: (harness: HarnessId, cwd: string, id: string, action: AgentSessionAction, archived: boolean) => Promise<void>;
  /** Throws unless the project's presence on the host (absent: its folder's host) is a live session. */
  assertLiveProject: (projectId: string, hostId?: string) => void;
  /** Whether that presence is on another computer than this one. */
  isRemote: (projectId: string, hostId?: string) => boolean;
  /** Where that presence's directories live, for the consent record. */
  consentScope: (projectId: string, hostId?: string) => ConsentScope;
  /** The app's own settings file: where per-directory consent is kept. */
  consentStore: ConsentStore;
  /** Whether that presence is a live, connected session right now (not merely known). */
  isConnected: (projectId: string, hostId?: string) => boolean;
  /**
   * How a host a request names is addressed: undefined for the project folder's own host, the host id for another
   * host the project has a live presence on, null for any other (unlisted, or not connected for this project: the
   * request is refused). Absent: no host but the project folder's can be named.
   */
  namedHost?: (projectId: string, hostId: string) => string | undefined | null;
  /**
   * The host an agent runs on when it is not the project folder's: the host main's own window record of that agent
   * id names; undefined on the project folder's host. Absent: every agent is on the project folder's host.
   */
  agentHost?: (ref: PaneRef) => string | undefined;
  /** Raises the OS notification of a new need. */
  notifier: NeedNotifier;
  /** The project's remembered agent tabs: started again once per connection, and listed with the helper's. */
  restorer: Pick<SessionRestorer, 'restore' | 'tabs'>;
  /** Every remembered, not closed agent session of this profile, any project and host (throws when not known). */
  heldSessions: () => Array<{ harness: string; sessionId: string; agentId?: string }>;
  namedRewindHolds?: (ref: PaneRef) => Promise<{
    namespace: string;
    remembered: AgentIpcDeps['heldSessions'];
    revalidate: () => void;
  } | undefined>;
  /** Every harness window of this profile's cockpit-mux daemon, any project (rejects when it cannot be read). */
  terminalSessions: () => Promise<Array<{ harness: string; sessionId: string }>>;
  /** Which terminal tabs main did not read may hold the session (the delete dialog says so). */
  terminalCaveats: () => Promise<TerminalCaveats>;
  /**
   * The harness windows of the cockpit-mux daemon on the host of a REMOTE presence (asked only when `isRemote`).
   * Rejects when not known; a daemon that does not run holds nothing.
   */
  hostTerminalSessions: (projectId: string, hostId?: string) => Promise<Array<{ harness: string; sessionId: string }>>;
  /** That host's daemon is stopped with its store kept. */
  hostMuxStopped: (projectId: string, hostId?: string) => Promise<boolean>;
  /** Whether grok is on the host of a remote presence. Never rejects. */
  hostGrok: (projectId: string, hostId?: string) => Promise<HarnessAvailability>;
  /** Main's confirm of an earlier session's delete (default: `confirmDeleteDialog`, a native dialog naming it). */
  confirmSessionDelete?: (harness: HarnessId, session: AgentSessionInfo, cwd: string) => Promise<boolean>;
  /** Main's confirm of a rewind (default: `confirmRewindDialog`, a native dialog saying what changes). */
  confirmRewind?: (text: RewindConfirm) => Promise<boolean>;
  /** The per-harness Preferences default a start's approval is compared with (Ask when absent). */
  permissionDefaults?: () => AgentPermissions;
  /** The one-time notice of the converted permission defaults (none when absent). */
  defaultsNotice?: DefaultsNotice;
  /** The host of the project's own folder (`local` or a host id), or null when it has none. */
  homeHostOf?: (projectId: string) => string | null;
  /**
   * A session was started in `root` (its real path) for the project: it becomes a recent folder of its host
   * (`hostId`: the host it started on when that is not the project folder's).
   */
  folderUsed?: (projectId: string, root: string, hostId?: string) => void;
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
 * The line every delete and rewind dialog carries: what main cannot see of a terminal tab. A cockpit-mux window is
 * counted by the session it was started with only.
 */
export const TERMINAL_STANDING_CAVEAT =
  'The cockpit cannot see a session a terminal tab reached on its own: one started at a shell prompt, a new Codex window, or one switched to inside the harness (such as /resume or /clear). If it is open in one, close that tab first.';

/** The caveat while no cockpit-mux daemon answers but its store is kept: a harness in one of its windows may run. */
export const MUX_STOPPED_CAVEAT =
  'The cockpit-mux daemon is not running, so its terminal tabs were not checked: a session started in one may still be running, and the tab may offer to resume it.';

/**
 * The same for a remote session's host: no daemon answers there but its store is kept, or that could not be asked.
 */
export const HOST_MUX_STOPPED_CAVEAT =
  'The cockpit-mux daemon on the session\u2019s host is not running, or could not be asked, so the terminal tabs there were not checked: a session started in one may still be running, and the tab may offer to resume it.';

/** The dialog's terminal caveats: the standing one, and the stopped-daemon one when it applies or cannot be decided. */
async function caveatLines(caveats: () => Promise<TerminalCaveats>): Promise<string[]> {
  const found = await caveats().catch(() => ({ muxStopped: true }));
  return [TERMINAL_STANDING_CAVEAT, ...(found.muxStopped ? [MUX_STOPPED_CAVEAT] : [])];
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

/**
 * One call for either place: `home` when no host is named (made exactly as it was before agents ran on other
 * hosts), `away` with the host otherwise.
 */
const onHost = <R>(host: string | undefined, home: () => R, away: (host: string) => R): R => (host === undefined ? home() : away(host));

/** What a refused host answers with: the typed prefix the renderer and the tests match. */
export const AGENT_HOST_REFUSED = 'agent-host-not-available';

export function registerAgentIpc(deps: AgentIpcDeps): void {
  const { manager } = deps;
  /**
   * The agent a request names. Only the project and the agent id are read from the request: the host is the one
   * main's own window record of that agent names (never a value the renderer sent), carried from here on so every
   * step of the call (liveness, consent, the helper) is that host's.
   */
  const paneRef = (req: Partial<PaneRef> | undefined): PaneRef => {
    const ref = { projectId: str(req?.projectId, 'projectId'), agentId: str(req?.agentId, 'agentId') };
    const hostId = deps.agentHost?.(ref);
    // A request that names a host anyway is only ever checked against main's own answer, never followed: one that
    // differs is refused before anything is read or changed.
    const named: unknown = (req as { hostId?: unknown } | undefined)?.hostId;
    if (named !== undefined && named !== null && named !== (hostId ?? deps.homeHostOf?.(ref.projectId) ?? null)) {
      throw new Error(`${AGENT_HOST_REFUSED}: that agent does not run on that host`);
    }
    return hostId === undefined ? ref : { ...ref, hostId };
  };
  /**
   * The host a request with no agent names (`hostId`): undefined for none or for the project folder's own. Any
   * other must be a host the project has a live presence on; an unlisted host, or one not connected for this
   * project, is refused here with nothing read or changed.
   */
  const hostOf = (projectId: string, raw: unknown): string | undefined => {
    if (raw === undefined || raw === null) return undefined;
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 200 || /[\u0000-\u001f\u007f]/.test(raw)) throw new Error('invalid hostId');
    const at = deps.namedHost ? deps.namedHost(projectId, raw) : null;
    if (at === null) throw new Error(`${AGENT_HOST_REFUSED}: the project is not connected to that host`);
    return at;
  };
  ipcMain.handle(Channels.agentLaunchProfilePreview, async (_e, req: { projectId?: unknown; hostId?: unknown; override?: unknown }) => {
    const projectId = str(req?.projectId, 'projectId');
    const host = hostOf(projectId, req?.hostId);
    deps.assertLiveProject(projectId, host);
    if (!deps.previewLaunchProfile) throw new Error('Agent launch profiles are unavailable');
    const override = req.override === undefined ? undefined : str(req.override, 'override');
    return deps.previewLaunchProfile(projectId, host, override);
  });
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
  const restoreInBackground = (projectId: string, hostId?: string): void =>
    void (hostId === undefined ? deps.restorer.restore(projectId) : deps.restorer.restore(projectId, hostId)).catch(() => undefined);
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

  /**
   * The scope of a request: this machine when no project is named; else the project's presence on the host it names
   * (absent: the project folder's host). An approval is checked and recorded under THAT host's prefix only.
   */
  const scopeOf = (projectId: unknown, hostId: unknown): ConsentScope => {
    if (projectId === undefined) {
      if (hostId !== undefined && hostId !== null) throw new Error('a host is named only with its project');
      return LOCAL_SCOPE;
    }
    const id = str(projectId, 'projectId');
    const host = hostOf(id, hostId);
    deps.assertLiveProject(id, host);
    return deps.consentScope(id, host);
  };
  ipcMain.handle(Channels.agentConsentCheck, (_e, req: { harness?: string; dir?: string; projectId?: string; hostId?: unknown }) =>
    checkConsent(deps.consentStore, harnessId(req?.harness), str(req?.dir, 'dir'), scopeOf(req?.projectId, req?.hostId)),
  );
  ipcMain.handle(
    Channels.agentConsentRecord,
    async (_e, req: { harness?: string; dir?: string; projectId?: string; hostId?: unknown }) => ({
      path: await recordConsent(deps.consentStore, harnessId(req?.harness), str(req?.dir, 'dir'), scopeOf(req?.projectId, req?.hostId)),
    }),
  );
  ipcMain.handle(Channels.agentConsentList, async () => ({ entries: await listConsent(deps.consentStore) }));
  ipcMain.handle(Channels.agentConsentRemove, async (_e, req: { harness?: string; path?: string }) => {
    removeConsent(deps.consentStore, harnessId(req?.harness), str(req?.path, 'path'));
    return { entries: await listConsent(deps.consentStore) };
  });

  ipcMain.handle(Channels.agentAvailability, async (_e, req: { projectId?: string; hostId?: unknown; grok?: unknown }) => {
    const projectId = str(req?.projectId, 'projectId');
    const host = hostOf(projectId, req?.hostId);
    deps.assertLiveProject(projectId, host);
    // The host's own CLIs are not probed from here: a start reports one that is missing. The Claude view runs in this
    // app whatever the host, so the SDK's state is this computer's (`probe` says it for a local presence).
    if (deps.isRemote(projectId, host)) {
      const availability = Object.fromEntries(HARNESS_IDS.map((h) => [h, { available: true }])) as AgentAvailability;
      const sdk = deps.claudeSdk?.state();
      if (sdk && sdk.status !== 'installed') availability.claude = { available: false, reason: claudeSdkReason(sdk), sdk };
      // Grok has no adapter whose start would report it missing: its host is asked (`agent-which`, nothing run).
      // That can take a while, so it is asked for on its own: the other harnesses never wait for it.
      availability.grok =
        req.grok === true ? await deps.hostGrok(projectId, host) : { available: false, reason: 'checking…', pending: true };
      return { availability };
    }
    return { availability: await deps.probe() };
  });

  // The Install / Retry action: main asks itself (the renderer has no "confirmed" to send) and answers the state.
  ipcMain.handle(Channels.agentClaudeSdkInstall, async () => ({
    state: deps.claudeSdk ? await deps.claudeSdk.install() : ({ status: 'installed' } as const),
  }));

  // Notices about the config file (an unknown item, a rejected file) are logged once per project and text.
  const seenStatusNotices = new Set<string>();
  ipcMain.handle(Channels.agentHarnessStatus, async (_e, req: { projectId?: string; hostId?: unknown }) => {
    const projectId = str(req?.projectId, 'projectId');
    const host = hostOf(projectId, req?.hostId);
    deps.assertLiveProject(projectId, host);
    const parsed = await onHost(host, () => manager.harnessStatus(projectId), (h) => manager.harnessStatus(projectId, h));
    for (const notice of parsed.notices) {
      const seen = `${projectId} ${host ?? ''} ${notice}`;
      if (seenStatusNotices.has(seen)) continue;
      seenStatusNotices.add(seen);
      console.warn(`[agent] harness status config: ${notice}`);
    }
    return parsed;
  });

  // The earlier sessions and what each offers: sessionActions.ts (main gates the actions, never the renderer).
  // Every read below goes to the helper of the presence the request names (`host`): a session held on host-b is
  // found by asking host-b's helper, never the project folder's.
  /**
   * The harness windows that hold sessions for a gate: this computer's daemon, and for a session on a remote host
   * that host's too. Either read failing fails the gate.
   */
  const terminalsOn = async (projectId: string, host: string | undefined) => {
    const local = await deps.terminalSessions();
    if (!deps.isRemote(projectId, host)) return local;
    return [...local, ...(await deps.hostTerminalSessions(projectId, host))];
  };
  const terminalCaveatsOn = async (projectId: string, host: string | undefined): Promise<string[]> => {
    const lines = await caveatLines(deps.terminalCaveats);
    if (!deps.isRemote(projectId, host)) return lines;
    const stopped = await deps.hostMuxStopped(projectId, host).catch(() => true);
    return stopped ? [...lines, HOST_MUX_STOPPED_CAVEAT] : lines;
  };
  const holdOn = (projectId: string, host: string | undefined) => ({
    brokers: (projectId: string) => onHost(host, () => manager.brokerSessions(projectId), (h) => manager.brokerSessions(projectId, h)),
    remembered: () => deps.heldSessions(),
    terminals: () => terminalsOn(projectId, host),
    starting: (harness: HarnessId, sessionId: string) => manager.resumeStarting(harness, sessionId),
  });
  const listLocal = (h: HarnessId, dir: string, opts: { archived: boolean }) => deps.listSessions(h, dir, opts);
  const listHostOn =
    (host: string | undefined) =>
    (id: string, h: HarnessId, dir: string, opts: { archived: boolean }) =>
      onHost(host, () => manager.hostSessions(id, h, dir, opts), (at) => manager.hostSessions(id, h, dir, opts, at));
  const launchSelection = (value: unknown): LaunchProfileSelection | undefined => {
    if (value === undefined) return undefined;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid launch profile selection');
    const { override, expected } = value as Partial<LaunchProfileSelection>;
    if (override !== undefined && (typeof override !== 'string' || !LAUNCH_PROFILE_KEY.test(override))) throw new Error('Invalid launch profile override');
    if (expected !== null && (
      typeof expected !== 'object' || !expected || typeof expected.hostId !== 'string' || typeof expected.key !== 'string' ||
      !LAUNCH_PROFILE_KEY.test(expected.key) || typeof expected.generation !== 'string' || !LAUNCH_PROFILE_GENERATION.test(expected.generation) ||
      typeof expected.namespace !== 'string' || !/^[0-9a-f]{64}$/u.test(expected.namespace)
    )) throw new Error('Invalid launch profile preview');
    return { ...(override === undefined ? {} : { override }), expected };
  };
  const resolveLaunch = (projectId: string, host: string | undefined, harness: HarnessId, value: unknown) => {
    const selection = launchSelection(value);
    if (selection && !deps.resolveLaunch) throw new Error('Agent launch profiles are unavailable');
    return deps.resolveLaunch?.(projectId, host, harness, selection);
  };
  const profileSignIn = new ProfileSignIn();
  ipcMain.handle(Channels.agentProfileSignInStart, async (event, req: { projectId?: unknown; hostId?: unknown; selection?: unknown; harness?: unknown; mode?: unknown }) => {
    const projectId = str(req?.projectId, 'projectId');
    const host = hostOf(projectId, req?.hostId);
    const harness = req?.harness === undefined ? 'codex' : harnessId(req.harness);
    if (!supportsNamedLaunchProfile(harness)) throw new Error('This harness does not support profile sign-in.');
    if (req?.mode !== undefined && req.mode !== 'terminal') throw new Error('Unknown profile sign-in mode.');
    deps.assertLiveProject(projectId, host);
    let ownerGone = false;
    const unwatch = watchSignInOwner(event.sender, () => { ownerGone = true; });
    try {
      const launch = await resolveLaunch(projectId, host, harness, req?.selection);
      if (ownerGone) throw new Error('The launcher is closed.');
      if (!launch?.named) throw new Error('Select a named launch profile first.');
      return { id: profileSignIn.start(event.sender, launch, harness, req?.mode === 'terminal') };
    } finally {
      unwatch();
    }
  });
  ipcMain.handle(Channels.agentProfileSignInStatus, (event, req: { id?: unknown }) => profileSignIn.status(event.sender, str(req?.id, 'id')));
  ipcMain.handle(Channels.agentProfileSignInCancel, (event, req: { id?: unknown }) => profileSignIn.cancel(event.sender, str(req?.id, 'id')));
  ipcMain.handle(Channels.agentProfileSignInOpen, async (event, req: { id?: unknown }) => {
    await openUrlExternally(profileSignIn.page(event.sender, str(req?.id, 'id')));
  });
  ipcMain.handle(Channels.agentProfileSignInSubmit, (event, req: { id?: unknown; code?: unknown }) =>
    profileSignIn.submit(event.sender, str(req?.id, 'id'), str(req?.code, 'code')));
  ipcMain.handle(Channels.agentProfileSignInTerminalInput, (event, req: { id?: unknown; input?: { data?: unknown; cols?: unknown; rows?: unknown } }) => {
    const id = str(req?.id, 'id');
    const { data, cols, rows } = req?.input ?? {};
    if (typeof data === 'string' && data.length > 0 && Buffer.byteLength(data) <= 4096 && cols === undefined && rows === undefined) {
      profileSignIn.terminalInput(event.sender, id, { data });
    } else if (data === undefined && typeof cols === 'number' && Number.isInteger(cols) && cols >= 10 && cols <= 300 &&
      typeof rows === 'number' && Number.isInteger(rows) && rows >= 4 && rows <= 160) {
      profileSignIn.terminalInput(event.sender, id, { cols, rows });
    } else {
      throw new Error('Invalid sign-in terminal input.');
    }
  });
  ipcMain.handle(
    Channels.agentListSessions,
    async (_e, req: { projectId?: string; hostId?: unknown; harness?: string; cwd?: string; archived?: boolean; launchProfile?: unknown }) => {
      const projectId = str(req?.projectId, 'projectId');
      const harness = harnessId(req?.harness);
      const cwd = str(req?.cwd, 'cwd');
      const host = hostOf(projectId, req?.hostId);
      deps.assertLiveProject(projectId, host);
      const launch = await resolveLaunch(projectId, host, harness, req?.launchProfile);
      if (launch?.named) {
        const scoped = launch.named.client;
        const root = harness === 'pi' || harness === 'grok' || harness === 'agy'
          ? await consentedRoot(deps.consentStore, harness, cwd, deps.consentScope(projectId, host))
          : cwd;
        launch.revalidate();
        const [sessions, brokers] = await Promise.all([scoped.threads(harness, root, { archived: req.archived === true }), scoped.list()]);
        launch.revalidate();
        const held = new Set(brokers.filter((broker) =>
          broker.harness === harness && broker.live && !broker.exited && (harness !== 'pi' || broker.root === root),
        ).map(({ sessionId }) => sessionId));
        return { sessions: sessions.map((item) => ({ ...item, actions: [], ...(held.has(item.id) ? { fromCockpit: true } : {}) })) };
      }
      const sessions = await listEarlierSessions(
        {
          isRemote: (id) => deps.isRemote(id, host),
          listLocal,
          listHost: listHostOn(host),
          markCockpit: (id, h, found) => onHost(host, () => manager.markCockpit(id, h, found), (at) => manager.markCockpit(id, h, found, at)),
          ...holdOn(projectId, host),
          consentStore: deps.consentStore,
          consentScope: (id) => deps.consentScope(id, host),
        },
        { projectId, harness, cwd, archived: req?.archived === true },
      );
      launch?.revalidate();
      return { sessions };
    },
  );

  ipcMain.handle(
    Channels.agentSessionAction,
    async (
      e,
      req: {
        projectId?: string;
        hostId?: unknown;
        harness?: string;
        cwd?: string;
        sessionId?: unknown;
        action?: unknown;
        archived?: unknown;
        launchProfile?: unknown;
      },
    ) => {
      const projectId = str(req?.projectId, 'projectId');
      const harness = harnessId(req?.harness);
      const cwd = str(req?.cwd, 'cwd');
      const host = hostOf(projectId, req?.hostId);
      deps.assertLiveProject(projectId, host);
      const launch = await resolveLaunch(projectId, host, harness, req?.launchProfile);
      if (launch?.named) throw new Error('This operation does not support named launch profiles.');
      const outcome = await runSessionAction(
        {
          isRemote: (id) => deps.isRemote(id, host),
          listLocal,
          listHost: listHostOn(host),
          ...holdOn(projectId, host),
          // On the window that asked (else the app's window).
          confirmDelete:
            deps.confirmSessionDelete ??
            (async (h, session, dir) =>
              confirmDeleteDialog(senderWindow(e) ?? deps.getWindow(), h, session, dir, await terminalCaveatsOn(projectId, host))),
          actLocal: (...args) => { launch?.revalidate(); return deps.sessionAction(...args); },
          actHost: (id, r) => { launch?.revalidate(); return onHost(host, () => manager.hostSessionAction(id, r), (at) => manager.hostSessionAction(id, r, at)); },
        },
        { projectId, harness, cwd, sessionId: req?.sessionId, action: req?.action, archived: req?.archived },
      );
      return outcome === 'cancelled' ? { ok: true as const, cancelled: true as const } : { ok: true as const };
    },
  );

  /** A start option's value as sent: absent, or a short plain string (anything else refuses the start). */
  const startOption = (v: unknown, name: string): string | undefined => {
    if (v === undefined || v === null) return undefined;
    // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
    if (typeof v !== 'string' || v.length === 0 || v.length > 200 || /[\u0000-\u001f\u007f]/.test(v)) throw new Error(`invalid ${name}`);
    return v;
  };

  // What a start may name beside "Default": the models and efforts the harness reported on the project's host in
  // this run (the New agent dialog offers exactly these, and `agent:start` accepts exactly these).
  ipcMain.handle(Channels.agentStartChoices, async (_e, req: { projectId?: string; hostId?: unknown; harness?: string; launchProfile?: unknown }) => {
    const projectId = str(req?.projectId, 'projectId');
    const host = hostOf(projectId, req?.hostId);
    deps.assertLiveProject(projectId, host);
    const harness = harnessId(req?.harness);
    const launch = await resolveLaunch(projectId, host, harness, req?.launchProfile);
    launch?.revalidate();
    return { choices: launch?.named ? manager.startChoices(projectId, harness, host, launch.named.client.namespace)
      : onHost(host, () => manager.startChoices(projectId, harness), (h) => manager.startChoices(projectId, harness, h)) };
  });

  ipcMain.handle(
    Channels.agentStart,
    async (
      _e,
      req: {
        projectId?: string;
        hostId?: unknown;
        cwd?: string;
        harness?: string;
        resume?: string;
        title?: string;
        place?: unknown;
        approval?: unknown;
        approvalConfirmed?: unknown;
        model?: unknown;
        effort?: unknown;
        launchProfile?: unknown;
        replaceAgentId?: unknown;
      },
    ) => {
      const projectId = str(req?.projectId, 'projectId');
      const harness = harnessId(req?.harness);
      const cwd = str(req?.cwd, 'cwd');
      // A start may name its host: the project folder's, or another the project has a live presence on. Any other
      // (unlisted, or not connected for this project) is refused here, before consent is read and before anything
      // spawns (never resolved from what is on screen). Everything below is that presence's: its liveness, the
      // choices its harness reported, its consent record and its helper.
      const host = hostOf(projectId, req?.hostId);
      deps.assertLiveProject(projectId, host);
      const resume = req?.resume === undefined ? undefined : str(req.resume, 'resume');
      if (resume !== undefined && !/^[A-Za-z0-9_-]{8,128}$/.test(resume)) throw new Error('invalid resume id');
      const replace = req?.replaceAgentId === undefined ? undefined : str(req.replaceAgentId, 'replaceAgentId');
      const place = placeOf(req?.place);
      if (replace && (req?.launchProfile !== undefined || !deps.ordinaryReplacement || !place?.paneId)) throw new Error('The original agent pane cannot be replaced.');
      const launch = replace && place?.paneId ? await deps.ordinaryReplacement?.(projectId, host, replace, place.paneId, harness, cwd, resume)
        : await resolveLaunch(projectId, host, harness, req?.launchProfile);
      // The start options are checked before consent and before anything spawns: an approval the harness does not
      // offer (any for Pi), a dangerous one that is not the Preferences default and was not confirmed, and a model
      // or effort the harness has not reported on this host are refused. A Claude or Codex resume that names no
      // approval starts at the level MAIN recorded for that harness session (the manager reads it; nothing about
      // that level comes from the renderer), and a dangerous recorded level is not restored by it.
      const approval = startOption(req?.approval, 'approval');
      const model = startOption(req?.model, 'model');
      const effort = startOption(req?.effort, 'effort');
      const approved = checkStartApproval(
        harness,
        { ...(approval !== undefined ? { approval } : {}), approvalConfirmed: req?.approvalConfirmed === true },
        deps.permissionDefaults?.() ?? ASK_PERMISSIONS,
        resume !== undefined,
      );
      if (!approved.ok) throw new Error(approved.message);
      const choices = launch?.named ? manager.startChoices(projectId, harness, host, launch.named.client.namespace)
        : onHost(host, () => manager.startChoices(projectId, harness), (h) => manager.startChoices(projectId, harness, h));
      const refusal = startChoiceRefusal(choices, {
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
      });
      if (refusal) throw new Error(refusal);
      // Consent is enforced here, not in the renderer: a refused start spawns nothing.
      const root = await consentedRoot(deps.consentStore, harness, cwd, deps.consentScope(projectId, host));
      // The session may have gone while the directory was checked.
      deps.assertLiveProject(projectId, host);
      launch?.revalidate();
      const title = (typeof req?.title === 'string' ? req.title : '').replace(/\s+/g, ' ').trim().slice(0, 200);
      const { agentId, unapplied, attached } = await manager.startWith({
        projectId,
        ...(host !== undefined ? { hostId: host } : {}),
        harness,
        root,
        title: title || HARNESS_LABELS[harness],
        ...(resume ? { resume } : {}),
        ...(approved.permissions ? { permissions: approved.permissions } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(launch ? { launchSelection: launch } : {}),
      });
      // A folder something was started in is a recent folder of its host (never fails the start).
      try {
        if (host === undefined) deps.folderUsed?.(projectId, root);
        else deps.folderUsed?.(projectId, root, host);
      } catch (err) {
        logger.warn(`recent folder not saved: ${err instanceof Error ? err.message : String(err)}`, 'agent');
      }
      // The host exists now; a pane is placed for it (a no-op off the local mux; a failure never fails the start).
      // Whether it has a conversation is not claimed here: a resume id alone does not prove one, so the pane layer
      // carries `conversed` over only from the resumed session's own facts.
      // An agent on another host than the project folder's is a tab only: nothing is placed for it.
      await deps.panes.bind(host === undefined ? { projectId, agentId } : { projectId, agentId, hostId: host }, place, {
        harness,
        cwd: root,
        sessionId: resume ?? null,
      });
      const scope = projectLogScope(projectId);
      logger.info(`${HARNESS_LABELS[harness]} agent session started`, {
        context: 'agent',
        event: 'agent.session.started',
        // The tab the session is: "Go to window" in the Logs view selects it.
        ...(scope ? { scope: { ...scope, window: agentId, windowKind: 'agent' as const, windowName: title || HARNESS_LABELS[harness] } } : {}),
      });
      return { agentId, ...(unapplied.length > 0 ? { unapplied } : {}), ...(attached ? { attached: true as const } : {}) };
    },
  );

  /**
   * The project's agent tabs, at once: the sessions the helper lists and the remembered ones it does not, those being
   * started again shown restoring (`restore.ts`, which this starts in the background) and the rest not running (the
   * tab says why and offers a restart). A helper that cannot be asked rejects: the tab list is then not known.
   */
  ipcMain.handle(Channels.agentList, async (_e, req: { projectId?: string; hostId?: unknown }) => {
    const projectId = str(req?.projectId, 'projectId');
    const host = hostOf(projectId, req?.hostId);
    deps.assertLiveProject(projectId, host);
    restoreInBackground(projectId, host);
    // One presence's tabs: the sessions ITS helper lists and the tabs remembered on that host.
    if (host === undefined) return { hosts: deps.restorer.tabs(projectId, await manager.listed(projectId)) };
    return { hosts: deps.restorer.tabs(projectId, await manager.listed(projectId, undefined, host), host) };
  });

  ipcMain.handle(Channels.agentAttach, (_e, req: Partial<PaneRef>) => {
    const ref = paneRef(req);
    deps.assertLiveProject(ref.projectId, ref.hostId);
    if (!deps.isConnected(ref.projectId, ref.hostId)) throw new Error(`project is not connected: ${ref.projectId}`);
    manager.attach(ref);
    return { ok: true as const };
  });

  /** Main stops a host that still listens and starts the new one itself. */
  ipcMain.handle(Channels.agentRestart, async (_e, req: Partial<PaneRef>) => {
    const ref = paneRef(req);
    deps.assertLiveProject(ref.projectId, ref.hostId);
    await manager.restart(ref, (harness, root) =>
      consentedRoot(deps.consentStore, harness, root, deps.consentScope(ref.projectId, ref.hostId)),
    );
    return { ok: true as const };
  });

  /**
   * A typed `/restart` of a running session (`BrokerAgentManager.reload`): the harness is stopped and started again in
   * the same tab, on the host main's record names, resuming the conversation. Consent is checked again on that host,
   * as for any start, before anything stops.
   */
  ipcMain.handle(Channels.agentReload, async (_e, req: Partial<PaneRef>) => {
    const ref = paneRef(req);
    deps.assertLiveProject(ref.projectId, ref.hostId);
    const { resumed } = await manager.reload(ref, async (harness, root) => {
      const resolved = await consentedRoot(deps.consentStore, harness, root, deps.consentScope(ref.projectId, ref.hostId));
      // The session may have gone while the directory was checked.
      deps.assertLiveProject(ref.projectId, ref.hostId);
      return resolved;
    });
    const scope = projectLogScope(ref.projectId);
    logger.info('agent session restarted in place', {
      context: 'agent',
      event: 'agent.session.reloaded',
      ...(scope ? { scope: { ...scope, window: ref.agentId, windowKind: 'agent' as const } } : {}),
    });
    return { resumed };
  });

  /** A person closed the tab: the only request that ends a session for good. */
  ipcMain.handle(Channels.agentClose, async (_e, req: Partial<PaneRef> & { switchToTerminal?: unknown }) => {
    const ref = paneRef(req);
    if (req?.switchToTerminal === true) deps.assertTerminalSwitch?.(ref.projectId, ref.agentId);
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
        deps.assertLiveProject(ref.projectId, ref.hostId);
        await consentedRoot(deps.consentStore, snap.harness, snap.cwd, deps.consentScope(ref.projectId, ref.hostId));
      }
      // Pi's tools are launch arguments: the level is changed by restarting Pi on the same session, with the
      // directory checked again before it starts.
      if (setting === PERMISSION_SETTING.pi && manager.snapshot(ref)?.harness === 'pi') {
        deps.assertLiveProject(ref.projectId, ref.hostId);
        return replied(
          manager.setToolAccess(ref, value, (harness, root) =>
            consentedRoot(deps.consentStore, harness, root, deps.consentScope(ref.projectId, ref.hostId)),
          ),
        );
      }
      // agy: Skip permissions is a launch flag, so entering or leaving it restarts agy on the same session (the manager
      // routes a plain mode to the adapter), with the directory checked again before it starts.
      if (setting === PERMISSION_SETTING.agy && manager.snapshot(ref)?.harness === 'agy') {
        deps.assertLiveProject(ref.projectId, ref.hostId);
        return replied(
          manager.setAgyLevel(ref, value, (harness, root) =>
            consentedRoot(deps.consentStore, harness, root, deps.consentScope(ref.projectId, ref.hostId)),
          ),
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

  // The one-time notice that the stored permission defaults were converted to Auto (app-wide: it names no project).
  ipcMain.handle(Channels.agentPermissionDefaultsNotice, () => ({ notice: deps.defaultsNotice?.take() ?? null }));
  ipcMain.handle(Channels.agentPermissionDefaultsNoticeDismiss, () => {
    deps.defaultsNotice?.dismiss();
    return { ok: true as const };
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
  ipcMain.handle(Channels.agentStatusWatch, async (_e, req: { projectId?: string; hostId?: unknown }) => {
    const projectId = str(req?.projectId, 'projectId');
    const host = hostOf(projectId, req?.hostId);
    deps.assertLiveProject(projectId, host);
    // A late call after the project detached (disconnect) must not re-attach every host.
    if (!deps.isConnected(projectId, host)) throw new Error(`project is not connected: ${projectId}`);
    // The sessions being started again are attached by the restore and reach the feed as restoring.
    restoreInBackground(projectId, host);
    // The project's agents on another host: that presence's sessions only, and no pane (panes are of the project
    // folder's host).
    if (host !== undefined) return { statuses: await manager.watchProject(projectId, host) };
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
    deps.assertLiveProject(ref.projectId, ref.hostId);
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

  ipcMain.handle(Channels.agentTaskStop, (_e, req: Partial<PaneRef> & { itemId?: string }) => {
    const ref = paneRef(req);
    return replied(manager.stopBackgroundTask(ref, str(req?.itemId, 'itemId')));
  });

  ipcMain.handle(Channels.agentBackgroundStop, (_e, req: Partial<PaneRef>) => replied(manager.stopBackground(paneRef(req))));

  ipcMain.handle(Channels.agentSendNowWithdraw, (_e, req: Partial<PaneRef> & { sendId?: string }) => {
    const ref = paneRef(req);
    return replied(manager.withdrawSendNow(ref, str(req?.sendId, 'sendId')));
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
    deps.assertLiveProject(ref.projectId, ref.hostId);
    await consentedRoot(deps.consentStore, snap.harness, snap.cwd, deps.consentScope(ref.projectId, ref.hostId));
    return replied(manager.shell(ref, checked.command, exclude === true));
  });

  /**
   * `/cd <directory>` (docs/design/agent-pane-controls.md "Change directory"): the directory is resolved here, from the
   * session's own directory and on the session's host, and its consent for the harness is checked here, never in the
   * renderer. A directory not approved for the harness answers `consent` (its real path, for the pane's approval) and
   * changes nothing; the manager checks consent again before anything moves. The text is never logged.
   */
  ipcMain.handle(Channels.agentChangeDirectory, async (_e, req: Partial<PaneRef> & { path?: unknown }) => {
    const ref = paneRef(req);
    deps.assertLiveProject(ref.projectId, ref.hostId);
    const snap = manager.snapshot(ref);
    if (!snap?.harness || !snap.cwd) throw new Error('this agent session is not attached');
    const harness = snap.harness;
    const target = cdTarget(snap.cwd, req?.path, deps.isRemote(ref.projectId, ref.hostId));
    const scope = deps.consentScope(ref.projectId, ref.hostId);
    const { consented, path } = await checkConsent(deps.consentStore, harness, target, scope);
    if (path === null) throw new Error(`not a directory: ${target}`);
    // The REAL path is what the host's `cd` carries: checked here, before any approval is asked for or recorded (a
    // link to a name the host refuses would otherwise fail only after the approval).
    realCdPath(path);
    if (!consented) return { consent: path };
    deps.assertLiveProject(ref.projectId, ref.hostId);
    const moved = await manager.changeDirectory(ref, path, async (h, root) => realCdPath(await consentedRoot(deps.consentStore, h, root, scope)));
    if (moved.changed) {
      const logScope = projectLogScope(ref.projectId);
      logger.info(`${HARNESS_LABELS[harness]} agent session moved to another directory`, {
        context: 'agent',
        event: 'agent.session.moved',
        ...(logScope ? { scope: { ...logScope, window: ref.agentId, windowKind: 'agent' as const } } : {}),
      });
    }
    return { cwd: moved.root, changed: moved.changed };
  });

  /**
   * A new tab forked from a session (`fork.ts`): main takes the directory, harness and session from the source itself
   * (the renderer names only the tab), consent is checked there again, and the new session gets its own pane (a new
   * window on the local mux), as a start does.
   */
  ipcMain.handle(Channels.agentFork, async (_e, req: Partial<PaneRef> & { title?: unknown }) => {
    const ref = paneRef(req);
    deps.assertLiveProject(ref.projectId, ref.hostId);
    const named = (typeof req?.title === 'string' ? req.title : '').replace(/\s+/g, ' ').trim().slice(0, 180);
    const snap = manager.snapshot(ref);
    const title = forkTitle(named, snap?.harness ? HARNESS_LABELS[snap.harness] : 'Agent');
    // A fork whose new session never ran leaves no tab: the manager stopped it; its resume facts go here.
    const dropFork = async (agentId: string): Promise<void> => {
      // The fork runs where its source does: its entry is that host's.
      await deps.panes.close({ ...ref, agentId }).catch((err: unknown) =>
        logger.warn(`a failed fork was not closed: ${err instanceof Error ? err.message : String(err)}`, { context: 'agent' }),
      );
    };
    let forked: Awaited<ReturnType<typeof manager.fork>>;
    try {
      forked = await manager.fork(ref, title, (harness, root) =>
        consentedRoot(deps.consentStore, harness, root, deps.consentScope(ref.projectId, ref.hostId)),
      );
    } catch (err) {
      if (err instanceof ForkFailed) await dropFork(err.agentId);
      throw err;
    }
    const next = { ...ref, agentId: forked.agentId };
    try {
      // The project may have gone while the fork started: its tab is not opened then.
      deps.assertLiveProject(ref.projectId, ref.hostId);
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
    deps.assertLiveProject(ref.projectId, ref.hostId);
    if (!isRewindPoint(req?.point)) throw new Error('invalid point');
    const named = await deps.namedRewindHolds?.(ref);
    const checkConnection = named ? manager.pinRewindConnection(ref) : undefined;
    return runRewind(ref, req.point, {
      snapshot: (r) => manager.snapshot(r),
      command: (r, point, mode, expect) => {
        named?.revalidate();
        checkConnection?.();
        return manager.rewind(r, point, mode, expect);
      },
      authorize: (harness, root) => consentedRoot(deps.consentStore, harness, root, deps.consentScope(ref.projectId, ref.hostId)),
      otherHolders: (r, harness, sessionId) => manager.otherHolders(r, harness, sessionId),
      remembered: named?.remembered ?? deps.heldSessions,
      starting: (harness, sessionId) => named
        ? manager.resumeStarting(harness, sessionId, named.namespace)
        : manager.resumeStarting(harness, sessionId),
      terminals: () => named ? Promise.resolve([]) : terminalsOn(ref.projectId, ref.hostId),
      caveats: () => named
        ? Promise.resolve(['Close any other terminal running this conversation in the same profile before continuing.'])
        : terminalCaveatsOn(ref.projectId, ref.hostId),
      remote: deps.isRemote(ref.projectId, ref.hostId),
      confirm: deps.confirmRewind ?? ((text) => confirmRewindDialog(senderWindow(e) ?? deps.getWindow(), text)),
    });
  });
}
