/**
 * An orphaned agent pane (docs/design/unified-tabs.md "Agent panes in the mux topology"): a `kind: 'agent'` pane
 * whose agent has no tab in this app and that main's pane report, once answered, does not list. That is another app
 * profile's pane (its host is that profile's, out of reach here), one left by an older profile of this app, or this
 * profile's pane of an agent closed here whose destroy failed (the report leaves it out). It can
 * never be closed app-first (there is no tab to close), so the Sessions dialog offers to remove the PANE only:
 * destroying the daemon pane stops no session and touches no host. A pane of this profile that the report lists
 * (live or ended) is never an orphan, and with no supported report for the project nothing is (it cannot be told).
 * This is the dialog's view only: main refuses the destroy of this profile's pane unless its agent was closed.
 */
import { agentIdOfPaneKey } from '@shared/agent/panes';
import { useHarnessStore } from './harnessStore';
import { useAgentPanesStore } from './agentPanesStore';

export function isOrphanAgentPane(projectId: string, pane: { paneId: string; key: string }): boolean {
  const agentId = agentIdOfPaneKey(pane.key);
  if (agentId === null) return false;
  const report = useAgentPanesStore.getState().byProject[projectId];
  if (!report?.supported) return false;
  if (report.panes.some((p) => p.paneId === pane.paneId || p.agentId === agentId)) return false;
  const tabs = useHarnessStore.getState().byProject[projectId]?.tabs ?? [];
  return !tabs.some((t) => t.agentId === agentId);
}
