/**
 * `windows:move` (docs/ARCHITECTURE.md "Moving Windows Between Projects"): move one window of a project into
 * another project. A move never changes the host a window runs on. An agent window or a Cockpit mux terminal window
 * may move into a project whose folder is on another host: there it becomes one of that project's windows on the
 * window's host (an agent's session keeps running where it is; a terminal is recorded like one the New window dialog
 * opened there). A name-only target is located at the window's host by the move.
 *
 * - An AGENT window: its window record and its tab memory entry move (`agentWindowFacts.moveTab`), and the view held
 *   under the old project is dropped. Nothing is written on the host: the broker keeps running and keeps the project
 *   it stores (its origin, under which the older builds' file keeps listing it only while that origin's folder is on
 *   the window's host). Its local mux agent pane, if any, is the old project's view: the next reconcile there
 *   destroys it and the target places its own (`muxPanes.ts` `movedAway`) when the window's host is its folder's
 *   host; elsewhere the agent is a tab with no pane.
 * - A cockpit-mux TERMINAL window: the host's daemon moves it in one transaction (`window.move`); its shells live on.
 *   A daemon that predates the operation is refused `mux-update-required` (a reconnect updates it). The target records
 *   the window by its first terminal pane's key (`TerminalRecorder.movedIn`) so `cockpit open` from its shells, whose
 *   callback socket is still the project they started in, is attributed to it. An agent shown as a split in the window
 *   moves with it; into a project whose folder is on another host its split (a view the project folder's host's mux
 *   places) is taken out of the window first, and the agent arrives as a tab of its own.
 *
 * A name-only target is located BEFORE the host moves anything, so the host's move is the last step that can fail;
 * when the host then refuses, the target is made name-only again (`demote`). The Run panel's own terminal (key `run`)
 * is never a window that moves. Every refusal changes nothing. A failure after the host's move (the app's memory of
 * it) is logged; see each step.
 */
import { agentWindowId } from '@shared/hostProject/keys';
import { terminalScopeId } from '@shared/hostProject/scope';
import { agentIdOfPaneKey } from '@shared/agent/panes';
import type { WindowMoveRefusal, WindowMoveRequest, WindowMoveResult, WindowMoveTarget } from '@shared/windows';
import type { ConnectionSpec, MuxTopologySnapshot } from '../providers/types';
import type { WindowRecord } from '../store/windows';
import type { MuxWindowMoved } from '../providers/remote/muxTerminal';
import { MUX_RUN_KEY, MuxMoveUnsupportedError } from '../providers/remote/muxTerminal';

/** A live terminal scope, as the move needs it. */
export interface MoveScope {
  /** The real project id the scope's provider is built with (its mux namespace). */
  projectId: string;
  hostId: string;
  connected: boolean;
  /** The scope's own directory (the project's root at its home, the attachment's directory elsewhere). */
  directory: string;
  spec: ConnectionSpec | null;
  listMuxTopology(): Promise<MuxTopologySnapshot>;
  /** Destroy one pane of the scope's mux by its daemon session id (an agent's pane is its view only, never its session). */
  destroyPane(sessionId: string): Promise<void>;
  moveMuxWindow(windowId: string, targetProjectId: string): Promise<MuxWindowMoved>;
}

export interface MoveWindowDeps {
  /** A listed project's home host; null when it is not listed (name-only, removed, or unknown). */
  homeHostOf: (projectId: string) => string | null;
  /** Whether `projectId` is a name-only project (`projects:create`, not located yet). */
  isNameOnly: (projectId: string) => boolean;
  /** Locate a name-only project at its first window's host and directory (throws when it cannot be). */
  promote: (projectId: string, hostId: string, directory: string) => void;
  /** Undo a `promote` just made (the host then refused the move). False when it could not be undone. */
  demote: (projectId: string) => boolean;
  agents: {
    record: (agentId: string) => WindowRecord | null;
    moveRecord: (agentId: string, toProjectId: string) => void;
    moveTab: (fromProjectId: string, toProjectId: string, agentId: string, hostId: string) => boolean;
    moveView: (ref: { projectId: string; agentId: string }, toProjectId: string) => void;
    /** Reconcile a project's agent panes in the background (never awaited, never throws). */
    reconcile: (projectId: string) => void;
  };
  terminals: {
    scope: (scopeId: string) => MoveScope | null;
    /** The window left `sourceScopeId` (its record there, if any, leaves). */
    movedOut: (sourceScopeId: string, paneKeys: readonly string[]) => void;
    movedIn: (projectId: string, hostId: string, spec: ConnectionSpec | null, directory: string, paneKey: string) => void;
  };
  /** A project's windows changed (`evt:windows-changed`). */
  windowsChanged: (projectId: string) => void;
  /** The project list changed (a promotion: `evt:projects-changed`). */
  projectsChanged: () => void;
  warn?: (message: string) => void;
}

