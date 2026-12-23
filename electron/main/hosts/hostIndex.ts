/**
 * Which host each project runs on, as the hosts service last listed it (docs/design/ui-ux-revamp.md, package 15).
 * Log entries about a project carry the host's id and name (`projectLogScope`), so the Logs view's host strip and
 * host filter can key on a stable id. This is a cache of the last `hosts:list` answer, never a second source of
 * hosts: nothing reads the SSH configuration or the store to fill it, so logging stays free of I/O. A project it does
 * not list yet gets no host id (a local project still gets `local`).
 */
import type { HostInfo } from '@shared/hosts';

const byProject = new Map<string, { hostId: string; name: string }>();

/** Remember the hosts a `hosts:list` answer named (replacing what was known). */
export function noteHosts(hosts: readonly Pick<HostInfo, 'hostId' | 'name' | 'projectIds'>[]): void {
  byProject.clear();
  for (const h of hosts) for (const p of h.projectIds) byProject.set(p, { hostId: h.hostId, name: h.name });
}

/** The host a project ran on at the last listing, if it was listed. */
export function hostOfProject(projectId: string): { hostId: string; name: string } | undefined {
  return byProject.get(projectId);
}

/** Test-only. */
export function resetHostIndexForTest(): void {
  byProject.clear();
}
