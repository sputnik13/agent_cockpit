/**
 * Production wiring of windows on other hosts (docs/ARCHITECTURE.md "Windows on Other Hosts"): the
 * terminal recorder, how an attachment's connection spec is built from a host's address, and the deps of
 * `windows:create` and the folder calls. Built once, after the store is open and the hosts service exists.
 */
import { LOCAL_HOST_ID } from '@shared/hostProject/keys';
import { LOCAL_HOST_NAME } from '@shared/hosts';
import { parseTerminalScopeId } from '@shared/hostProject/scope';
import { consentScopeOf, grokOpenDeps, harnessHostFor, piLevelFor } from '../agent';
import { consentedRoot, LOCAL_SCOPE } from '../agent/consent';
import { loadSettings, saveSettings } from '../config';
import { guardHarnessSpec } from '../ipc/harnessTerminal';
import { logger } from '../logger';
import { hostConnections, sessionManager } from '../providers';
import { RemoteProvider } from '../providers/remote';
import type { ConnectionSpec } from '../providers/types';
import { listRecentFoldersOn, noteRecentFolderOn } from '../store/folders';
import { listHostRecords } from '../store/hosts';
import { resolveLaunchProfileOn } from '../store/launchProfiles';
import { demoteToHomelessProjectOn, getProjectMetaOn, promoteHomelessProjectOn } from '../store/projectMeta';
import { getDb } from '../store/sqlite';
import type { HostsService } from '../hosts';
import type { CreateWindowDeps } from './createWindow';
import { terminalCreator } from './createTerminal';
import type { FolderCheckDeps } from './folderCheck';
import { helperFolderReads, localFolderReads, type HostFolderReads } from './hostFolders';
import { TerminalRecorder } from './terminalRecords';
import { terminalWindowsOf } from './windowsCreateIpc';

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

/**
 * `directory` on `hostId` was used to start something: it becomes a recent folder of that host. Never fails its
 * caller (a recent folder is a convenience).
 */
export function folderUsedOn(hostId: string, directory: string): void {
  try {
    noteRecentFolderOn(getDb(), hostId, directory);
  } catch (err) {
    logger.warn(`recent folder not saved: ${err instanceof Error ? err.message : String(err)}`, 'windows');
  }
}

/** What `folderReadsOn` needs of the host connections: looking one up, never creating or connecting one. */
export interface FolderHostLookup {
  /** The stored host records (id and identity key). */
  records: () => ReadonlyArray<{ id: string; identityKey: string }>;
  /** The connection of a host identity if one exists; asking never creates one. */
  peek: (identityKey: string) => { isUp(): boolean; rpc(): ReturnType<Parameters<typeof helperFolderReads>[0]> } | undefined;
}

/**
 * How folders are read on `hostId` right now (docs/ARCHITECTURE.md "Choosing a folder"): this computer with plain
 * `fs`; another host through its helper, only while something already connected it. Null when nothing is connected
 * to it. It only LOOKS a connection up (`peek`): it never creates one, connects one or asks about a host key.
 */
export function folderReadsOn(lookup: FolderHostLookup, local: () => HostFolderReads = localFolderReads) {
  return (hostId: string): HostFolderReads | null => {
    if (hostId === LOCAL_HOST_ID) return local();
    const record = lookup.records().find((r) => r.id === hostId);
    const host = record ? lookup.peek(record.identityKey) : undefined;
    if (!host || !host.isUp()) return null;
    return helperFolderReads(() => host.rpc());
  };
}