const MAX_TEXT = 1024;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

function refuse(reason: WindowMoveRefusal, message: string): WindowMoveResult {
  return { ok: false, reason, message };
}

const text = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_TEXT && !v.includes('\0') ? v : null;

/** The request read from the boundary, or the refusal of its shape. */
export function parseWindowMove(raw: unknown): WindowMoveRequest | WindowMoveResult {
  if (!raw || typeof raw !== 'object') return refuse('invalid', 'The request names no window.');
  const r = raw as Record<string, unknown>;
  const projectId = text(r['projectId']);
  const targetProjectId = text(r['targetProjectId']);
  if (!projectId || !targetProjectId) return refuse('invalid', 'The move names no project or no target project.');
  const w = r['window'];
  if (!w || typeof w !== 'object') return refuse('invalid', 'The move names no window.');
  const win = w as Record<string, unknown>;
  let window: WindowMoveTarget;
  if (win['kind'] === 'agent') {
    const agentId = text(win['agentId']);
    if (!agentId) return refuse('invalid', 'The agent window has no id.');
    window = { kind: 'agent', agentId };
  } else if (win['kind'] === 'terminal') {
    // The scope id carries a NUL separator off the home: checked by shape, not by `text`.
    const scopeId = typeof win['scopeId'] === 'string' && win['scopeId'].length > 0 && win['scopeId'].length <= MAX_TEXT * 2 ? win['scopeId'] : null;
    const paneKey = text(win['paneKey']);
    if (!scopeId || !paneKey) return refuse('invalid', 'The terminal window names no scope or pane.');
    window = { kind: 'terminal', scopeId, paneKey };
    if (win['windowIdHint'] !== undefined) {
      const hint = text(win['windowIdHint']);
      if (!hint) return refuse('invalid', 'The window id hint is not an id.');
      window.windowIdHint = hint;
    }
  } else {
    return refuse('invalid', 'The window kind is not known.');
  }
  return { projectId, window, targetProjectId };
}

/**
 * The target's home, or the refusal of an unknown project. A window runs where it is and any project can hold a
 * window on any host, so the target's folder may be on another host than the window. `home` is null for a name-only
 * target (the move locates it at the window's host).
 */
function targetAt(deps: MoveWindowDeps, targetProjectId: string): { nameOnly: boolean; home: string | null } | WindowMoveResult {
  const home = deps.homeHostOf(targetProjectId);
  if (home === null) {
    if (deps.isNameOnly(targetProjectId)) return { nameOnly: true, home: null };
    return refuse('unknown-project', 'The target project does not exist.');
  }
  return { nameOnly: false, home };
}


