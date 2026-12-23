/**
 * Where the cockpit mux places each of a project's agents (docs/design/unified-tabs.md "Agent panes in the mux
 * topology"): the topology says which window and pane, main's report says whether the pane's session is still
 * there. Derived, never stored. Off the mux backend, or when main reports `supported: false`, every set is
 * empty and agent tabs behave exactly as before.
 */
import { useMemo } from 'react';
import { agentCockpit } from '../providerClient';
import { useSettingsStore } from '../settings';
import { agentPaneEntries, useAgentPanesStore } from '../agent/agentPanesStore';
import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { agentPlacements, type AgentPlacement } from '../terminal/muxTopologyModel';

export interface AgentPlacementView {
  supported: boolean;
  /** The daemon is proven to create agent panes: "start an agent beside this pane" may be offered. */
  canCreate: boolean;
  /** Agents with a pane in the shown logical session. */
  placed: ReadonlyMap<string, AgentPlacement>;
  /** Agents whose pane sits in a terminal window (rendered inside that window's split, not as their own body). */
  inSplit: ReadonlySet<string>;
  /** Agents whose pane is there but whose session is gone. */
  ended: ReadonlySet<string>;
  /** The in-split agent whose pane is the active pane of the active window (the strip highlights its tab). */
  focusedInSplit: string | null;
  /**
   * Agents whose missing tab may still come back (mux only): the topology holds a pane for them and main's report,
   * once it has answered, still lists them. Such an agent's saved strip slot and name are kept while its tab is
   * missing: its tab comes back from the report (an ended pane) or the registry. An agent main left out of its
   * report (closed: its pane is only waiting to be destroyed) is not awaited, so the strip's agent list settles.
   */
  awaitedAgents: ReadonlySet<string>;
  /** A reconcile for the project is in flight (mux only): the agent list may still gain ended panes' tabs. */
  reportPending: boolean;
}

const NO_PLACEMENT = {
  supported: false,
  canCreate: false,
  placed: new Map(),
  inSplit: new Set(),
  ended: new Set(),
  focusedInSplit: null,
} satisfies Partial<AgentPlacementView>;
const NONE: AgentPlacementView = { ...NO_PLACEMENT, awaitedAgents: new Set(), reportPending: false };

export function useAgentPlacement(projectId: string): AgentPlacementView {
  const mux = useSettingsStore((s) => s.settings.terminalBackend) === 'cockpit-mux';
  const report = useAgentPanesStore((s) => s.byProject[projectId]);
  const reportPending = useAgentPanesStore((s) => !!s.pending[projectId]);
  const snapshot = useMuxTopologyStore((s) => muxSliceOf(s, projectId).snapshot);
  return useMemo(() => {
    if (!mux) return NONE;
    const all = agentPlacements(snapshot);
    const topologyAgents = new Set(all.keys());
    // No report (not answered yet, or cleared on a disconnect) or `supported: false`: nothing is placed, so every
    // agent keeps its own body and nothing is mounted inside the split.
    if (!report?.supported) return { ...NO_PLACEMENT, awaitedAgents: topologyAgents, reportPending };
    const entries = agentPaneEntries(report);
    const placed = new Map([...all].filter(([id]) => entries.has(id)));
    const inSplit = new Set([...placed].filter(([, p]) => p.inSplit).map(([id]) => id));
    const session = snapshot.sessions.find((s) => s.sessionId === snapshot.activeSessionId) ?? snapshot.sessions[0];
    const activeWindow = session?.windows.find((w) => w.windowId === session.activeWindowId);
    const focusedInSplit =
      [...inSplit].find((id) => {
        const at = placed.get(id)!;
        return at.windowId === activeWindow?.windowId && at.paneId === activeWindow.activePaneId;
      }) ?? null;
    return {
      supported: true,
      canCreate: report.canCreate === true,
      placed,
      inSplit,
      ended: new Set([...entries].filter(([, e]) => e.state === 'ended').map(([id]) => id)),
      focusedInSplit,
      awaitedAgents: new Set([...topologyAgents].filter((id) => entries.has(id))),
      reportPending,
    };
  }, [mux, report, reportPending, snapshot]);
}

/** Make the daemon's active pane the agent's pane (after its window was selected); a failure leaves the selection as it was. */
export async function selectAgentPane(projectId: string, at: AgentPlacement): Promise<void> {
  try {
    const snapshot = await agentCockpit.muxSessions.selectPane(projectId, at.sessionId, at.windowId, at.paneId);
    useMuxTopologyStore.getState().commit(projectId, snapshot);
  } catch {
    // The pane stays where the daemon had it; the agent tab is still selected.
  }
}
