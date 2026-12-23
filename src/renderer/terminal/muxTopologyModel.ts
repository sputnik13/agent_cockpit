import { agentIdOfPaneKey } from '@shared/agent/panes';
import type {
  MuxTopologyLayoutNode,
  MuxTopologyPane,
  MuxTopologySession,
  MuxTopologySnapshot,
  MuxTopologyWindow,
} from '@shared/providers/types';

/** Renderer-side projection of the daemon's authoritative topology catalog. */
export const EMPTY_MUX_TOPOLOGY: MuxTopologySnapshot = { epoch: '', revision: 0, sessions: [] };

/**
 * IPC requests can finish out of order. Keep the newest daemon snapshot and
 * reject a late response rather than rebuilding tabs from an obsolete catalog.
 */
export function reconcileMuxTopology(
  current: MuxTopologySnapshot,
  incoming: MuxTopologySnapshot,
  retiredEpochs: ReadonlySet<string> = new Set(),
): MuxTopologySnapshot {
  if (incoming.epoch !== current.epoch && retiredEpochs.has(incoming.epoch)) return current;
  if (incoming.epoch !== current.epoch) return incoming;
  if (incoming.revision < current.revision) return current;
  // `session.topology` assigns a monotonically increasing observation revision
  // to every read, including the idle poll.  Keep the current object when its
  // daemon-owned content is unchanged: otherwise each poll re-renders the
  // active window and the focus-restoration effect steals focus from unrelated
  // controls such as Settings and Run inputs.
  if (
    incoming.activeSessionId === current.activeSessionId &&
    JSON.stringify(incoming.sessions) === JSON.stringify(current.sessions)
  ) {
    // Advance the observation watermark so a delayed older mutation cannot
    // subsequently replace this read, but reuse the nested catalog objects.
    // Effects that depend on the active session/window therefore remain idle
    // and cannot steal browser focus on every poll.
    return incoming.revision === current.revision ? current : { ...incoming, sessions: current.sessions };
  }
  return incoming;
}

export type PaneDirection = 'left' | 'right' | 'up' | 'down';

