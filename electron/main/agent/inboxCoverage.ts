/**
 * Which presences the attention inbox cannot list (docs/ARCHITECTURE.md "Agents on Any Host", "Attention Inbox"): a
 * presence (a project on one host) that is not connected while the project has agent tabs recorded on it. Coverage
 * goes by the presence an agent runs on, each read from its own status (the one presence model, no second truth): a
 * project whose folder's host is up and whose agent tab on host-b is down is uncovered on host-b.
 */
import type { InboxUncovered } from '@shared/agent/inbox';
import type { ConnectionState } from '@shared/providers/types';

export interface CoverageDeps {
  projects: () => Array<{ id: string; label: string; folderHost: string }>;
  /** The host id of the project's folder; null when it has none now (every record then counts as on the folder's host). */
  folderHostId: (projectId: string) => string | null;
  /** The host ids of the project's remembered, not closed agent tabs, one per tab. */
  recordedHosts: (projectId: string) => string[];
  /** The status of the project's presence on a host (absent: its folder's); undefined when it has no session. */
  stateOf: (projectId: string, hostId?: string) => ConnectionState | undefined;
  /** The name of a host other than the project folder's (`local` for this computer). */
  hostName: (projectId: string, hostId: string) => string;
}

export function inboxCoverageOf(deps: CoverageDeps): InboxUncovered[] {
  return deps.projects().flatMap((p) => {
    const folder = deps.folderHostId(p.id);
    const counts = new Map<string | undefined, number>();
    for (const host of deps.recordedHosts(p.id)) {
      const key = host === folder || folder === null ? undefined : host;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts].flatMap(([hostId, agents]) => {
      const state = deps.stateOf(p.id, hostId) ?? 'disconnected';
      if (state === 'connected') return [];
      return [
        hostId === undefined
          ? { projectId: p.id, label: p.label, host: p.folderHost, agents, state }
          : { projectId: p.id, label: p.label, host: deps.hostName(p.id, hostId), hostId, agents, state },
      ];
    });
  });
}