/** Wire the attachment spec into the SessionManager and build the recorder and the create deps. */
export function createTerminalWindows(
  hosts: Pick<HostsService, 'list'>,
  changed: (projectId: string) => void,
  projectsChanged: () => void = () => {},
): {
  recorder: TerminalRecorder;
  deps: CreateWindowDeps;
  folderCheck: FolderCheckDeps;
  recentFolders: (hostId: string) => string[];
} {
  const specFor = scopeSpecFrom(hosts);
  sessionManager.setScopeSpec(specFor);
  const homeOf = (projectId: string) => sessionManager.homeLocationOf(projectId);
  const homeHostOf = (projectId: string): string | null => homeOf(projectId)?.hostId ?? null;
  const recorder = new TerminalRecorder({
    db: getDb,
    specOf: (scopeId) => sessionManager.attachmentSpec(scopeId),
    scopeConnected: (scopeId) => sessionManager.statusOf(scopeId)?.state === 'connected',
    homeHostOf,
    changed,
    warn: (message) => logger.warn(message, 'windows'),
  });
  const hostNamed = (hostId: string): string | null =>
    hostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : (hosts.list().find((h) => h.hostId === hostId)?.name ?? null);
  const hostKnown = (hostId: string): boolean =>
    hostId === LOCAL_HOST_ID || hosts.list().some((h) => h.hostId === hostId && h.addressFields !== null);
  const realDirectory = async (scopeId: string, directory: string): Promise<string | null> => {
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
  };
  const deps: CreateWindowDeps = {
    homeOf,
    hostKnown,
    hostName: (hostId) => hostNamed(hostId) ?? hostId,
    attach: (projectId, hostId, directory) => sessionManager.attach(projectId, hostId, directory),
    realDirectory,
    createTerminal: terminalCreator({
      provider: (scopeId) => sessionManager.get(scopeId),
      callbackReady: (projectId) => sessionManager.callbackReady(projectId),
      assertOrdinaryHarnessLaunch: (projectId) => {
        if (resolveLaunchProfileOn(getDb(), projectId)) throw new Error('This project now uses a named launch profile. Open a native session from New agent.');
      },
      recorder,
      windowsOf: (projectId) => terminalWindowsOf({ recorder, homeOf }, projectId),
      homeHostOf,
      folderUsed: folderUsedOn,
      warn: (message) => logger.warn(message, 'windows'),
    }),
    // The gate every harness terminal window answers to (`terminal:new-window` runs the same one). On a remote host
    // the approval, the executable and grok's reads are that host's (`harnessHostFor`).
    harnessSpec: async (scopeId, request) => {
      const at = parseTerminalScopeId(scopeId);
      const provider = sessionManager.get(scopeId);
      if (!at || !provider) throw new Error('the project is no longer connected there');
      const spec = await guardHarnessSpec(
        provider,
        request,
        { load: loadSettings, save: saveSettings },
        piLevelFor(at.projectId, at.hostId ?? undefined),
        grokOpenDeps(at.projectId, at.hostId ?? undefined, provider),
        harnessHostFor(at.projectId, at.hostId ?? undefined, provider),
      );
      if (!spec) throw new Error('invalid harness terminal request');
      return spec;
    },
    // The same record and scope as agent:start: the approval of the host the window is asked on (the project's
    // presence there), never the project folder's host's by default.
    consentedRoot: (scopeId, harness, directory) => {
      const at = parseTerminalScopeId(scopeId);
      if (!at) throw new Error('not a terminal scope');
      return consentedRoot(
        { load: loadSettings, save: saveSettings },
        harness,
        directory,
        consentScopeOf(at.projectId, at.hostId ?? undefined),
      );
    },
    // A name-only project's first window places it (the same promotion a window moved into it makes).
    nameOnly: {
      is: (projectId) => getProjectMetaOn(getDb(), projectId)?.homeless === true,
      locate: (projectId, hostId, directory) => {
        const spec = specFor(projectId, hostId, directory);
        if (!spec) throw new Error(`no address is known for host ${hostId}`);
        promoteHomelessProjectOn(getDb(), projectId, spec);
      },
      unlocate: async (projectId) => {
        // The refused window may have connected the new home: nothing may stay open for a project that has none.
        try {
          if (sessionManager.get(projectId)) await sessionManager.close(projectId);
        } catch (err) {
          logger.warn(`a project placed for a refused window did not close: ${err instanceof Error ? err.message : String(err)}`, 'windows');
        }
        let undone = false;
        try {
          undone = demoteToHomelessProjectOn(getDb(), projectId);
        } catch (err) {
          logger.warn(`a project placed for a refused window was not made name-only again: ${err instanceof Error ? err.message : String(err)}`, 'windows');
        }
        // Still located: the renderer must hear of it, or it keeps listing the project as name-only.
        if (!undone) projectsChanged();
      },
      located: () => projectsChanged(),
    },
  };
  // What an attachment's listings said ends with its provider (closed, rebuilt, a failed connect).
  sessionManager.onEviction((scopeId) => recorder.scopeEnded(scopeId));
  const folderCheck: FolderCheckDeps = {
    homeOf,
    hostKnown,
    hostName: (hostId) => hostNamed(hostId) ?? hostId,
    reads: folderReadsOn({ records: listHostRecords, peek: (key) => hostConnections.peek(key) }),
    warn: (message) => logger.warn(message, 'windows'),
  };
  const recentFolders = (hostId: string): string[] => listRecentFoldersOn(getDb(), hostId).map((f) => f.directory);
  return { recorder, deps, folderCheck, recentFolders };
}
