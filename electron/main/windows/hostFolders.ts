/**
 * How main reads the folders of ONE host (docs/ARCHITECTURE.md "Windows on Other Hosts", "Choosing a folder"):
 * this computer with plain `fs`, any other host through the folder methods of its helper. Both answer the same two
 * things under the same bounds, and neither reads anything but folders:
 *
 * - a listing is the FOLDERS directly inside an absolute path (a name and a link mark each; never a file, a size or
 *   a date), at most `FOLDER_LIST_CAP` of them within `FOLDER_TIME_LIMIT_MS`, and it says when it was cut short;
 * - a check says whether an absolute path is a folder that can be listed, and the git branch it is on.
 *
 * Nothing below the given path is walked. A link to a folder is listed (marked) by asking only whether it leads to
 * a folder; the path itself is resolved by the operating system as typed, so naming a link lists its target.
 *
 * What a host's helper answers is checked here as if it were unknown text: every name is one path segment with no
 * control character, the dot rule and the typed name are applied again, and the cap holds whatever was sent.
 */
import { execFile } from 'node:child_process';
import type { Dir } from 'node:fs';
import { opendir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FOLDER_LIST_CAP,
  FOLDER_TIME_LIMIT_MS,
  folderNameMatches,
  isFolderName,
  type FolderEntry,
} from '@shared/folders';
import { HelperRpcError, type HelperRpcClient } from '../providers/remote/rpcClient';

export type FolderStatus = 'ok' | 'missing' | 'unreadable';

export interface FolderListing {
  status: FolderStatus;
  folders: FolderEntry[];
  truncated: 'entries' | 'time' | null;
}

export interface FolderFacts {
  status: FolderStatus;
  /** The repository the folder is in (`branch` null: a detached head); null: in none; `'unknown'`: git could not say. */
  git: { branch: string | null } | 'unknown' | null;
}

export interface HostFolderReads {
  /** The folders directly inside `path` whose names contain `prefix`. */
  list(path: string, prefix: string): Promise<FolderListing>;
  check(path: string): Promise<FolderFacts>;
}

/** The host's helper has no folder methods (it is older than this app). */
export class FolderReadsUnsupported extends Error {
  constructor() {
    super('the host has no folder listing');
    this.name = 'FolderReadsUnsupported';
  }
}

/** The host said nothing about the path within the time limit. */
export class FolderReadsTimeout extends Error {
  constructor() {
    super('the folder read took too long');
    this.name = 'FolderReadsTimeout';
  }
}

const LATE = Symbol('late');

/** `work`, or `LATE` once `ms` passed. A result (or a failure) that arrives later is dropped. */
function within<T>(work: Promise<T>, ms: number): Promise<T | typeof LATE> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(LATE), Math.max(0, ms));
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

const byName = (a: FolderEntry, b: FolderEntry): number => {
  const x = a.name.toLowerCase();
  const y = b.name.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

// ---- This computer ----

/** "Not there" and "not allowed" as a status; null for any other failure. */
function statusOfError(err: unknown): FolderStatus | null {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'ENAMETOOLONG') return 'missing';
  if (code === 'EACCES' || code === 'EPERM') return 'unreadable';
  return null;
}

export interface FolderBounds {
  /** Most names a listing holds. */
  cap: number;
  /** How long a listing may take. */
  timeMs: number;
  now: () => number;
}

const LOCAL_BOUNDS: FolderBounds = { cap: FOLDER_LIST_CAP, timeMs: FOLDER_TIME_LIMIT_MS, now: Date.now };

/** `dir` is closed once whatever it is still doing ends (a close waits behind a read in flight). */
function closeLater(dir: Dir): void {
  dir.close().catch(() => undefined);
}

