/**
 * The compatibility shadow (docs/DESIGN.md "Projects and windows (persisted data)"): how the
 * new build last saw `agent_cockpit_projects`, kept in `agent_cockpit_model_meta`, so a later start can
 * tell what an older build changed in the shared table since (added, removed and changed projects, and
 * a home whose connection was edited, with the old and new value).
 *
 * The shadow is advisory. A missing or unreadable shadow degrades to "adopt everything, report
 * nothing" (`baseline: false`), never to data loss; nothing here writes `agent_cockpit_projects`.
 *
 * Nothing in the app reads or writes the shadow yet (package P4.1); the start-up diff and the orphan
 * notice it feeds are later packages.
 */
import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { MODEL_META_KEYS, getModelMetaJsonOn, setModelMetaJsonOn } from './modelMeta';

type DB = Database.Database;

export interface ShadowEntry {
  /** SHA-256 of the shared columns (label, kind, connection_json, sort_order, run_command). */
  hash: string;
  /** The home as last seen (`connection_json`), so an edited home can be reported old-to-new. */
  connection: string;
}

export interface ProjectsShadow {
  version: 1;
  projects: Record<string, ShadowEntry>;
}

export interface ShadowDiff {
  /** False when there was no readable shadow: every project counts as added, nothing else is reported. */
  baseline: boolean;
  added: string[];
  removed: string[];
  /** Projects whose shared columns changed (connection edits included). */
  changed: string[];
  connectionChanged: Array<{ id: string; before: string; after: string }>;
}

interface SharedColumns {
  id: string;
  label: string;
  kind: string;
  connection_json: string;
  sort_order: number;
  run_command: string | null;
}

function entryOf(row: SharedColumns): ShadowEntry {
  const canonical = JSON.stringify([row.label, row.kind, row.connection_json, row.sort_order, row.run_command]);
  return { hash: createHash('sha256').update(canonical).digest('hex'), connection: row.connection_json };
}

/** The shadow of the table as it is now. */
export function computeProjectsShadowOn(db: DB): ProjectsShadow {
  const rows = db
    .prepare<[], SharedColumns>(
      'SELECT id, label, kind, connection_json, sort_order, run_command FROM agent_cockpit_projects ORDER BY id',
    )
    .all();
  const projects: Record<string, ShadowEntry> = {};
  for (const row of rows) projects[row.id] = entryOf(row);
  return { version: 1, projects };
}

function isShadow(value: unknown): value is ProjectsShadow {
  if (!value || typeof value !== 'object') return false;
  const v = value as { version?: unknown; projects?: unknown };
  if (v.version !== 1 || !v.projects || typeof v.projects !== 'object') return false;
  return Object.values(v.projects as Record<string, unknown>).every(
    (e) =>
      !!e &&
      typeof e === 'object' &&
      typeof (e as ShadowEntry).hash === 'string' &&
      typeof (e as ShadowEntry).connection === 'string',
  );
}

/** The stored shadow, or null when there is none or it cannot be read. */
export function readProjectsShadowOn(db: DB): ProjectsShadow | null {
  const value = getModelMetaJsonOn(db, MODEL_META_KEYS.projectsShadow);
  return isShadow(value) ? value : null;
}

/** Store the shadow of the table as it is now (after a project write of this build, and at a start's end). */
export function writeProjectsShadowOn(db: DB, shadow: ProjectsShadow = computeProjectsShadowOn(db)): void {
  setModelMetaJsonOn(db, MODEL_META_KEYS.projectsShadow, shadow);
}

/** What changed between the shadow and the table now. */
export function diffProjectsShadow(previous: ProjectsShadow | null, now: ProjectsShadow): ShadowDiff {
  const ids = Object.keys(now.projects).sort();
  if (previous === null) {
    return { baseline: false, added: ids, removed: [], changed: [], connectionChanged: [] };
  }
  const diff: ShadowDiff = { baseline: true, added: [], removed: [], changed: [], connectionChanged: [] };
  for (const id of ids) {
    const before = previous.projects[id];
    const after = now.projects[id]!;
    if (!before) {
      diff.added.push(id);
      continue;
    }
    if (before.hash !== after.hash) diff.changed.push(id);
    if (before.connection !== after.connection) {
      diff.connectionChanged.push({ id, before: before.connection, after: after.connection });
    }
  }
  diff.removed = Object.keys(previous.projects)
    .filter((id) => !(id in now.projects))
    .sort();
  return diff;
}
