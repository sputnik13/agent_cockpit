/**
 * Window records (`agent_cockpit_windows`, migration 0015): the app's memory of a window (a tab) of a
 * project, on any host. Hosts only hold sessions; this table is the membership, the strip order stays
 * in the renderer (`agent-cockpit:tabs:<projectId>`).
 *
 * Rules this store keeps (docs/DESIGN.md "Projects and windows (persisted data)"):
 * - Writes are validated: a record this build writes is always one it can read back.
 * - Reads are tolerant: a row with a value this build does not know (a kind a newer build added, an
 *   address it cannot parse) is reported in `unreadable` with the reason and is never changed or
 *   removed by a listing. A harness name this build does not know is read as is.
 * - A record is removed only when its window leaves ({@link deleteWindowOn}): a confirmed user close or,
 *   for an agent window, the restore rule that forgets a tab nothing can resume (agent/restore.ts). A
 *   listing, an empty or failed backend listing, a disconnected host or a removed project never removes
 *   one. A record whose project no longer exists (removed in an older build) is kept:
 *   {@link orphanWindowsOn}.
 * - `conn_json` is written once, at insert, and never rewritten, so fields a newer build added survive.
 *   `host_id` changes only when the same typed address resolves to another host record
 *   ({@link setWindowHostOn}).
 *
 * Agent windows are read and written by agent/windowRegistry.ts; terminal windows are
 * not recorded yet. Each function takes an explicit database (`*On`), as in ./projects.ts.
 */
import type Database from 'better-sqlite3';
import { HARNESS_IDS, type HarnessId } from '@shared/agent/types';
import { harnessHasTerminalView } from '@shared/agent/terminalCommand';
import { LOCAL_HOST_ID, canonicalRoot } from '@shared/hostProject/keys';

type DB = Database.Database;

export type WindowKind = 'agent' | 'terminal';
export const WINDOW_KINDS: readonly WindowKind[] = ['agent', 'terminal'];

/** The typed address a remote window was created under (the consent and connection key). */
export interface RemoteWindowAddress {
  user: string;
  host: string;
  port: number;
  identityPath?: string;
}

export interface WindowRecord {
  id: string;
  projectId: string;
  kind: WindowKind;
  /** `local`, or an `agent_cockpit_hosts` id. */
  hostId: string;
  /** The address a remote window was created under; null for a local one. */
  conn: RemoteWindowAddress | null;
  /** Absolute directory the window was created in. */
  directory: string;
  /** The location root, once resolved on a connected host; null until then. */
  locationRoot: string | null;
  /** Mux terminal: the app's pane key the daemon holds; null for an agent window. */
  backendRef: string | null;
  /** The harness (agent window, or a harness terminal); null for a plain terminal. */
  harness: string | null;
  title: string | null;
  sortHint: number | null;
  createdAt: string;
  /** Set when a user close could not confirm the backend destroy; null otherwise. */
  closedAt: string | null;
}

/** A stored row this build cannot read as a {@link WindowRecord}. It is kept as is. */
export interface UnreadableWindowRow {
  id: string;
  projectId: string;
  reason: string;
}

export interface WindowListing {
  records: WindowRecord[];
  unreadable: UnreadableWindowRow[];
}

export type WindowRecordErrorCode = 'invalid' | 'exists' | 'not-found';

export class WindowRecordError extends Error {
  readonly code: WindowRecordErrorCode;
  constructor(code: WindowRecordErrorCode, message: string) {
    super(message);
    this.name = 'WindowRecordError';
    this.code = code;
  }
}

export interface NewWindowRecord {
  id: string;
  projectId: string;
  kind: WindowKind;
  hostId: string;
  /** Required for a remote window, absent for a local one. */
  conn?: RemoteWindowAddress | null;
  directory: string;
  locationRoot?: string | null;
  backendRef?: string | null;
  harness?: string | null;
  title?: string | null;
  sortHint?: number | null;
}

export interface WindowPatch {
  title?: string | null;
  /** An agent window's directory after a `/cd` (absolute). */
  directory?: string;
  sortHint?: number | null;
  locationRoot?: string | null;
  backendRef?: string | null;
}

interface WindowRow {
  id: string;
  project_id: string;
  kind: string;
  host_id: string;
  conn_json: string | null;
  directory: string;
  location_root: string | null;
  backend_ref: string | null;
  harness: string | null;
  title: string | null;
  sort_hint: number | null;
  created_at: string;
  closed_at: string | null;
}

/** Longest id, title or reference the store accepts. */
const MAX_TEXT = 1024;

const COLUMNS =
  'id, project_id, kind, host_id, conn_json, directory, location_root, backend_ref, harness, title, sort_hint, created_at, closed_at';

function invalid(message: string): never {
  throw new WindowRecordError('invalid', message);
}

function requireText(name: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) invalid(`${name} is empty`);
  if (value.length > MAX_TEXT) invalid(`${name} is longer than ${MAX_TEXT} characters`);
  if (value.includes('\0')) invalid(`${name} contains NUL`);
  return value;
}

