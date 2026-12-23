/**
 * Production wiring of windows on other hosts (docs/ARCHITECTURE.md "Windows on Other Hosts"): the
 * terminal recorder, how an attachment's connection spec is built from a host's address, and the deps of
 * `windows:create`. Built once, after the store is open and the hosts service exists.
 */
import { LOCAL_HOST_ID } from '@shared/hostProject/keys';
import { LOCAL_HOST_NAME } from '@shared/hosts';
import { isHomeScopeId } from '@shared/hostProject/scope';
import { consentScopeOf } from '../agent';
import { consentedRoot, LOCAL_SCOPE } from '../agent/consent';
import { loadSettings, saveSettings } from '../config';
import { logger } from '../logger';
import { sessionManager } from '../providers';
import { RemoteProvider } from '../providers/remote';
import type { ConnectionSpec } from '../providers/types';
import { getDb } from '../store/sqlite';
import type { HostsService } from '../hosts';
import type { CreateWindowDeps } from './createWindow';
import { TerminalRecorder } from './terminalRecords';

export { registerWindowsCreateIpc } from './windowsCreateIpc';
export { TerminalRecorder } from './terminalRecords';

/** The spec of project P's attachment to `hostId` at `directory`: this computer, or the host's address as listed. */
export function scopeSpecFrom(hosts: Pick<HostsService, 'list'>) {
  return (_projectId: string, hostId: string, directory: string): ConnectionSpec | null => {
    if (hostId === LOCAL_HOST_ID) return { kind: 'local', rootPath: directory };
    const address = hosts.list().find((h) => h.hostId === hostId)?.addressFields;
    if (!address) return null;
    return { kind: 'remote', ...address, remotePath: directory };
  };
}

/** Wire the attachment spec into the SessionManager and build the recorder and the create deps. */
export function createTerminalWindows(
  hosts: Pick<HostsService, 'list'>,
  changed: (projectId: string) => void,
): { recorder: TerminalRecorder; deps: CreateWindowDeps } {
  sessionManager.setScopeSpec(scopeSpecFrom(hosts));
  const recorder = new TerminalRecorder({
    db: getDb,
    specOf: (scopeId) => sessionManager.attachmentSpec(scopeId),
    scopeConnected: (scopeId) => sessionManager.statusOf(scopeId)?.state === 'connected',
    changed,
    warn: (message) => logger.warn(message, 'windows'),
  });
  const hostNamed = (hostId: string): string | null =>
    hostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : (hosts.list().find((h) => h.hostId === hostId)?.name ?? null);
  const deps: CreateWindowDeps = {
    homeOf: (projectId) => sessionManager.homeLocationOf(projectId),
    hostKnown: (hostId) =>
      hostId === LOCAL_HOST_ID || hosts.list().some((h) => h.hostId === hostId && h.addressFields !== null),
    hostName: (hostId) => hostNamed(hostId) ?? hostId,
    backend: () => loadSettings().terminalBackend,
    attach: (projectId, hostId, directory) => sessionManager.attach(projectId, hostId, directory),
    realDirectory: async (scopeId, directory) => {
      const provider = sessionManager.get(scopeId);
      if (!provider) return null;
      if (provider instanceof RemoteProvider) {
        try {
          return await provider.resolveAgentDirectory(directory);
        } catch {
          return null;
        }
      }
      return LOCAL_SCOPE.resolve(directory);
    },
    // Only at a project's home (an agent window off it is refused first): the same record and scope as agent:start.
    consentedRoot: (scopeId, harness, directory) => {
      if (!isHomeScopeId(scopeId)) throw new Error('agent-other-host');
      return consentedRoot({ load: loadSettings, save: saveSettings }, harness, directory, consentScopeOf(scopeId));
    },
  };
  // What an attachment's listings said ends with its provider (closed, rebuilt, a failed connect).
  sessionManager.onEviction((scopeId) => recorder.scopeEnded(scopeId));
  return { recorder, deps };
}
