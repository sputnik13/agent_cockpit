/**
 * `folders:list` (docs/ARCHITECTURE.md "Windows on Other Hosts", "Choosing a folder"): the folders directly inside
 * an absolute path on one host, for the Host and Folder control's completion and its Browse tree.
 *
 * The request names a host id and an absolute path, and nothing is resolved from a project, a tab or what is on
 * screen. Order: the request's shape (the host id, the path, the name being typed), then the host (it must be one
 * main lists), then whether anything is connected to it. A listing never connects a host: with nothing connected it
 * answers `not-connected` and reads nothing. Only then is the host asked (`hostFolders.ts`), and its answer is
 * clamped to the cap here, whatever it holds.
 */
import {
  FOLDER_LIST_CAP,
  folderPathRefusal,
  isFolderPrefix,
  type FolderEntry,
  type FolderListRefusal,
  type FolderListResult,
} from '@shared/folders';
import { FolderReadsTimeout, FolderReadsUnsupported, type FolderListing, type HostFolderReads } from './hostFolders';

export interface FolderReadDeps {
  /** Whether main knows `hostId` (this computer, or a listed host). */
  hostKnown: (hostId: string) => boolean;
  /** A host's display name (for messages). */
  hostName: (hostId: string) => string;
  /**
   * How folders are read on `hostId` right now, or null when nothing is connected to it. It never connects, and
   * never asks about a host key.
   */
  reads: (hostId: string) => HostFolderReads | null;
  /** A read that failed for a reason the user is not told in full. */
  warn?: (message: string) => void;
}

function refuse(reason: FolderListRefusal, message: string): FolderListResult {
  return { ok: false, reason, message };
}

/** A host id as a request may name it. */
export const hostIdOf = (v: unknown): string | null =>
  typeof v === 'string' && v.length > 0 && v.length <= 1024 && !v.includes('\0') ? v : null;

/**
 * The listing as it leaves main: never more than `cap` folders (cut short says so), each rebuilt from its name and
 * its link mark, so nothing else a reader held about a folder can ride along.
 */
export function clampListing(listing: FolderListing, cap: number = FOLDER_LIST_CAP): { folders: FolderEntry[]; truncated: FolderListing['truncated'] } {
  const folders = listing.folders.slice(0, cap).map((f) => ({ name: f.name, link: f.link === true }));
  return { folders, truncated: listing.folders.length > cap ? (listing.truncated ?? 'entries') : listing.truncated };
}

export async function listFolders(deps: FolderReadDeps, raw: unknown): Promise<FolderListResult> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const hostId = hostIdOf(r['hostId']);
  if (!hostId) return refuse('invalid', 'The listing names no host.');
  const shape = folderPathRefusal(r['path']);
  if (shape !== null) return refuse('invalid', shape);
  const path = r['path'] as string;
  const prefix = r['prefix'] === undefined ? '' : r['prefix'];
  if (!isFolderPrefix(prefix)) return refuse('invalid', 'A folder name cannot hold a / or a control character.');
  if (!deps.hostKnown(hostId)) return refuse('unknown-host', 'The host is not known: add it in Hosts first.');
  const host = deps.hostName(hostId);
  const reads = deps.reads(hostId);
  if (!reads) return refuse('not-connected', `Not connected to ${host}: its folders cannot be listed. Type the path.`);
  let listing: FolderListing;
  try {
    listing = await reads.list(path, prefix);
  } catch (err) {
    if (err instanceof FolderReadsUnsupported) {
      return refuse('unsupported', `${host} runs an older helper that cannot list folders. Type the path.`);
    }
    if (err instanceof FolderReadsTimeout) return refuse('timeout', `${host} did not answer in time.`);
    deps.warn?.(`folder listing on ${host} failed: ${err instanceof Error ? err.message : String(err)}`);
    return refuse('failed', `The folders could not be listed on ${host}.`);
  }
  if (listing.status === 'missing') return refuse('missing', `No such folder on ${host}.`);
  if (listing.status === 'unreadable') return refuse('unreadable', `That folder cannot be read on ${host}.`);
  return { ok: true, ...clampListing(listing) };
}