/** Move one agent's window. `checked` skips the target checks (a terminal move already did them). */
function moveAgent(
  deps: MoveWindowDeps,
  projectId: string,
  agentId: string,
  targetProjectId: string,
  checked: boolean,
): { result: WindowMoveResult; hostId?: string; promoted?: boolean } {
  const record = deps.agents.record(agentId);
  if (!record || record.projectId !== projectId || record.closedAt !== null) {
    return { result: refuse('unknown-window', 'That agent window is not in this project.') };
  }
  let promoted = false;
  if (!checked) {
    const target = targetAt(deps, targetProjectId);
    if ('ok' in target) return { result: target };
    if (target.nameOnly) {
      try {
        deps.promote(targetProjectId, record.hostId, record.directory);
      } catch (err) {
        return { result: refuse('failed', `The target project could not be located: ${errorText(err)}`) };
      }
      promoted = true;
    }
  }
  const undoPromote = (): void => {
    if (promoted && !deps.demote(targetProjectId)) {
      // It stays located: the renderer must hear of it, or it keeps listing the target as name-only.
      deps.warn?.('a located target project was not made name-only again after a refused move');
      deps.projectsChanged();
    }
  };
  try {
    deps.agents.moveRecord(agentId, targetProjectId);
  } catch (err) {
    undoPromote();
    return { result: refuse('failed', `The window could not be moved: ${errorText(err)}`) };
  }
  // The record and the tab memory move together or not at all: a record moved without its memory would list the tab
  // in the target while every restore, restart and older build still finds it in the source.
  let tabMoved: boolean;
  let tabError: string | null = null;
  try {
    tabMoved = deps.agents.moveTab(projectId, targetProjectId, agentId, record.hostId);
  } catch (err) {
    tabMoved = false;
    tabError = errorText(err);
  }
  if (!tabMoved) {
    // The record goes back, so the window stays where it was in every view.
    try {
      deps.agents.moveRecord(agentId, projectId);
    } catch (back) {
      deps.warn?.(`agent window record not moved back after a refused move: ${errorText(back)}`);
    }
    undoPromote();
    return {
      result: refuse(
        'failed',
        tabError !== null
          ? `The window could not be moved: ${tabError}`
          : 'The window could not be moved: its tab is not remembered in this project yet. Try again once it has started.',
      ),
    };
  }
  if (promoted) deps.projectsChanged();
  deps.agents.moveView({ projectId, agentId }, targetProjectId);
  deps.agents.reconcile(projectId);
  deps.agents.reconcile(targetProjectId);
  deps.windowsChanged(projectId);
  deps.windowsChanged(targetProjectId);
  return {
    result: {
      ok: true,
      kind: 'agent',
      windowId: agentWindowId(agentId),
      projectId,
      targetProjectId,
      hostId: record.hostId,
      promoted,
      scopes: [],
    },
    hostId: record.hostId,
    promoted,
  };
}

/** The daemon's refusal text, as a refusal (cockpit-mux/daemon/window_move.go). */
function daemonRefusal(err: unknown): WindowMoveResult {
  if (err instanceof MuxMoveUnsupportedError) return refuse('mux-update-required', err.message);
  const m = errorText(err);
  if (/root pane of a logical session/i.test(m)) {
    return refuse('first-tab', 'This window holds the first tab of its terminal session and cannot move. Move the other windows instead.');
  }
  if (/legacy primary session/i.test(m)) {
    return refuse(
      'legacy-primary',
      "This window is a tab of the first terminal session this host's Cockpit mux started (it also keeps the recovery " +
        'record older versions read): its tabs cannot move to another project. Open a new terminal in the target project instead.',
    );
  }
  if (/private pane/i.test(m)) return refuse('run-window', "The Run panel's terminal is not a tab and stays with its project.");
  if (/target project has only exited sessions/i.test(m)) {
    return refuse('target-exited', "Every terminal tab of the target project has exited: close them, or open a new one there, first.");
  }
  if (/panes have all exited/i.test(m)) return refuse('exited', "This window's terminal session has exited: close the tab instead.");
  if (/mux session not found|not found/i.test(m)) return refuse('unknown-window', 'That window is no longer on the host.');
  return refuse('failed', `The host did not move the window: ${m}`);
}

