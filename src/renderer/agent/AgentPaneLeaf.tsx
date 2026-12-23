import { AgentPane } from './AgentPane';
import { EndedAgentBody } from './EndedAgentBody';
import { useAgentPanesStore } from './agentPanesStore';
import { useHarnessStore } from './harnessStore';

/**
 * The body of an agent pane that sits in a terminal window's split on the cockpit mux. It fills the pane's own
 * pixels and has no cell geometry: nothing here measures a size or pushes one to the daemon or the host. It is
 * mounted once per agent by `InSplitAgentHost` (agentPaneHosts.tsx) and shown wherever the pane tree's leaf is;
 * the strip's agent tab for the same agent selects the window instead of showing a second body, so exactly one
 * `AgentPane` is mounted per agent. A session that is gone shows as ended in place (`EndedAgentBody`).
 */
export function AgentPaneLeaf({
  projectId,
  agentId,
  active,
}: {
  projectId: string;
  agentId: string;
  active: boolean;
}): JSX.Element {
  const ended = useAgentPanesStore((s) => s.byProject[projectId]?.panes.find((p) => p.agentId === agentId)?.state === 'ended');
  return (
    <div className="h-full min-h-0 min-w-0">
      {ended ? (
        <EndedAgentBody projectId={projectId} agentId={agentId} />
      ) : (
        <AgentPane
          projectId={projectId}
          agentId={agentId}
          active={active}
          onClosed={() => useHarnessStore.getState().removeTab(projectId, agentId)}
        />
      )}
    </div>
  );
}