export async function listLocalFolders(path: string, prefix: string, bounds: FolderBounds = LOCAL_BOUNDS): Promise<FolderListing> {
  const deadline = bounds.now() + bounds.timeMs;
  const left = (): number => deadline - bounds.now();
  let dir: Dir;
  try {
    // `opendir` refuses anything but a folder at once (a named pipe is never waited on).
    const opened = await within(opendir(path), left());
    if (opened === LATE) throw new FolderReadsTimeout();
    dir = opened;
  } catch (err) {
    const status = statusOfError(err);
    if (status === null) throw err;
    return { status, folders: [], truncated: null };
  }
  const folders: FolderEntry[] = [];
  let truncated: FolderListing['truncated'] = null;
  try {
    for (;;) {
      if (left() <= 0) {
        truncated = 'time';
        break;
      }
      const entry = await within(dir.read(), left());
      if (entry === LATE) {
        truncated = 'time';
        break;
      }
      if (entry === null) break;
      const name = entry.name;
      if (!isFolderName(name) || !folderNameMatches(name, prefix)) continue;
      let link = false;
      if (entry.isSymbolicLink()) {
        // Only whether the link leads to a folder: it is never entered.
        const target = await within(
          stat(join(path, name)).then(
            (info) => info.isDirectory(),
            () => false,
          ),
          left(),
        );
        if (target === LATE) {
          truncated = 'time';
          break;
        }
        if (!target) continue;
        link = true;
      } else if (!entry.isDirectory()) {
        continue; // a file, a socket, a device: never listed
      }
      if (folders.length >= bounds.cap) {
        truncated = 'entries';
        break;
      }
      folders.push({ name, link });
    }
  } catch (err) {
    if (folders.length === 0) {
      const status = statusOfError(err);
      if (status === null) throw err;
      return { status, folders: [], truncated: null };
    }
    // Part of the folder was read: what was found stands, marked as cut short.
    truncated = 'time';
  } finally {
    closeLater(dir);
  }
  return { status: 'ok', folders: folders.sort(byName), truncated };
}

/** How long each of the two git reads of a check may take. */
const GIT_TIMEOUT_MS = 1000;
/** How long the file-system part of a check may take. */
const CHECK_FS_MS = 1500;

interface GitRun {
  /** The exit code; null when git did not run to its end (not installed, killed at the time limit). */
  exit: number | null;
  stdout: string;
  stderr: string;
}

