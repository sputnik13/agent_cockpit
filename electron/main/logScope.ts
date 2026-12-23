/**
 * The scope of a log entry about a project: its id, its label when the entry was
 * written (ids are not names), the host of a remote project, and the host's id and
 * name as the hosts list last named them (`local` for a local project). Best-effort:
 * an unknown project, or a store that cannot be read, still yields the id.
 */
import type { LogScope } from '@shared/logs';
import { LOCAL_HOST_ID } from '@shared/hosts';
import { hostOfProject } from './hosts/hostIndex';
import { getProject } from './store/projects';

export function projectLogScope(projectId: string | undefined | null): LogScope | undefined {
  if (!projectId) return undefined;
  const scope: LogScope = { project: projectId };
  try {
    const project = getProject(projectId);
    if (project) {
      scope.projectName = project.label;
      if (project.connection.kind === 'remote') scope.host = project.connection.host;
    }
    const host = hostOfProject(projectId);
    if (host) {
      scope.hostId = host.hostId;
      scope.hostName = host.name;
    } else if (project && project.connection.kind !== 'remote') {
      scope.hostId = LOCAL_HOST_ID;
    }
  } catch {
    /* the id alone */
  }
  return scope;
}
