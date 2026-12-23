/**
 * Tells main which agent tab is on screen: the active tab of the active project, when it is an agent tab. Main's
 * attention ledger records no event for that window while the app window has focus, and visiting a window clears
 * its events (docs/ARCHITECTURE.md "Attention Inbox"). The call names the project explicitly.
 */
import { agentCockpit, useProjectsStore } from '../providerClient';
import { useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';

const AGENT_PREFIX = 'agent:';

/** The agent tab on screen, as `{projectId, agentId}` (agentId null when the active tab is not an agent tab). */
export function visibleAgentTab(): { projectId: string | null; agentId: string | null } {
  const projectId = useProjectsStore.getState().activeId;
  if (!projectId) return { projectId: null, agentId: null };
  const active = useWorkspaceTabsStore.getState().byProject[projectId]?.active ?? null;
  return { projectId, agentId: active?.startsWith(AGENT_PREFIX) ? active.slice(AGENT_PREFIX.length) : null };
}

/** Report the visible agent tab now and on every change. The returned function unsubscribes. */
export function initAttentionVisibility(): () => void {
  const api = agentCockpit?.attention;
  if (!api || typeof api.setVisible !== 'function') return () => {};
  let last: string | null = null;
  const report = (): void => {
    const v = visibleAgentTab();
    const key = `${v.projectId ?? ''} ${v.agentId ?? ''}`;
    if (key === last) return;
    last = key;
    void api.setVisible(v.projectId, v.agentId).catch(() => {});
  };
  const offProjects = useProjectsStore.subscribe(report);
  const offTabs = useWorkspaceTabsStore.subscribe(report);
  report();
  return () => {
    offProjects();
    offTabs();
  };
}