function runGit(cwd: string, args: string[], timeoutMs: number): Promise<GitRun> {
  return new Promise((resolve) => {
    execFile(
      'git',
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        // Messages in one language (the "not a repository" answer is recognized by its text); no lock for a read.
        env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C', GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout, stderr) => {
        const code = (err as (Error & { code?: unknown }) | null)?.code;
        resolve({ exit: err === null ? 0 : typeof code === 'number' ? code : null, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

/** Whether `dir` is inside a git work tree and, there, its branch. Two reads that change nothing. */
export async function localGitOf(dir: string, timeoutMs: number = GIT_TIMEOUT_MS): Promise<FolderFacts['git']> {
  const inside = await runGit(dir, ['rev-parse', '--is-inside-work-tree'], timeoutMs);
  if (inside.exit !== 0) return inside.exit !== null && inside.stderr.includes('not a git repository') ? null : 'unknown';
  if (inside.stdout.trim() !== 'true') return null; // inside a .git directory or a bare repository
  const head = await runGit(dir, ['symbolic-ref', '--short', '-q', 'HEAD'], timeoutMs);
  if (head.exit === 0) return { branch: head.stdout.trim() || null };
  return head.exit === 1 ? { branch: null } : 'unknown';
}

export async function checkLocalFolder(
  path: string,
  git: (dir: string) => Promise<FolderFacts['git']> = localGitOf,
  fsMs: number = CHECK_FS_MS,
): Promise<FolderFacts> {
  const end = Date.now() + fsMs;
  let dir: Dir;
  try {
    const opened = await within(opendir(path), end - Date.now());
    if (opened === LATE) throw new FolderReadsTimeout();
    dir = opened;
  } catch (err) {
    const status = statusOfError(err);
    if (status === null) throw err;
    return { status, git: null };
  }
  try {
    // One entry is asked for and none is reported: only whether the folder can be listed.
    const first = await within(dir.read(), end - Date.now());
    if (first === LATE) throw new FolderReadsTimeout();
  } catch (err) {
    if (err instanceof FolderReadsTimeout) throw err;
    return { status: 'unreadable', git: null };
  } finally {
    closeLater(dir);
  }
  return { status: 'ok', git: await git(path) };
}

/** This computer's folders. */
export function localFolderReads(): HostFolderReads {
  return { list: (path, prefix) => listLocalFolders(path, prefix), check: (path) => checkLocalFolder(path) };
}

// ---- Another host, through its helper ----

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const NOT_UNDERSTOOD = 'the host answered something that is not a folder answer';

function statusOf(v: unknown): FolderStatus {
  if (v === 'ok' || v === 'missing' || v === 'unreadable') return v;
  throw new Error(NOT_UNDERSTOOD);
}

/** A helper's listing as main accepts it: only folder names, narrowed and capped again, whatever was sent. */
export function parseFolderListing(answer: unknown, prefix: string, cap: number = FOLDER_LIST_CAP): FolderListing {
  if (!isRecord(answer)) throw new Error(NOT_UNDERSTOOD);
  const status = statusOf(answer['status']);
  if (status !== 'ok') return { status, folders: [], truncated: null };
  const sent = answer['folders'];
  if (!Array.isArray(sent)) throw new Error(NOT_UNDERSTOOD);
  const cut = answer['truncated'];
  // An unknown word still means "not whole".
  let truncated: FolderListing['truncated'] = cut === undefined || cut === null || cut === '' ? null : cut === 'entries' ? 'entries' : 'time';
  const seen = new Set<string>();
  const folders: FolderEntry[] = [];
  for (const item of sent) {
    if (!isRecord(item)) continue;
    const name = item['name'];
    if (!isFolderName(name) || !folderNameMatches(name, prefix) || seen.has(name)) continue;
    if (folders.length >= cap) {
      truncated = truncated ?? 'entries';
      break;
    }
    seen.add(name);
    folders.push({ name, link: item['link'] === true });
  }
  return { status, folders: folders.sort(byName), truncated };
}

/** A helper's check as main accepts it. */
export function parseFolderFacts(answer: unknown): FolderFacts {
  if (!isRecord(answer)) throw new Error(NOT_UNDERSTOOD);
  const status = statusOf(answer['status']);
  if (status !== 'ok') return { status, git: null };
  const git = answer['git'];
  if (git === 'none') return { status, git: null };
  if (git !== 'repo') return { status, git: 'unknown' };
  const branch = answer['branch'];
  // A branch is shown as text: one that is not plain printable text is not shown.
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  const named = typeof branch === 'string' && branch.length > 0 && branch.length <= 255 && !/[\u0000-\u001f\u007f]/.test(branch);
  return { status, git: { branch: named ? branch : null } };
}

type FolderRpc = Pick<HelperRpcClient, 'folderList' | 'folderCheck'>;

/** A helper that does not know `method` (it is older than this app), or one that gave up on a path in time. */
function typedFailure(err: unknown, method: 'folderList' | 'folderCheck'): unknown {
  if (!(err instanceof HelperRpcError)) return err;
  if (err.message === `unknown method "${method}"`) return new FolderReadsUnsupported();
  if (err.message === `${method}: timed out`) return new FolderReadsTimeout();
  return err;
}

/**
 * The folders of a host, read through its helper. `rpc` answers the host's live client or throws; it is asked per
 * read and never connects anything. A helper that does not answer within `limitMs` is not waited for.
 */
export function helperFolderReads(rpc: () => FolderRpc, limitMs: number = FOLDER_TIME_LIMIT_MS): HostFolderReads {
  const ask = async (method: 'folderList' | 'folderCheck', call: (client: FolderRpc) => Promise<unknown>): Promise<unknown> => {
    let answer: unknown;
    try {
      answer = await within(call(rpc()), limitMs);
    } catch (err) {
      throw typedFailure(err, method);
    }
    if (answer === LATE) throw new FolderReadsTimeout();
    return answer;
  };
  return {
    list: async (path, prefix) => parseFolderListing(await ask('folderList', (c) => c.folderList(path, prefix)), prefix),
    check: async (path) => parseFolderFacts(await ask('folderCheck', (c) => c.folderCheck(path))),
  };
}
