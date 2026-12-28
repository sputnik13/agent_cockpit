/**
 * Reconnect, the same everywhere (docs/ARCHITECTURE.md "One Status per Presence"): the offline card, the status bar
 * and the host list all connect a presence with this one call, on the project folder's host and on any other. It is
 * `windows:create` with `connectOnly`: the attach a create does, with no window made. Main decides; the outcome
 * reaches every surface through the presence store, so nothing here writes a status.
 *
 * Every caller names the project and the host; nothing is resolved from the active project.
 */
import type { WindowCreateRefusal } from '@shared/windows';
import { agentCockpit } from '../providerClient';
import { useNavigationStore } from '../workspace/navigationStore';
import { selectTerminalWindows, useTerminalWindowsStore } from '../windows/terminalWindowsStore';
import { selectWaitingTabs, useWaitingTabsStore } from '../windows/waitingTabsStore';
import { useAgentWindowsStore } from '../agent/agentWindowsStore';

export interface PresenceRefusal {
  reason: WindowCreateRefusal;
  message: string;
}

/** Connect `projectId`'s presence on `hostId`. Resolves to main's refusal, or null once the presence is connected. */
export async function reconnectPresence(projectId: string, hostId: string, directory: string): Promise<PresenceRefusal | null> {
  const result = await agentCockpit.windows.create({ projectId, hostId, kind: 'terminal', directory, connectOnly: true });
  return result.ok ? null : { reason: result.reason, message: result.message };
}

/**
 * A folder of `projectId` on `hostId` to connect the presence with when no tab names one (the status bar, the host
 * list): the project's own folder on its host; elsewhere the folder of one of the project's windows there, else of
 * a tab that waits for that host, else of an agent tab recorded there, else the root (main only needs a folder that
 * exists to attach).
 */
export function folderForPresence(projectId: string, hostId: string): string {
  const home = useNavigationStore.getState().scopes[projectId]?.home ?? null;
  if (home && home.hostId === hostId) return home.root;
  const record = selectTerminalWindows(projectId)(useTerminalWindowsStore.getState()).find((w) => w.hostId === hostId);
  if (record) return record.directory;
  const waiting = selectWaitingTabs(projectId)(useWaitingTabsStore.getState()).find((w) => w.hostId === hostId);
  if (waiting) return waiting.directory;
  // An agent tab recorded on that host: its session's folder.
  const agent = Object.values(useAgentWindowsStore.getState().facts[projectId] ?? {}).find((f) => f.hostId === hostId);
  return agent?.directory ?? '/';
}
