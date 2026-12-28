/**
 * The agent tabs of a project's presence on a host OTHER than its own folder's, on that presence's own status edges
 * (docs/ARCHITECTURE.md "Agents on Any Host"). The project folder's presence is `panelDataSync`'s (`loadProject`,
 * `clearProject`); this is the same pair for one other host, run from `windows/scopeStatusStore.ts`:
 *
 * - into `connected`: list that presence's sessions (one tab each, on that host) and start its attention feed. Main
 *   restores the remembered sessions of that presence in the background on the same listing.
 * - into `disconnected`/`failed`: forget that host's tabs, live views and statuses. Main detached them on the same
 *   edge; the sessions keep running on their host. Nothing of the project's other presences is touched.
 */
import type { ConnectionState } from '@shared/providers/types';
import { clearAgentProject } from './agentStore';
import { useAttentionStore, watchAttention } from './attentionStore';
import { agentAwayHost, restoreHarnessTabs, useHarnessStore } from './harnessStore';

const down = (state: ConnectionState): boolean => state === 'disconnected' || state === 'failed';

/** `projectId`'s presence on `hostId` (another host than its folder's) moved to `next`. */
export function onAgentPresenceEdge(projectId: string, hostId: string, next: ConnectionState): void {
  if (next === 'connected') {
    void restoreHarnessTabs(projectId, hostId);
    void watchAttention(projectId, hostId);
    return;
  }
  if (!down(next)) return;
  const onIt = (agentId: string): boolean => agentAwayHost(projectId, agentId) === hostId;
  clearAgentProject(projectId, onIt);
  useAttentionStore.getState().clearForDisconnect(projectId, onIt);
  // Last: `onIt` reads the tabs.
  useHarnessStore.getState().clearForDisconnect(projectId, hostId);
}
