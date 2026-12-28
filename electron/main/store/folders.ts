/**
 * Folders the app remembers (docs/DESIGN.md "Folders (persisted data)"), in two create-only tables an older build
 * ignores:
 *
 * - `agent_cockpit_recent_folders` (migration 0020): the folders a terminal or an agent session was started in,
 *   per profile and per host, newest use first. Bounded per host ({@link RECENT_FOLDERS_PER_HOST}); written only
 *   when something was started there. They are the "recent" quick picks of the Host and Folder controls.
 * - `agent_cockpit_terminal_folders` (migration 0021): the folder a terminal pane on its project folder's host
 *   was created in, by the app's pane key. Bounded per project ({@link TERMINAL_FOLDERS_PER_PROJECT}); a row
 *   leaves when its window is closed or moved.
 *
 * Writes are validated (a row this build writes is always an absolute path on a named host); reads skip a row
 * this build cannot use and never change it. As in ./projects.ts, each function takes an explicit database (`*On`).
 */
import type Database from 'better-sqlite3';

type DB = Database.Database;

/** How many recent folders are kept per host (the oldest use leaves first). */
export const RECENT_FOLDERS_PER_HOST = 20;
/** How many terminal folders are kept per project and host (the oldest leaves first). */
export const TERMINAL_FOLDERS_PER_PROJECT = 500;
const MAX_PATH = 4096;

export interface RecentFolder {
  hostId: string;
  directory: string;
  usedAt: string;
}

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !v.includes('\0');
/** An absolute POSIX directory with no control character (Windows is unsupported). */
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const isFolder = (v: unknown): v is string => typeof v === 'string' && v.startsWith('/') && v.length <= MAX_PATH && !/[\u0000-\u001f\u007f]/.test(v);

/** `/a/b/` and `/a/b` are one folder; `/` stays `/`. */
const trimmed = (directory: string): string => directory.replace(/\/+$/, '') || '/';

/** `directory` on `hostId` was used to start something now: it becomes that host's newest recent folder. */
export function noteRecentFolderOn(db: DB, hostId: string, directory: string, now: Date = new Date()): void {
  if (!isId(hostId) || !isFolder(directory)) throw new Error('recent folder: a host id and an absolute directory are required');
  db.transaction(() => {
    db.prepare(
      `INSERT INTO agent_cockpit_recent_folders (host_id, directory, used_at) VALUES (?, ?, ?)
         ON CONFLICT(host_id, directory) DO UPDATE SET used_at = excluded.used_at`,
    ).run(hostId, trimmed(directory), now.toISOString());
    db.prepare(
      `DELETE FROM agent_cockpit_recent_folders
        WHERE host_id = ? AND directory NOT IN (
          SELECT directory FROM agent_cockpit_recent_folders WHERE host_id = ?
           ORDER BY used_at DESC, directory ASC LIMIT ?)`,
    ).run(hostId, hostId, RECENT_FOLDERS_PER_HOST);
  })();
}

/** The recent folders of `hostId`, newest use first. */
export function listRecentFoldersOn(db: DB, hostId: string): RecentFolder[] {
  const rows = db
    .prepare<[string, number], { host_id: unknown; directory: unknown; used_at: unknown }>(
      `SELECT host_id, directory, used_at FROM agent_cockpit_recent_folders
        WHERE host_id = ? ORDER BY used_at DESC, directory ASC LIMIT ?`,
    )
    .all(hostId, RECENT_FOLDERS_PER_HOST);
  return rows.flatMap((r) =>
    isId(r.host_id) && isFolder(r.directory) && typeof r.used_at === 'string'
      ? [{ hostId: r.host_id, directory: r.directory, usedAt: r.used_at }]
      : [],
  );
}

export interface TerminalFolderKey {
  projectId: string;
  hostId: string;
  paneKey: string;
}

/** The terminal pane `paneKey` of `projectId` on `hostId` was created in `directory`. */
export function setTerminalFolderOn(db: DB, at: TerminalFolderKey, directory: string, now: Date = new Date()): void {
  if (!isId(at.projectId) || !isId(at.hostId) || !isId(at.paneKey) || !isFolder(directory))
    throw new Error('terminal folder: a project, a host, a pane key and an absolute directory are required');
  db.transaction(() => {
    db.prepare(
      `INSERT INTO agent_cockpit_terminal_folders (project_id, host_id, pane_key, directory, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project_id, host_id, pane_key) DO UPDATE SET directory = excluded.directory`,
    ).run(at.projectId, at.hostId, at.paneKey, trimmed(directory), now.toISOString());
    db.prepare(
      `DELETE FROM agent_cockpit_terminal_folders
        WHERE project_id = ? AND host_id = ? AND pane_key NOT IN (
          SELECT pane_key FROM agent_cockpit_terminal_folders WHERE project_id = ? AND host_id = ?
           ORDER BY created_at DESC, pane_key DESC LIMIT ?)`,
    ).run(at.projectId, at.hostId, at.projectId, at.hostId, TERMINAL_FOLDERS_PER_PROJECT);
  })();
}

/** The folder of each terminal pane of `projectId` on `hostId`, by pane key. */
export function terminalFoldersOn(db: DB, projectId: string, hostId: string): Record<string, string> {
  const rows = db
    .prepare<[string, string], { pane_key: unknown; directory: unknown }>(
      'SELECT pane_key, directory FROM agent_cockpit_terminal_folders WHERE project_id = ? AND host_id = ?',
    )
    .all(projectId, hostId);
  const out: Record<string, string> = {};
  for (const r of rows) if (isId(r.pane_key) && isFolder(r.directory)) out[r.pane_key] = r.directory;
  return out;
}

/** One folder a project's terminals were started in on a host (every project; what the location layer owns). */
export interface TerminalFolderPlace {
  projectId: string;
  hostId: string;
  directory: string;
}

/** Every distinct (project, host, folder) the stored terminal folders name. Read only. */
export function listTerminalFolderPlacesOn(db: DB): TerminalFolderPlace[] {
  const rows = db
    .prepare<[], { project_id: unknown; host_id: unknown; directory: unknown }>(
      'SELECT DISTINCT project_id, host_id, directory FROM agent_cockpit_terminal_folders ORDER BY project_id, host_id, directory',
    )
    .all();
  return rows.flatMap((r) =>
    isId(r.project_id) && isId(r.host_id) && isFolder(r.directory)
      ? [{ projectId: r.project_id, hostId: r.host_id, directory: r.directory }]
      : [],
  );
}

/** Forget the folders of `paneKeys` (their window was closed or moved); returns how many rows left. */
export function deleteTerminalFoldersOn(db: DB, projectId: string, hostId: string, paneKeys: readonly string[]): number {
  const del = db.prepare('DELETE FROM agent_cockpit_terminal_folders WHERE project_id = ? AND host_id = ? AND pane_key = ?');
  let removed = 0;
  db.transaction(() => {
    for (const key of paneKeys) removed += del.run(projectId, hostId, key).changes;
  })();
  return removed;
}
