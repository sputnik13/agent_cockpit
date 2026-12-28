/**
 * Which presence an agent tab is on (docs/ARCHITECTURE.md "Agents on Any Host"). An agent session runs on ONE host:
 * the host of its project's own folder, or another listed host the project is attached to. Main resolves every call
 * of an agent by its own window record; the renderer reads the same record (and, for a tab it opened itself and that
 * has no record yet, the host it asked for) only to show the tab on its host and to apply THAT presence's status to
 * it: listing, attention and teardown run per presence, so a host that is down affects only the tabs on it.
 *
 * Every function names its project; nothing here reads the active project.
 */
import { terminalScopeId } from '@shared/hostProject/scope';
import { useSessionStore } from '../providerClient';
import { useNavigationStore } from '../workspace/navigationStore';
import { useAgentWindowsStore } from './agentWindowsStore';

/** The host of the project's own folder, as main told it (null: not known yet). */
export const projectFolderHostOf = (projectId: string): string | null =>
  useNavigationStore.getState().scopes[projectId]?.home?.hostId ?? null;

/**
 * The host main's record puts an agent tab on when that is not the project folder's host; null on the project
 * folder's host, for a tab with no record, and while the project folder's host is not known.
 */
export function recordedAwayHost(projectId: string, agentId: string): string | null {
  const home = projectFolderHostOf(projectId);
  const hostId = useAgentWindowsStore.getState().facts[projectId]?.[agentId]?.hostId;
  return home !== null && hostId !== undefined && hostId !== home ? hostId : null;
}

/**
 * The presence store's key of `projectId` on `awayHostId` (null or undefined: the project folder's host, whose key
 * is the project id). Never shown, stored or put in the DOM.
 */
export function agentPresenceKey(projectId: string, awayHostId: string | null | undefined): string {
  return awayHostId ? terminalScopeId(projectId, awayHostId, projectFolderHostOf(projectId)) : projectId;
}

/** Whether the presence an agent tab is on is connected. */
export function agentPresenceConnected(projectId: string, awayHostId: string | null | undefined): boolean {
  return useSessionStore.getState().statuses[agentPresenceKey(projectId, awayHostId)]?.state === 'connected';
}
