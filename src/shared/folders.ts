/**
 * Folders on a host as the Host and Folder controls see them (docs/ARCHITECTURE.md "Windows on Other Hosts",
 * "Choosing a folder"): the listing that serves completion and Browse, the check that runs before a create, and the
 * folders the app remembers. Main owns all of it; the renderer names a host id and an absolute path and never an
 * address.
 */

/** Longest path main accepts (FS7). */
export const MAX_FOLDER_PATH = 4096;
/** Longest folder name a listing holds or narrows by. */
export const MAX_FOLDER_NAME = 255;
/** Most folder names one listing answers (FS4); a longer one says it was cut short. */
export const FOLDER_LIST_CAP = 500;
/** How long one listing or check of a host may take (FS4). */
export const FOLDER_TIME_LIMIT_MS = 5000;

/**
 * Why a path cannot name a folder on a host, or null when its SHAPE is acceptable (FS7): absolute, no NUL or
 * control character, bounded. Checked by main before a path reaches a host, and by the field for its message.
 */
export function folderPathRefusal(path: unknown): string | null {
  if (typeof path !== 'string' || path.length === 0) return 'Type a folder.';
  if (path.length > MAX_FOLDER_PATH) return 'That path is too long.';
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
  if (/[\u0000-\u001f\u007f]/.test(path)) return 'A folder path cannot hold a control character.';
  if (!path.startsWith('/')) return 'Type an absolute path (it starts with /).';
  return null;
}

// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Whether `name` is a folder name a listing may hold: one path segment the folder field can carry. Main applies it
 * to every name a host answers, whatever the host sent.
 */
export function isFolderName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length > 0 &&
    name.length <= MAX_FOLDER_NAME &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !CONTROL.test(name)
  );
}

/** Whether `prefix` is a name being typed (possibly nothing yet): text of one segment, with no control character. */
export function isFolderPrefix(prefix: unknown): prefix is string {
  return typeof prefix === 'string' && prefix.length <= MAX_FOLDER_NAME && !prefix.includes('/') && !CONTROL.test(prefix);
}

/**
 * Whether a listing narrowed by `prefix` may hold `name`: the name contains what was typed (case ignored), and a dot
 * name is listed only once the typed name starts with a dot.
 */
export function folderNameMatches(name: string, prefix: string): boolean {
  if (name.startsWith('.') && !prefix.startsWith('.')) return false;
  return name.toLowerCase().includes(prefix.toLowerCase());
}

/**
 * `folders:list`: the folders directly inside `path` on `hostId` (FS1 to FS4). Addressed by host and absolute path
 * only; never by a project, a tab or anything on screen.
 */
export interface FolderListRequest {
  /** `local`, or an `agent_cockpit_hosts` id. */
  hostId: string;
  /** Absolute path of the folder to list, on that host. */
  path: string;
  /** The name being typed inside it: only names that contain it are answered, dot names only when it starts with a dot. */
  prefix?: string;
}

/** One folder of a listing: its name, and whether it is a link that leads to a folder. Nothing else (FS3). */
export interface FolderEntry {
  name: string;
  link: boolean;
}

export type FolderListRefusal =
  /** The path's or the prefix's shape (FS7). */
  | 'invalid'
  | 'unknown-host'
  /** Nothing is connected to that host; a listing never connects (FS2). */
  | 'not-connected'
  /** The host runs a helper that has no folder listing. */
  | 'unsupported'
  /** The host did not answer within {@link FOLDER_TIME_LIMIT_MS}. */
  | 'timeout'
  /** No such folder, or the path is not a folder. */
  | 'missing'
  | 'unreadable'
  /** The read failed for another reason. */
  | 'failed';

export type FolderListResult =
  | {
      ok: true;
      /** At most {@link FOLDER_LIST_CAP} folders, sorted by name. */
      folders: FolderEntry[];
      /** Why the listing is not whole: more folders than the cap, or the time limit; null for a whole listing. */
      truncated: 'entries' | 'time' | null;
    }
  | { ok: false; reason: FolderListRefusal; message: string };

/** `folders:check`: is `path` a folder the project can use on `hostId`? */
export interface FolderCheckRequest {
  projectId: string;
  /** `local`, or an `agent_cockpit_hosts` id. */
  hostId: string;
  /** Absolute path on that host. */
  path: string;
}

export type FolderCheckRefusal =
  /** The path's shape (FS7). */
  | 'invalid'
  | 'unknown-project'
  | 'unknown-host'
  /** Nothing is connected to that host; a check never connects (FS2). The folder is checked when the window is created. */
  | 'not-connected'
  /** The host runs a helper that has no folder check: the folder is checked when the window is created. */
  | 'unsupported'
  /** The host did not answer within {@link FOLDER_TIME_LIMIT_MS}: the folder is checked when the window is created. */
  | 'timeout'
  /** The check failed for another reason: the folder is checked when the window is created. */
  | 'failed'
  /** No such folder, or the path is not a folder. */
  | 'missing'
  /** It is a folder and cannot be listed. */
  | 'unreadable';

/** The refusals that say nothing about the folder: main checks it when the window is created. */
export const FOLDER_CHECK_DEFERRED: readonly FolderCheckRefusal[] = ['not-connected', 'unsupported', 'timeout', 'failed'];

export type FolderCheckResult =
  | {
      /** `path` is a folder on that host and can be listed. Nothing else about it is answered. */
      ok: true;
      /**
       * The git repository it is in (`branch` null: a detached head); null when it is in none, and `'unknown'` when
       * git could not say in time.
       */
      git: { branch: string | null } | 'unknown' | null;
    }
  | { ok: false; reason: FolderCheckRefusal; message: string };

/** `windows:terminal-folders`: the stored folder of each terminal pane on the project folder's host, by pane key. */
export type TerminalFolders = Record<string, string>;