function optionalText(name: string, value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return requireText(name, value);
}

function isAbsolutePath(p: string): boolean {
  return p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p);
}

function checkDirectory(value: unknown): string {
  const dir = requireText('directory', value);
  if (!isAbsolutePath(dir)) invalid(`directory is not absolute: ${dir}`);
  return dir;
}

function checkRoot(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  try {
    return canonicalRoot(requireText('location root', value));
  } catch (err) {
    if (err instanceof WindowRecordError) throw err;
    return invalid((err as Error).message);
  }
}

function checkSortHint(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) invalid('sort hint is not an integer');
  return value;
}

function checkAddress(value: unknown): RemoteWindowAddress {
  if (!value || typeof value !== 'object') invalid('a remote window needs its address');
  const a = value as Partial<RemoteWindowAddress>;
  const user = requireText('address user', a.user);
  const host = requireText('address host', a.host);
  if (typeof a.port !== 'number' || !Number.isInteger(a.port) || a.port < 1 || a.port > 65535) {
    invalid('address port is not a port number');
  }
  const out: RemoteWindowAddress = { user, host, port: a.port };
  if (a.identityPath !== undefined) out.identityPath = requireText('address identity file', a.identityPath);
  return out;
}

/** Read a stored address; null when it is not one (extra fields a newer build added are ignored). */
function readAddress(json: string | null): RemoteWindowAddress | null {
  if (json === null) return null;
  try {
    const parsed = JSON.parse(json) as Partial<RemoteWindowAddress> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const { user, host, port, identityPath } = parsed;
    if (typeof user !== 'string' || typeof host !== 'string' || !user || !host) return null;
    if (typeof port !== 'number' || !Number.isInteger(port)) return null;
    if (identityPath !== undefined && typeof identityPath !== 'string') return null;
    return identityPath === undefined ? { user, host, port } : { user, host, port, identityPath };
  } catch {
    return null;
  }
}

function readRow(row: WindowRow): { record: WindowRecord } | { unreadable: UnreadableWindowRow } {
  const bad = (reason: string) => ({ unreadable: { id: row.id, projectId: row.project_id, reason } });
  if (!(WINDOW_KINDS as readonly string[]).includes(row.kind)) return bad(`unknown kind "${row.kind}"`);
  let conn: RemoteWindowAddress | null = null;
  if (row.host_id !== LOCAL_HOST_ID) {
    conn = readAddress(row.conn_json);
    if (conn === null) return bad('remote window without a readable address');
  }
  return {
    record: {
      id: row.id,
      projectId: row.project_id,
      kind: row.kind as WindowKind,
      hostId: row.host_id,
      conn,
      directory: row.directory,
      locationRoot: row.location_root,
      backendRef: row.backend_ref,
      harness: row.harness,
      title: row.title,
      sortHint: row.sort_hint,
      createdAt: row.created_at,
      closedAt: row.closed_at,
    },
  };
}

/** Validate a new record into the row this store writes. */
function toRow(input: NewWindowRecord, createdAt: string): WindowRow {
  const id = requireText('window id', input.id);
  const projectId = requireText('project id', input.projectId);
  if (!(WINDOW_KINDS as readonly string[]).includes(input.kind)) invalid(`unknown window kind "${String(input.kind)}"`);
  const hostId = requireText('host id', input.hostId);
  let connJson: string | null = null;
  if (hostId === LOCAL_HOST_ID) {
    if (input.conn !== undefined && input.conn !== null) invalid('a local window has no address');
  } else {
    connJson = JSON.stringify(checkAddress(input.conn));
  }
  const harness = optionalText('harness', input.harness);
  if (harness !== null && !(HARNESS_IDS as readonly string[]).includes(harness)) invalid(`unknown harness "${harness}"`);
  if (input.kind === 'agent' && harness === null) invalid('an agent window names its harness');
  // A terminal running a harness's own UI is never written for a harness that has none (agy, decision Q5).
  if (input.kind === 'terminal' && harness !== null && !harnessHasTerminalView(harness as HarnessId)) invalid(`a "${harness}" session has no terminal window`);
  return {
    id,
    project_id: projectId,
    kind: input.kind,
    host_id: hostId,
    conn_json: connJson,
    directory: checkDirectory(input.directory),
    location_root: checkRoot(input.locationRoot),
    backend_ref: optionalText('backend reference', input.backendRef),
    harness,
    title: optionalText('title', input.title),
    sort_hint: checkSortHint(input.sortHint),
    created_at: createdAt,
    closed_at: null,
  };
}

/** Insert a new record. Never replaces one: an id already stored is `exists`. */
export function insertWindowOn(db: DB, input: NewWindowRecord): WindowRecord {
  const row = toRow(input, new Date().toISOString());
  const info = db
    .prepare(
      `INSERT INTO agent_cockpit_windows (${COLUMNS})
         VALUES (@id, @project_id, @kind, @host_id, @conn_json, @directory, @location_root, @backend_ref,
                 @harness, @title, @sort_hint, @created_at, @closed_at)
         ON CONFLICT(id) DO NOTHING`,
    )
    .run(row);
  if (info.changes === 0) throw new WindowRecordError('exists', `window ${row.id} is already recorded`);
  const read = readRow(row);
  if ('unreadable' in read) throw new Error(`window ${row.id} was written unreadable: ${read.unreadable.reason}`);
  return read.record;
}

