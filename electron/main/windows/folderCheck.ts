/**
 * `folders:check` (docs/ARCHITECTURE.md "Windows on Other Hosts", "Choosing a folder"): what the Host and Folder
 * control shows under its field before a create. Read-only, on any listed host something is already connected to;
 * it never connects one. It answers that the path is a folder that can be listed and, best effort, the git branch
 * it is on, and nothing else about it. It enables a button and grants nothing: main checks the folder again when
 * the window is created (`windows:create` refuses `directory-missing`) and an agent's real path at start.
 *
 * Order: the path's shape (FS7), the project, the host, the connection, then the folder itself. A host that cannot
 * be asked now (not connected, an older helper, no answer in time, a failed read) reads nothing more and says the
 * folder is checked when the window opens.
 */
import { folderPathRefusal, type FolderCheckRefusal, type FolderCheckResult } from '@shared/folders';
import type { Location } from '@shared/hostProject/keys';
import { hostIdOf, type FolderReadDeps } from './folderList';
import { FolderReadsTimeout, FolderReadsUnsupported, type FolderFacts } from './hostFolders';

export interface FolderCheckDeps extends FolderReadDeps {
  /** The project's own location, or null when there is no such project. */
  homeOf: (projectId: string) => Location | null;
}

function refuse(reason: FolderCheckRefusal, message: string): FolderCheckResult {
  return { ok: false, reason, message };
}

export async function checkFolder(deps: FolderCheckDeps, raw: unknown): Promise<FolderCheckResult> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const projectId = hostIdOf(r['projectId']);
  const hostId = hostIdOf(r['hostId']);
  if (!projectId || !hostId) return refuse('invalid', 'The check names no project or host.');
  const shape = folderPathRefusal(r['path']);
  if (shape !== null) return refuse('invalid', shape);
  const path = r['path'] as string;
  if (!deps.homeOf(projectId)) return refuse('unknown-project', 'The project no longer exists.');
  if (!deps.hostKnown(hostId)) return refuse('unknown-host', 'The host is not known: add it in Hosts first.');
  const host = deps.hostName(hostId);
  const reads = deps.reads(hostId);
  if (!reads) return refuse('not-connected', `Not connected to ${host}: the folder is checked when the window opens.`);
  let facts: FolderFacts;
  try {
    facts = await reads.check(path);
  } catch (err) {
    if (err instanceof FolderReadsUnsupported) {
      return refuse('unsupported', `${host} runs an older helper that cannot check folders: the folder is checked when the window opens.`);
    }
    if (err instanceof FolderReadsTimeout) {
      return refuse('timeout', `${host} did not answer in time: the folder is checked when the window opens.`);
    }
    deps.warn?.(`folder check on ${host} failed: ${err instanceof Error ? err.message : String(err)}`);
    return refuse('failed', `The folder could not be checked on ${host}: it is checked when the window opens.`);
  }
  if (facts.status === 'missing') return refuse('missing', `No such folder on ${host}.`);
  if (facts.status === 'unreadable') return refuse('unreadable', `That folder cannot be read on ${host}.`);
  return { ok: true, git: facts.git };
}
