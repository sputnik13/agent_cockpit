import { agentCockpit } from '../providerClient';
import { useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { tabLabelsOf, useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';
import { useHarnessStore } from './harnessStore';

/**
 * Fork a session into a new tab (docs/design/agent-pane-controls.md "Fork"). Main takes the harness, directory and
 * session from the source and checks consent there; the renderer names only the source tab (its label, for the new
 * tab's "<name> (fork)"). The new tab is added after the others and selected, as a session from the launcher is; the
 * source tab stays as it is. Resolves with the new agent id.
 */
export async function forkSession(projectId: string, agentId: string): Promise<string> {
  const label =
    tabLabelsOf(useTerminalTabLabelsStore.getState(), projectId)[`agent:${agentId}`] ??
    useHarnessStore.getState().byProject[projectId]?.tabs.find((t) => t.agentId === agentId)?.title;
  const forked = await agentCockpit.agent.fork({ projectId, agentId }, label);
  useHarnessStore
    .getState()
    .addTab(projectId, { agentId: forked.agentId, title: forked.title, harness: forked.harness, sessionId: null, cwd: forked.cwd }, true);
  useWorkspaceTabsStore.getState().setActive(projectId, `agent:${forked.agentId}`);
  return forked.agentId;
}
