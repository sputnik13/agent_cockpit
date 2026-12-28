/**
 * The one rename of an agent tab, for every way the user asks (the pane's `/rename <name>`, a rename from the tab
 * strip): the name is cleaned by the one title rule (`checkSessionTitle`), the tab takes it (the app's label,
 * `terminalTabLabelsStore`), and then the harness's own session is renamed through `agent.rename` (Claude: its
 * session title, shown in earlier sessions; Codex: `thread/name/set`; Pi: `set_session_name`). So both ways leave
 * the tab and the session with the same name, or say why the session kept its own.
 */
import { checkSessionTitle } from '@shared/agent/sessionTitle';
import { agentCockpit } from '../providerClient';
import { useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';
import { ipcErrorText } from '../providerClient/ipcError';

/** A refused name: nothing was renamed. */
export class AgentRenameRefused extends Error {
  constructor(
    message: string,
    readonly reason: 'empty' | 'too-long',
  ) {
    super(message);
    this.name = 'AgentRenameRefused';
  }
}

/** What the strip and the pane say when the tab took the name and the session did not. */
export const sessionNotRenamed = (why: string): string => `The tab is renamed, but the session could not be: ${why}`;

/** What main answers when it holds no session for the tab (never started in this run, not restored). */
const NOT_HELD = /agent session not found/i;

/**
 * Rename agent `agentId`'s tab and its session. Resolves with the name both now have; rejects with
 * {@link AgentRenameRefused} (nothing renamed) or with an error whose message is {@link sessionNotRenamed} (the tab
 * is renamed, the session is not: a harness that cannot rename, a host that refused, or a session main does not hold).
 *
 * The renderer does not decide whether the session is held: main does. A restored tab that was never shown here is
 * held (the restore pass starts its session again under its own agent id), so it is renamed like any other.
 */
export async function renameAgentTab(projectId: string, agentId: string, name: string): Promise<string> {
  const checked = checkSessionTitle(name);
  if ('refused' in checked) throw new AgentRenameRefused(checked.text, checked.refused);
  const { title } = checked;
  useTerminalTabLabelsStore.getState().rename(projectId, `agent:${agentId}`, title);
  try {
    await agentCockpit.agent.rename({ projectId, agentId }, title);
  } catch (err) {
    const why = ipcErrorText(err);
    throw new Error(sessionNotRenamed(NOT_HELD.test(why) ? 'its session is not open: show the tab, then rename it again' : why));
  }
  return title;
}
