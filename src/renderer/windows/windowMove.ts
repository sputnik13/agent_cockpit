/**
 * Moving a window (a strip tab) into another project, renderer side (step 4, P4.6; docs/design/ui-host-project-model.md
 * "Window strip", journey "Reorganise"). Main decides and does the move (`windows:move`, `WindowMoveResult`); this
 * module only says which window a tab is, which projects can take it, asks main, and then re-reads what changed.
 *
 * Rules kept here:
 * - A tmux window (control mode, session-per-tab) is never offered (T18): {@link moveAvailability} answers
 *   `offered: false`, and the tab menu shows no item.
 * - A window never changes host, so a target whose home is on another host is offered disabled with the reason and
 *   the "open a new one there" action; a name-only target can take any window (the window places it).
 * - A refusal that belongs to the window itself (its session's first tab, the legacy recovered window, a daemon that
 *   predates the move, a tmux window, the Run panel's terminal, a session whose panes all exited) is remembered for that tab while the scope's topology and connection stay the
 *   same objects, so the menu then shows the item disabled with main's reason instead of offering it again.
 * - After a move, the topologies of every scope main names (`result.scopes`) and both projects' window records are
 *   read FIRST and committed together in one synchronous update ({@link applyMoveResult}), so no render shows the
 *   window in both strips or in neither.
 *
 * Nothing here is persisted; no scope id reaches the DOM or a stored key.
 */