async function moveTerminal(
  deps: MoveWindowDeps,
  projectId: string,
  window: Extract<WindowMoveTarget, { kind: 'terminal' }>,
  targetProjectId: string,
): Promise<WindowMoveResult> {
  if (window.paneKey === MUX_RUN_KEY) return refuse('run-window', "The Run panel's terminal is not a tab and stays with its project.");
  const scope = deps.terminals.scope(window.scopeId);
  if (!scope) return refuse('host-not-connected', "The window's host is not connected.");
  if (scope.projectId !== projectId) return refuse('invalid', 'The window scope is not this project.');
  if (!scope.connected) return refuse('host-not-connected', "The window's host is not connected.");
  // A terminal runs where it is and any project can hold a window on any host: the target's home may be elsewhere.
  const target = targetAt(deps, targetProjectId);
  if ('ok' in target) return target;
  let topology: MuxTopologySnapshot;
  try {
    topology = await scope.listMuxTopology();
  } catch (err) {
    return refuse('host-not-connected', `The window's host could not be read: ${errorText(err)}`);
  }
  // The pane key decides; the window id the renderer last saw is only a hint.
  const found = topology.sessions
    .flatMap((s) => s.windows)
    .find((w) => w.panes.some((p) => p.kind !== 'agent' && p.key === window.paneKey));
  if (!found) return refuse('unknown-window', 'That window is no longer on the host.');
  if (found.panes.some((p) => p.key === MUX_RUN_KEY)) {
    return refuse('run-window', "The Run panel's terminal is not a tab and stays with its project.");
  }
  // An agent shown as a split moves with the window. Its split is a view that only the project folder's host's mux
  // places: a target whose folder is on another host places none, so the view is taken out of the window before the
  // host moves it (the session keeps running; the agent arrives as a tab of its own). A view that cannot be taken out
  // refuses the move with nothing moved. A harness terminal (a harness TUI in a pty pane) moves like any terminal.
  const splitOut = target.home !== null && target.home !== scope.hostId ? found.panes.filter((p) => p.kind === 'agent') : [];
  // A name-only target is located first: once the host has moved the window it must have a project to be listed in.
  let promoted = false;
  if (target.nameOnly) {
    try {
      deps.promote(targetProjectId, scope.hostId, scope.directory);
    } catch (err) {
      return refuse('failed', `The target project could not be located: ${errorText(err)}`);
    }
    promoted = true;
  }
  for (const pane of splitOut) {
    try {
      await scope.destroyPane(pane.sessionId);
    } catch (err) {
      // Any view already taken out is placed again by the source's next reconcile (a live session gets one pane).
      deps.agents.reconcile(projectId);
      return refuse('failed', `The agent shown in this window could not be taken out of it: ${errorText(err)}`);
    }
  }
  let moved: MuxWindowMoved;
  try {
    moved = await scope.moveMuxWindow(found.windowId, targetProjectId);
  } catch (err) {
    if (promoted && !deps.demote(targetProjectId)) {
      deps.warn?.('a located target project was not made name-only again after the host refused the move');
      deps.projectsChanged();
    }
    if (splitOut.length > 0) deps.agents.reconcile(projectId);
    return daemonRefusal(err);
  }
  // Done on the host from here: what follows is the app's memory of it, logged when it fails.
  if (promoted) deps.projectsChanged();
  const terminalKeys = found.panes.filter((p) => p.kind !== 'agent').map((p) => p.key);
  const keys = [...new Set([...terminalKeys, ...moved.movedKeys])];
  deps.terminals.movedOut(window.scopeId, keys);
  const firstKey = terminalKeys.find((k) => k !== MUX_RUN_KEY);
  if (firstKey) deps.terminals.movedIn(targetProjectId, scope.hostId, scope.spec, scope.directory, firstKey);
  // An agent shown in the window moves with it (its own route: record and tab memory, never the host).
  for (const pane of found.panes) {
    if (pane.kind !== 'agent') continue;
    const agentId = agentIdOfPaneKey(pane.key);
    if (!agentId) continue;
    const r = moveAgent(deps, projectId, agentId, targetProjectId, true);
    if (!r.result.ok) deps.warn?.(`agent shown in a moved window stayed in its project: ${r.result.message}`);
  }
  deps.windowsChanged(projectId);
  deps.windowsChanged(targetProjectId);
  const targetHome = deps.homeHostOf(targetProjectId);
  return {
    ok: true,
    kind: 'terminal',
    windowId: found.windowId,
    projectId,
    targetProjectId,
    hostId: scope.hostId,
    promoted,
    scopes: [window.scopeId, terminalScopeId(targetProjectId, scope.hostId, targetHome ?? scope.hostId)],
  };
}

export async function moveWindow(deps: MoveWindowDeps, raw: unknown): Promise<WindowMoveResult> {
  const req = parseWindowMove(raw);
  if ('ok' in req) return req;
  if (req.projectId === req.targetProjectId) return refuse('same-project', 'The window is already in that project.');
  if (req.window.kind === 'agent') return moveAgent(deps, req.projectId, req.window.agentId, req.targetProjectId, false).result;
  return moveTerminal(deps, req.projectId, req.window, req.targetProjectId);
}
