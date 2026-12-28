/**
 * What an inbox row says about where an item is: the project's label, the window's (agent tab's) name and the host.
 * The live tab's name wins over the one main remembered; a project that no longer exists keeps its id out of sight.
 */
import { HARNESS_LABELS } from '@shared/agent/types';
import type { InboxItem } from '@shared/agent/inbox';
import { useProjectsStore } from '../providerClient';
import { useHarnessStore } from '../agent/harnessStore';

export function projectLabelOf(projectId: string): string {
  return useProjectsStore.getState().projects.find((p) => p.id === projectId)?.label ?? 'Unknown project';
}

/**
 * Where an inbox item's agent runs: the host main's record of the agent names, else (an agent on the project folder's
 * host) the project folder's: the remote host's name, or `local`. Never the project's folder host for an agent main
 * placed on another host.
 */
export function itemHostOf(item: Pick<InboxItem, 'projectId' | 'host'>): string {
  return item.host ?? projectHostOf(item.projectId);
}

/** Where a project's folder is: the remote host's name, or `local`. */
export function projectHostOf(projectId: string): string {
  const p = useProjectsStore.getState().projects.find((x) => x.id === projectId);
  return p?.connection.kind === 'remote' ? p.connection.host : 'local';
}

export function windowNameOf(item: Pick<InboxItem, 'projectId' | 'agentId' | 'name' | 'harness'>): string {
  const tab = useHarnessStore.getState().byProject[item.projectId]?.tabs.find((t) => t.agentId === item.agentId);
  const live = tab?.title?.trim();
  if (live) return live;
  if (item.name?.trim()) return item.name.trim();
  const harness = tab?.harness ?? item.harness;
  return harness ? HARNESS_LABELS[harness] : 'Agent';
}
