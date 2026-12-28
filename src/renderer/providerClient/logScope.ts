import type { LogScope, LogsFilter, LogWindowKind } from '@shared/logs';
import { LOCAL_HOST_ID } from '@shared/hosts';
import { selectHostOfProject, useHostsStore } from '../hosts/hostsStore';
import { useProjectsStore } from './projectsStore';

/**
 * The scope of a renderer entry about a project: its id, its label, the host of a remote project, and the host's id
 * and name from the host list (`local` for a local project before the list has loaded).
 */
export function projectLogScope(projectId: string | null | undefined): LogScope | undefined {
  if (!projectId) return undefined;
  const project = useProjectsStore.getState().projects.find((p) => p.id === projectId);
  const scope: LogScope = { project: projectId };
  if (project) {
    scope.projectName = project.label;
    if (project.connection.kind === 'remote') scope.host = project.connection.host;
  }
  const host = selectHostOfProject(projectId)(useHostsStore.getState());
  if (host) {
    scope.hostId = host.hostId;
    scope.hostName = host.name;
  } else if (project && project.connection.kind !== 'remote') {
    scope.hostId = LOCAL_HOST_ID;
  }
  return scope;
}

/**
 * The scope of a renderer entry about a read AT a location: the project, with the host of that location (its id,
 * name and address), never the host of the project's own folder. A read of a location on another host that fails is
 * about that host.
 */
export function locationLogScope(projectId: string | null | undefined, hostId: string | null | undefined): LogScope | undefined {
  const scope = projectLogScope(projectId);
  if (!scope || !hostId) return scope;
  const host = useHostsStore.getState().hosts.find((h) => h.hostId === hostId);
  delete scope.host;
  delete scope.hostName;
  scope.hostId = hostId;
  if (host) {
    scope.hostName = host.name;
    if (host.kind === 'remote') scope.host = host.addressFields?.host ?? host.name;
  }
  return scope;
}

/** The same, about one window (tab) of the project: a terminal's backend id or an agent id, and its name. */
export function windowLogScope(
  projectId: string | null | undefined,
  window: { id: string; kind: LogWindowKind; name?: string | null },
): LogScope | undefined {
  const scope = projectLogScope(projectId);
  if (!scope) return undefined;
  scope.window = window.id;
  scope.windowKind = window.kind;
  if (window.name) scope.windowName = window.name;
  return scope;
}

/**
 * "Show in Logs" from a host's offline state or the Hosts dialog: that host's errors and warnings, from every source.
 * The Logs view matches entries by the host id they carry, or by their project when they carry none (older entries).
 */
export function hostProblemsFilter(hostId: string, name?: string | null): LogsFilter {
  return { levels: ['error', 'warn'], host: { id: hostId, ...(name ? { name } : {}) } };
}

/** "Show in Logs" for a project's error: its errors and warnings, from every source. */
export function projectProblemsFilter(projectId: string | null | undefined): LogsFilter | undefined {
  if (!projectId) return undefined;
  const name = useProjectsStore.getState().projects.find((p) => p.id === projectId)?.label;
  return { levels: ['error', 'warn'], project: { id: projectId, ...(name ? { name } : {}) } };
}
