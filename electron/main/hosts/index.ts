/**
 * The app's hosts service, wired to the project store, the host records, the
 * shared SSH pool key and the host connection owners (step 3c of
 * docs/ARCHITECTURE.md "Hosts (first-class, derived from projects)").
 */
import { hostConnections, sessionManager } from '../providers';
import { hostLinkKey } from '../providers/remote/hostLink';
import { resolveSshTarget } from '../providers/remote/sshConfigResolve';
import {
  addHost,
  applyHostEdit,
  ensureHostRecords,
  hostUses,
  listHostAddresses,
  removeHost,
  setHostLabel,
} from '../store/hosts';
import { getActiveProjectId, listProjects, setActiveProjectId } from '../store/projects';
import { getDb } from '../store/sqlite';
import { listWindowsOn } from '../store/windows';
import { parseTerminalScopeId } from '@shared/hostProject/scope';
import { forgetPersistedActive, HostsService } from './hostsService';

export { HostsService } from './hostsService';
export { registerHostsIpc } from './hostsIpc';

/** Build the service (once, after the store is open). `projectsChanged` tells the windows an edit rewrote projects. */
export function createHostsService(projectsChanged: () => void): HostsService {
  return new HostsService({
    listProjects,
    records: {
      ensure: ensureHostRecords,
      setLabel: setHostLabel,
      addresses: listHostAddresses,
      add: addHost,
      applyEdit: applyHostEdit,
      uses: hostUses,
      remove: removeHost,
    },
    // The same key `HostConnectionManager.hostFor` uses (no host-key options), so a host here is one owner there.
    // The pool key reads only the address fields of a spec (`resolveSshTarget`).
    identify: (address) => {
      const target = resolveSshTarget(address);
      return {
        key: hostLinkKey({ kind: 'remote', ...address, remotePath: '' }),
        target: { user: target.user, host: target.host, port: target.port, identityPath: target.identityPath },
      };
    },
    hostStatus: (key) => hostConnections.peek(key)?.status(),
    onHostStatus: (listener) => hostConnections.onHostStatus(listener),
    sessions: {
      connect: (projectId) => sessionManager.connect(projectId),
      disconnect: (projectId) => sessionManager.disconnect(projectId),
      // The same eviction a project's own Edit uses (projects:update): the next open builds a provider from the new spec.
      close: (projectId) => sessionManager.close(projectId),
      isOpen: (projectId) => sessionManager.get(projectId) !== undefined,
      forgetActive: (projectIds) => forgetPersistedActive(getActiveProjectId, setActiveProjectId, projectIds),
    },
    projectsChanged,
    // Windows of existing projects on hosts other than their home (P4.5): those hosts are listed and connected too.
    windowUses: () => {
      const projects = new Set(listProjects().map((p) => p.id));
      return listWindowsOn(getDb()).records.flatMap((r) => {
        if (!projects.has(r.projectId) || r.closedAt !== null) return [];
        const home = sessionManager.homeLocationOf(r.projectId);
        if (!home || home.hostId === r.hostId) return [];
        return [{ hostId: r.hostId, projectId: r.projectId, address: r.conn, directory: r.directory }];
      });
    },
    attach: (projectId, hostId, directory) => sessionManager.attach(projectId, hostId, directory),
    attachmentsOn: (hostId) =>
      sessionManager.listScopes().filter((id) => parseTerminalScopeId(id)?.hostId === hostId),
  });
}
