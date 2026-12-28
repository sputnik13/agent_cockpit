/**
 * A project's presences as a component reads them: the presence store's statuses, the host of the project's own
 * folder, and the hosts the project uses (its recorded terminal and agent windows on other hosts, its tabs that wait
 * for a host). Every
 * input is read by the project id the caller passes; nothing here reads the active project.
 */
import { useMemo } from 'react';
import type { ConnectionStatus } from '@shared/providers/types';
import { usePresenceStore } from '../providerClient';
import { useNavigationStore } from '../workspace/navigationStore';
import { selectTerminalWindows, useTerminalWindowsStore } from '../windows/terminalWindowsStore';
import { selectWaitingTabs, useWaitingTabsStore } from '../windows/waitingTabsStore';
import { selectAgentWindowFacts, useAgentWindowsStore } from '../agent/agentWindowsStore';
import { useHarnessStore } from '../agent/harnessStore';
import { presenceScopeId, presencesOf, type Presence } from './presence';

const NONE: readonly Presence[] = Object.freeze([]);

/** Every presence of `projectId` (the project folder's first); none for no project or a project with no folder host. */
export function useProjectPresences(projectId: string | null): readonly Presence[] {
  const statuses = usePresenceStore((s) => s.statuses);
  const projectFolderHostId = useNavigationStore((s) => (projectId ? (s.scopes[projectId]?.home?.hostId ?? null) : null));
  const records = useTerminalWindowsStore(selectTerminalWindows(projectId ?? ''));
  const waiting = useWaitingTabsStore(selectWaitingTabs(projectId ?? ''));
  // Agent tabs: main's records (a session on another host), and tabs still waiting to start on one.
  const agentFacts = useAgentWindowsStore(selectAgentWindowFacts(projectId ?? ''));
  const agentTabs = useHarnessStore((s) => (projectId ? s.byProject[projectId]?.tabs : undefined));
  return useMemo(() => {
    if (!projectId) return NONE;
    return presencesOf({
      projectId,
      projectFolderHostId,
      usedHostIds: [
        ...records.map((r) => r.hostId),
        ...waiting.map((w) => w.hostId),
        ...Object.values(agentFacts).map((f) => f.hostId),
        ...(agentTabs ?? []).flatMap((t) => (t.hostId ? [t.hostId] : [])),
      ],
      statuses,
    });
  }, [projectId, projectFolderHostId, records, waiting, agentFacts, agentTabs, statuses]);
}

/** The status of `projectId`'s presence on `hostId` (null: nothing reported, or no project). */
export function usePresenceStatus(projectId: string | null, hostId: string | null): ConnectionStatus | null {
  const projectFolderHostId = useNavigationStore((s) => (projectId ? (s.scopes[projectId]?.home?.hostId ?? null) : null));
  return usePresenceStore((s) =>
    projectId && hostId && projectFolderHostId
      ? (s.statuses[presenceScopeId(projectId, hostId, projectFolderHostId)] ?? null)
      : null,
  );
}