/** The record of `id`; null when there is none or this build cannot read it. */
export function getWindowOn(db: DB, id: string): WindowRecord | null {
  const row = db.prepare<[string], WindowRow>(`SELECT ${COLUMNS} FROM agent_cockpit_windows WHERE id = ?`).get(id);
  if (!row) return null;
  const read = readRow(row);
  return 'record' in read ? read.record : null;
}

/** Records, oldest first, optionally of one project or one host. Rows this build cannot read are reported apart. */
export function listWindowsOn(db: DB, filter: { projectId?: string; hostId?: string } = {}): WindowListing {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.projectId !== undefined) {
    clauses.push('project_id = ?');
    params.push(filter.projectId);
  }
  if (filter.hostId !== undefined) {
    clauses.push('host_id = ?');
    params.push(filter.hostId);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT ${COLUMNS} FROM agent_cockpit_windows ${where} ORDER BY created_at ASC, rowid ASC`)
    .all(...params) as WindowRow[];
  const listing: WindowListing = { records: [], unreadable: [] };
  for (const row of rows) {
    const read = readRow(row);
    if ('record' in read) listing.records.push(read.record);
    else listing.unreadable.push(read.unreadable);
  }
  return listing;
}

function requireChange(changes: number, id: string): void {
  if (changes === 0) throw new WindowRecordError('not-found', `no window ${id}`);
}

/** Change the mutable fields of a record. The project changes only by {@link moveWindowOn}. */
export function updateWindowOn(db: DB, id: string, patch: WindowPatch): void {
  const sets: string[] = [];
  const params: Array<string | number | null> = [];
  if ('title' in patch) {
    sets.push('title = ?');
    params.push(optionalText('title', patch.title));
  }
  if ('directory' in patch) {
    sets.push('directory = ?');
    params.push(checkDirectory(patch.directory));
  }
  if ('sortHint' in patch) {
    sets.push('sort_hint = ?');
    params.push(checkSortHint(patch.sortHint));
  }
  if ('locationRoot' in patch) {
    sets.push('location_root = ?');
    params.push(checkRoot(patch.locationRoot));
  }
  if ('backendRef' in patch) {
    sets.push('backend_ref = ?');
    params.push(optionalText('backend reference', patch.backendRef));
  }
  if (sets.length === 0) return;
  const info = db.prepare(`UPDATE agent_cockpit_windows SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
  requireChange(info.changes, id);
}

/** Move a record to another project (the only way its project changes). */
export function moveWindowOn(db: DB, id: string, projectId: string): void {
  const target = requireText('project id', projectId);
  requireChange(db.prepare('UPDATE agent_cockpit_windows SET project_id = ? WHERE id = ?').run(target, id).changes, id);
}

/**
 * Point a record at another host record. Only for an identity change under the SAME typed address (an
 * `~/.ssh/config` change resolves the address to another host record): `conn_json` is never rewritten, and a
 * record whose address changed stays on its host.
 */
export function setWindowHostOn(db: DB, id: string, hostId: string): void {
  const target = requireText('host id', hostId);
  requireChange(db.prepare('UPDATE agent_cockpit_windows SET host_id = ? WHERE id = ?').run(target, id).changes, id);
}

/** Mark (or, with null, unmark) a record closed by the user while its backend destroy is unconfirmed. */
export function setWindowClosedOn(db: DB, id: string, closedAt: string | null): void {
  const value = closedAt === null ? null : requireText('closed time', closedAt);
  requireChange(db.prepare('UPDATE agent_cockpit_windows SET closed_at = ? WHERE id = ?').run(value, id).changes, id);
}

/**
 * Remove a record. Called ONLY when its window leaves: a confirmed user close, or an agent tab the restore
 * forgets (nothing can resume it, or another tab shows its session); never from a listing, a reconcile or
 * a project removal. Returns false when there was no such record.
 */
export function deleteWindowOn(db: DB, id: string): boolean {
  return db.prepare('DELETE FROM agent_cockpit_windows WHERE id = ?').run(id).changes > 0;
}

/**
 * Rows whose project exists neither in `agent_cockpit_projects` nor as a homeless project: the project
 * was removed (in this or an older build). They are kept for a one-time Move or Close, never removed here.
 */
export function orphanWindowsOn(db: DB): Array<{ id: string; projectId: string }> {
  return db
    .prepare<[], { id: string; projectId: string }>(
      `SELECT w.id AS id, w.project_id AS projectId
         FROM agent_cockpit_windows w
        WHERE w.project_id NOT IN (SELECT id FROM agent_cockpit_projects)
          AND w.project_id NOT IN (SELECT project_id FROM agent_cockpit_project_meta WHERE homeless = 1)
        ORDER BY w.created_at ASC, w.rowid ASC`,
    )
    .all();
}