import { unstable_batchedUpdates } from 'react-dom';
import { HARNESS_LABELS, type HarnessId } from '@shared/agent/types';
import type { Location } from '@shared/hostProject/keys';
import type { ProjectInfo } from '@shared/ipc/channels';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import type {
  AgentWindowInfo,
  NameOnlyProjectInfo,
  TerminalWindowInfo,
  WindowMoveRefusal,
  WindowMoveResult,
  WindowMoveTarget,
} from '@shared/windows';
import { LOCAL_HOST_ID } from '@shared/hosts';
import { agentCockpit, useProjectsStore, useSessionStore } from '../providerClient';
import { useAgentWindowsStore } from '../agent/agentWindowsStore';
import { restoreHarnessTabs, useHarnessStore } from '../agent/harnessStore';
import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { isAgentPane } from '../terminal/muxTopologyModel';
import { homeOfProject, useNavigationStore } from '../workspace/navigationStore';
import { tabLabelsOf, useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';
import { tabKeyId } from '../workspace/workspaceTabsStore';
import type { StripTab } from '../workspace/useUnifiedStrip';
import { recordOfTab } from './offHomeTabs';
import { useScopeStatusStore } from './scopeStatusStore';
import { useTerminalWindowsStore } from './terminalWindowsStore';
import { useNameOnlyProjectsStore } from './projectsAsNames';

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** What the tab menu (and a drop on a project tab) can do with a tab. */
export type MoveAvailability =
  /** A tmux window (T18), or a tab that is not a window: no "Move to project…" at all. */
  | { offered: false; reason: string }
  | {
      offered: true;
      /** Set when the move cannot be asked now: why, in a sentence (the item's second line and tooltip). */
      disabled?: string;
      /** The remembered refusal behind `disabled`, when it came from main. */
      refusal?: WindowMoveRefusal;
      /** What main is asked to move (absent while disabled). */
      target?: WindowMoveTarget;
      /** The host the window runs on (`local`, or a host id). */
      hostId: string;
      /** The terminal scope of a terminal window (the project id at its home); null for an agent window. */
      scopeId: string | null;
    };

/** Why a tmux window is never offered (T18); such a tab has no menu item and starts no window drag. */
export const TMUX_NOT_MOVABLE =
  'A tmux terminal window cannot move to another project. Only Cockpit mux terminal windows and agent windows move.';

/** A project's home host id: the navigation value's, else the project's own home, else this computer. */
export function homeHostOf(projectId: string): string | null {
  const nav = useNavigationStore.getState().scopes[projectId]?.home?.hostId;
  if (nav) return nav;
  const project = useProjectsStore.getState().projects.find((p) => p.id === projectId);
  return project ? (homeOfProject(project)?.hostId ?? LOCAL_HOST_ID) : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Remembered refusals (in memory only)

/** The refusals that belong to the window, not to the target: remembered until the window's scope changes. */
const WINDOW_REFUSALS: ReadonlySet<WindowMoveRefusal> = new Set([
  'first-tab',
  'legacy-primary',
  'mux-update-required',
  'tmux-window',
  'run-window',
  'exited',
]);

interface Remembered {
  reason: WindowMoveRefusal;
  message: string;
  /** The objects the refusal was true for: the scope's topology sessions and its connection status. */
  sessions: unknown;
  status: unknown;
}

const remembered = new Map<string, Remembered>();
const rememberKey = (projectId: string, tabId: string): string => `${projectId}\n${tabId}`;

/** The scope's current topology and connection objects (replaced by their stores on any real change). */
function scopeToken(projectId: string, scopeId: string): { sessions: unknown; status: unknown } {
  const sessions = muxSliceOf(useMuxTopologyStore.getState(), scopeId).snapshot.sessions;
  const status =
    scopeId === projectId
      ? useSessionStore.getState().statuses[projectId]
      : useScopeStatusStore.getState().byScope[scopeId]?.status;
  return { sessions, status };
}

function rememberedRefusal(projectId: string, tabId: string, scopeId: string | null): Remembered | null {
  const r = remembered.get(rememberKey(projectId, tabId));
  if (!r || !scopeId) return null;
  const now = scopeToken(projectId, scopeId);
  if (now.sessions !== r.sessions || now.status !== r.status) {
    remembered.delete(rememberKey(projectId, tabId));
    return null;
  }
  return r;
}

/** Test-only. */
export function resetRememberedMoveRefusalsForTest(): void {
  remembered.clear();
}

// ---------------------------------------------------------------------------------------------------------------
// Which window a tab is

/** The window a strip tab is, as `windows:move` names it, or why it cannot be named now. */
export function moveAvailability(projectId: string, tab: StripTab): MoveAvailability {
  const home = homeHostOf(projectId) ?? LOCAL_HOST_ID;
  if (tab.key.kind === 'agent') {
    const hostId = useAgentWindowsStore.getState().locations[projectId]?.[tab.key.id]?.hostId ?? home;
    if (tab.pending) return { offered: true, hostId, scopeId: null, disabled: 'The session is still starting: there is no window to move yet.' };
    return { offered: true, hostId, scopeId: null, target: { kind: 'agent', agentId: tab.key.id } };
  }
  const backend = tab.key.backend;
  if (backend === 'control' || backend === 'session') return { offered: false, reason: TMUX_NOT_MOVABLE };
  let scopeId: string;
  let hostId: string;
  let paneKey: string | null = null;
  let windowIdHint: string | undefined;
  let up: boolean;
  if (backend === 'host') {
    const record = recordOfTab(useTerminalWindowsStore.getState().byProject[projectId] ?? [], tab.id);
    if (!record) return { offered: true, hostId: home, scopeId: null, disabled: 'This window is not recorded for this project yet.' };
    scopeId = record.scopeId;
    hostId = record.hostId;
    paneKey = record.backendRef;
    up = useScopeStatusStore.getState().byScope[scopeId]?.status.state === 'connected';
  } else {
    scopeId = projectId;
    hostId = home;
    windowIdHint = tab.key.id;
    const window = muxSliceOf(useMuxTopologyStore.getState(), projectId)
      .snapshot.sessions.flatMap((s) => s.windows)
      .find((w) => w.windowId === tab.key.id);
    paneKey = window?.panes.find((p) => !isAgentPane(p))?.key ?? null;
    up = useSessionStore.getState().statuses[projectId]?.state === 'connected';
  }
  const r = rememberedRefusal(projectId, tab.id, scopeId);
  if (r) return { offered: true, hostId, scopeId, disabled: r.message, refusal: r.reason };
  if (!up)
    return {
      offered: true,
      hostId,
      scopeId,
      disabled: "The window's host is not connected. Reconnect it, then move the window.",
      refusal: 'host-not-connected',
    };
  if (!paneKey) return { offered: true, hostId, scopeId, disabled: 'This window is not listed by its host yet. Try again in a moment.' };
  return {
    offered: true,
    hostId,
    scopeId,
    target: { kind: 'terminal', scopeId, paneKey, ...(windowIdHint ? { windowIdHint } : {}) },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Which projects can take it

export interface MoveTargetOption {
  projectId: string;
  label: string;
  /** A project with a name only: the window places it at its host and directory. */
  nameOnly: boolean;
  /** Why this project cannot take the window (its home is on another host, or its terminal tabs all ended); null when it can. */
  refusal: string | null;
}

/** Why a target on another host refuses, in a sentence. */
export const OTHER_HOST_REASON = "Its home is on another host, and a window cannot change host.";

/** Why a target main refused with `target-exited` is off in the Move to project dialog (until it is opened again). */
export const ENDED_TARGET_REASON = 'Every terminal tab there has ended: close them, or open a new terminal there, first.';

/**
 * The projects a window of `sourceProjectId` on `hostId` could move to, in tab order, then the name-only ones. A
 * project homed on another host is listed with its refusal (never hidden, so the user sees why).
 */
export function moveTargets(
  sourceProjectId: string,
  hostId: string,
  projects: readonly ProjectInfo[],
  nameOnly: readonly NameOnlyProjectInfo[],
): MoveTargetOption[] {
  const located = projects
    .filter((p) => p.id !== sourceProjectId)
    .map((p): MoveTargetOption => {
      const home = homeHostOf(p.id) ?? homeOfProject(p)?.hostId ?? LOCAL_HOST_ID;
      return { projectId: p.id, label: p.label, nameOnly: false, refusal: home === hostId ? null : OTHER_HOST_REASON };
    });
  const named = nameOnly
    .filter((p) => p.id !== sourceProjectId)
    .map((p): MoveTargetOption => ({ projectId: p.id, label: p.label, nameOnly: true, refusal: null }));
  return [...located, ...named];
}

/** {@link moveTargets} over the stores as they are now. */
export function currentMoveTargets(sourceProjectId: string, hostId: string): MoveTargetOption[] {
  return moveTargets(
    sourceProjectId,
    hostId,
    useProjectsStore.getState().projects,
    useNameOnlyProjectsStore.getState().projects,
  );
}

/** The label of a project or a name-only project, for a sentence. */
export function projectLabel(projectId: string): string {
  return (
    useProjectsStore.getState().projects.find((p) => p.id === projectId)?.label ??
    useNameOnlyProjectsStore.getState().projects.find((p) => p.id === projectId)?.label ??
    'the other project'
  );
}

// ---------------------------------------------------------------------------------------------------------------
// The follow-up a refusal offers

/**
 * The renderer's own sentence for a refusal, said when main's message is blank (main always writes one; this keeps a
 * refusal from ever being told without a reason).
 */
export const MOVE_REFUSAL_SENTENCES: Partial<Record<WindowMoveRefusal, string>> = {
  'run-window': "This is the Run panel's terminal, not a tab: it always stays with its project.",
  exited: "This window's terminal session has ended, so there is nothing to move. Close the tab instead.",
  'target-exited': "Every terminal tab of that project has ended. Choose another project, or open a new terminal there first.",
};

/** What the user is told for a refusal: main's message, else the renderer's sentence for its reason. */
export function refusalSentence(reason: WindowMoveRefusal, message: string): string {
  return message.trim() || MOVE_REFUSAL_SENTENCES[reason] || 'The window could not be moved.';
}

/** What a refusal lets the user do next (the move dialog's button, a toast's action). */
export type RefusalAction =
  /** Switch to the target and open a new terminal (or session of the same harness) there. */
  | { kind: 'new-there'; label: string; newTab: 'terminal' | HarnessId }
  /** Reconnect the window's project (its home scope): a reconnect updates the daemon. */
  | { kind: 'reconnect'; label: string }
  /** The window is on another host: its connection is the Hosts dialog's. */
  | { kind: 'hosts'; label: string }
  /** The window has ended: read its scope's windows again, so the strip shows it ended (and it can be closed). */
  | { kind: 'refresh'; label: string }
  /** The target cannot take it (its terminal tabs all ended): pick another project. */
  | { kind: 'choose-another'; label: string };

/** The follow-up for a refusal of `tab` (absent when there is nothing to do but read the reason). */
export function refusalAction(reason: WindowMoveRefusal, tab: Pick<StripTab, 'type' | 'harness'>, homeScope: boolean): RefusalAction | null {
  if (reason === 'other-host') {
    if (tab.type === 'agent' && tab.harness)
      return { kind: 'new-there', label: `Start a new ${HARNESS_LABELS[tab.harness]} session there`, newTab: tab.harness };
    return { kind: 'new-there', label: 'Open a new terminal there', newTab: 'terminal' };
  }
  if (reason === 'mux-update-required' || reason === 'host-not-connected') {
    return homeScope ? { kind: 'reconnect', label: reason === 'mux-update-required' ? 'Reconnect to update' : 'Reconnect' } : { kind: 'hosts', label: 'Open Hosts' };
  }
  if (reason === 'exited') return { kind: 'refresh', label: 'Refresh tabs' };
  if (reason === 'target-exited') return { kind: 'choose-another', label: 'Choose another project' };
  // `run-window` (and the rest): nothing to do but read the reason.
  return null;
}

/**
 * The `refresh` follow-up: read the window's terminal scope (when it has one) and the project's window records again,
 * and commit what was read. A failed read leaves what is shown.
 */
export async function refreshWindowsOf(projectId: string, scopeId: string | null): Promise<void> {
  const [snapshot, agents, terms] = await Promise.all([
    scopeId ? readTopology(scopeId) : Promise.resolve(null),
    readAgentWindows(projectId),
    readTerminalWindows(projectId),
  ]);
  unstable_batchedUpdates(() => {
    if (scopeId && snapshot) useMuxTopologyStore.getState().commit(scopeId, snapshot);
    commitAgentWindows(projectId, agents);
    if (terms) useTerminalWindowsStore.getState().set(projectId, terms);
  });
}

// ---------------------------------------------------------------------------------------------------------------
// The move and what follows it

const readAgentWindows = (projectId: string): Promise<AgentWindowInfo[] | null> =>
  agentCockpit.windows.list(projectId).catch(() => null);
const readTerminalWindows = (projectId: string): Promise<TerminalWindowInfo[] | null> =>
  typeof agentCockpit.windows.listTerminals === 'function' ? agentCockpit.windows.listTerminals(projectId).catch(() => null) : Promise.resolve(null);
const readTopology = (scopeId: string): Promise<MuxTopologySnapshot | null> =>
  agentCockpit.muxSessions.topology(scopeId).catch(() => null);

function commitAgentWindows(projectId: string, windows: AgentWindowInfo[] | null): void {
  if (!windows) return;
  const locations: Record<string, Location> = {};
  for (const w of windows) if (w.location) locations[w.id] = w.location;
  useAgentWindowsStore.getState().set(projectId, new Set(windows.map((w) => w.id)), locations);
}

/**
 * After a successful move: read the topologies of `result.scopes` and both projects' window records, THEN commit them
 * all in one synchronous, batched update (so no render shows the window twice or not at all). The source's agent tabs
 * whose records left it (the moved agent, or agents shown in a moved terminal window) leave its strip; the tab's own
 * name goes with it; the target lists its agents again when it is connected.
 */
export async function applyMoveResult(
  result: Extract<WindowMoveResult, { ok: true }>,
  moved: { tabId: string },
): Promise<void> {
  const { projectId, targetProjectId } = result;
  const before = useAgentWindowsStore.getState().byProject[projectId];
  const [topologies, srcAgents, dstAgents, srcTerms, dstTerms] = await Promise.all([
    Promise.all(result.scopes.map(async (scopeId) => [scopeId, await readTopology(scopeId)] as const)),
    readAgentWindows(projectId),
    readAgentWindows(targetProjectId),
    readTerminalWindows(projectId),
    readTerminalWindows(targetProjectId),
  ]);
  unstable_batchedUpdates(() => {
    for (const [scopeId, snapshot] of topologies) if (snapshot) useMuxTopologyStore.getState().commit(scopeId, snapshot);
    commitAgentWindows(projectId, srcAgents);
    commitAgentWindows(targetProjectId, dstAgents);
    if (srcTerms) useTerminalWindowsStore.getState().set(projectId, srcTerms);
    if (dstTerms) useTerminalWindowsStore.getState().set(targetProjectId, dstTerms);
    // Agent tabs that are no longer the source's (the record says so) leave its strip now, not on its next listing.
    const left = new Set<string>(result.kind === 'agent' ? [result.windowId] : []);
    if (before && srcAgents) {
      const still = new Set(srcAgents.map((w) => w.id));
      for (const id of before) if (!still.has(id)) left.add(id);
    }
    for (const agentId of left) useHarnessStore.getState().removeTab(projectId, agentId);
    // The user's name for the tab follows it.
    const labels = useTerminalTabLabelsStore.getState();
    const name = tabLabelsOf(labels, projectId)[moved.tabId];
    const targetTab = movedTabId(result);
    if (name && targetTab && !tabLabelsOf(labels, targetProjectId)[targetTab]) labels.rename(targetProjectId, targetTab, name);
  });
  if (useSessionStore.getState().statuses[targetProjectId]?.state === 'connected') void restoreHarnessTabs(targetProjectId);
}

/** The strip tab id the moved window has in its new project (at its home there), when known. */
export function movedTabId(result: Extract<WindowMoveResult, { ok: true }>): string | null {
  if (result.kind === 'agent') return `agent:${result.windowId}`;
  const epoch = muxSliceOf(useMuxTopologyStore.getState(), result.targetProjectId).snapshot.epoch;
  return epoch ? tabKeyId({ kind: 'terminal', backend: 'mux', epoch, id: result.windowId }) : null;
}

/**
 * Ask main to move `tab` of `projectId` into `targetProjectId`. A success is applied ({@link applyMoveResult}) before
 * this resolves; a refusal that belongs to the window is remembered for its tab. Never throws: a failed call is a
 * `failed` refusal with its reason.
 */
export async function moveWindowToProject(projectId: string, tab: StripTab, targetProjectId: string): Promise<WindowMoveResult> {
  const avail = moveAvailability(projectId, tab);
  if (!avail.offered) return { ok: false, reason: 'tmux-window', message: avail.reason };
  if (!avail.target) return { ok: false, reason: avail.refusal ?? 'invalid', message: avail.disabled ?? 'This window cannot move now.' };
  let result: WindowMoveResult;
  try {
    result = await agentCockpit.windows.move({ projectId, window: avail.target, targetProjectId });
  } catch (e) {
    return { ok: false, reason: 'failed', message: `The window could not be moved: ${msg(e)}` };
  }
  if (!result.ok) {
    if (WINDOW_REFUSALS.has(result.reason) && avail.scopeId) {
      remembered.set(rememberKey(projectId, tab.id), { reason: result.reason, message: result.message, ...scopeToken(projectId, avail.scopeId) });
    }
    return result;
  }
  await applyMoveResult(result, { tabId: tab.id });
  return result;
}