interface PaneBounds {
  paneId: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * Find the nearest pane sharing the requested physical edge. Center-only
 * comparisons incorrectly make a full-height left pane's ArrowDown jump into
 * the lower-right quadrant; that edge has no inverse. Restricting candidates
 * to touching rectangles prevents a full-height left pane's ArrowDown from
 * jumping into the lower-right quadrant. Branch-return preference is owned by
 * the interaction layer, which has the user's preceding directional move.
 */
export function adjacentMuxPane(
  layout: MuxTopologyLayoutNode | null,
  panes: MuxTopologyPane[],
  activePaneId: string,
  direction: PaneDirection,
): MuxTopologyPane | null {
  const bounds = muxPaneBounds(layout);
  const active = bounds.find((item) => item.paneId === activePaneId);
  if (!active) return null;
  const target = nearestDirectionalBound(bounds, active, direction);
  if (!target) return null;
  return target ? (panes.find((pane) => pane.paneId === target.paneId) ?? null) : null;
}

function nearestDirectionalBound(
  bounds: PaneBounds[],
  active: PaneBounds,
  direction: PaneDirection,
): PaneBounds | undefined {
  return bounds
    .filter((candidate) => candidate.paneId !== active.paneId && sharesDirectionalEdge(active, candidate, direction))
    .sort((left, right) => paneDistance(active, left, direction) - paneDistance(active, right, direction))[0];
}

function sharesDirectionalEdge(active: PaneBounds, candidate: PaneBounds, direction: PaneDirection): boolean {
  const epsilon = 1e-6;
  if (direction === 'left')
    return candidate.x + candidate.width <= active.x + epsilon && overlaps(active.y, active.height, candidate.y, candidate.height);
  if (direction === 'right')
    return candidate.x >= active.x + active.width - epsilon && overlaps(active.y, active.height, candidate.y, candidate.height);
  if (direction === 'up')
    return candidate.y + candidate.height <= active.y + epsilon && overlaps(active.x, active.width, candidate.x, candidate.width);
  return candidate.y >= active.y + active.height - epsilon && overlaps(active.x, active.width, candidate.x, candidate.width);
}

function overlaps(start: number, length: number, otherStart: number, otherLength: number): boolean {
  return Math.min(start + length, otherStart + otherLength) - Math.max(start, otherStart) > 1e-6;
}

function muxPaneBounds(
  layout: MuxTopologyLayoutNode | null,
  x = 0,
  y = 0,
  width = 1,
  height = 1,
): PaneBounds[] {
  if (!layout) return [];
  if (layout.paneId) return [{ paneId: layout.paneId, x, y, width, height }];
  const ratio = layout.ratio ?? 0.5;
  if (layout.direction === 'vertical') {
    return [
      ...muxPaneBounds(layout.first, x, y, width, height * ratio),
      ...muxPaneBounds(layout.second, x, y + height * ratio, width, height * (1 - ratio)),
    ];
  }
  return [
    ...muxPaneBounds(layout.first, x, y, width * ratio, height),
    ...muxPaneBounds(layout.second, x + width * ratio, y, width * (1 - ratio), height),
  ];
}

function paneDistance(active: PaneBounds, candidate: PaneBounds, direction: PaneDirection): number {
  const horizontal = direction === 'left' || direction === 'right';
  const primary = horizontal
    ? Math.abs(candidate.x + candidate.width / 2 - (active.x + active.width / 2))
    : Math.abs(candidate.y + candidate.height / 2 - (active.y + active.height / 2));
  const cross = horizontal
    ? Math.abs(candidate.y + candidate.height / 2 - (active.y + active.height / 2))
    : Math.abs(candidate.x + candidate.width / 2 - (active.x + active.width / 2));
  return primary + cross * 2;
}

/**
 * Window IDs are opaque identities. The daemon's `windowOrder` is the only
 * placement relation the UI may use for tabs, fallback, or previous/next
 * navigation. Retain a defensive append-only fallback for a mixed-version
 * daemon that has not yet sent the additive field.
 */
export function orderedMuxWindows(session: MuxTopologySession): MuxTopologyWindow[] {
  const byID = new Map(session.windows.map((window) => [window.windowId, window]));
  const ordered: MuxTopologyWindow[] = [];
  for (const windowID of session.windowOrder) {
    const window = byID.get(windowID);
    if (!window) continue;
    ordered.push(window);
    byID.delete(windowID);
  }
  return [...ordered, ...byID.values()];
}

/** An agent pane: an identity placed in the topology, with no pty (docs/design/mux-agent-panes.md). */
export const isAgentPane = (pane: Pick<MuxTopologyPane, 'kind'>): boolean => pane.kind === 'agent';

/** The window holds at least one terminal pane: it is a terminal tab. A window of agent panes only is not. */
export const windowHasTerminal = (window: MuxTopologyWindow): boolean => window.panes.some((p) => !isAgentPane(p));

/** The windows of a session that are terminal tabs (an agent-only window is the agent's own tab, not a terminal). */
export const terminalMuxWindows = (session: MuxTopologySession): MuxTopologyWindow[] =>
  orderedMuxWindows(session).filter(windowHasTerminal);

/**
 * The terminal window a session shows: its active window when that holds a terminal pane, else its first terminal
 * window. The ONE fallback rule for a daemon whose active window is agent-only (an agent's own tab): the terminal
 * body (`TerminalPanel`) renders this window and the strip's terminal adapter reports it as the active terminal tab,
 * so the two never disagree.
 */
export function shownTerminalWindow(session: MuxTopologySession | undefined): MuxTopologyWindow | undefined {
  if (!session) return undefined;
  const windows = terminalMuxWindows(session);
  return windows.find((w) => w.windowId === session.activeWindowId) ?? windows[0];
}

/** The window's terminal pane to act on: the active one when it is a terminal, else the first terminal pane. */
export function terminalPaneOf(window: MuxTopologyWindow): MuxTopologyPane | null {
  const active = window.panes.find((p) => p.paneId === window.activePaneId);
  if (active && !isAgentPane(active)) return active;
  return window.panes.find((p) => !isAgentPane(p)) ?? null;
}

/** True when any session of the snapshot holds a terminal pane. */
export const snapshotHasTerminal = (snapshot: MuxTopologySnapshot): boolean =>
  snapshot.sessions.some((s) => s.windows.some(windowHasTerminal));

export interface AgentPlacement {
  sessionId: string;
  windowId: string;
  paneId: string;
  /** The pane sits in a window that also holds a terminal pane: the agent shows inside that terminal tab. */
  inSplit: boolean;
}

/**
 * Where the topology places each agent pane, by agent id (the pane's own key is `agent:<id>`; the host
 * reference is never parsed here). Only the session the strip shows, so a tab and its body agree.
 */
export function agentPlacements(snapshot: MuxTopologySnapshot): Map<string, AgentPlacement> {
  const out = new Map<string, AgentPlacement>();
  const session = snapshot.sessions.find((s) => s.sessionId === snapshot.activeSessionId) ?? snapshot.sessions[0];
  if (!session) return out;
  for (const window of session.windows) {
    const inSplit = windowHasTerminal(window);
    for (const pane of window.panes) {
      const agentId = isAgentPane(pane) ? agentIdOfPaneKey(pane.key) : null;
      if (agentId) out.set(agentId, { sessionId: session.sessionId, windowId: window.windowId, paneId: pane.paneId, inSplit });
    }
  }
  return out;
}
