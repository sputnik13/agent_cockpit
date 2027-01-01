/**
 * Project meta (`agent_cockpit_project_meta`, migration 0016): what a project has beyond
 * `agent_cockpit_projects`, which stays the one authoritative project table (label, order, run command
 * and the home: `kind` + `connection_json`). Here: the panel location, the active window, and the
 * record of a project with no window yet (homeless: not in the old table, so an older build never
 * sees it and never removes it).
 *
 * Rules (docs/DESIGN.md "Projects and windows (persisted data)"):
 * - A project with no meta row has the DEFAULT panel location ({@link defaultPanelLocation}). Adoption
 *   ({@link adoptPanelLocationOn}) writes that default once, so a later change of "Follow terminal
 *   cwd" no longer moves it.
 * - `pinned-home` is symbolic: it follows the home, so an older build editing the project's connection
 *   carries the panels with it.
 * - A panel mode this build does not know (written by a newer build) reads as null (use the default)
 *   and is kept until this build is told to set a location.
 * - A homeless project is promoted, in one transaction, by inserting its row into
 *   `agent_cockpit_projects` under the SAME id when its first window gets a host and directory.
 *
 * The panel location is read and written now (`electron/main/locations/panelLocations.ts`):
 * every project without a stored mode is ADOPTED once ({@link adoptPanelLocationOn}). Each function takes an
 * explicit database (`*On`), as in ./projects.ts.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { ConnectionSpec } from '@shared/providers/types';
import { canonicalRoot } from '@shared/hostProject/keys';
import type { PanelLocation } from '@shared/hostProject/panelLocation';
import { getProjectOn, type CockpitProject } from './projects';
import { deletePromptHistoryOfProjectOn } from './promptHistory';
import { writeProjectLaunchProfileOn } from './launchProfiles';

type DB = Database.Database;

export type { PanelLocation };

export interface ProjectMeta {
  projectId: string;
  /** The stored panel location; null when none is stored or this build does not know the stored one. */
  panelLocation: PanelLocation | null;
  /** The stored `panel_mode` as written (kept so a newer build's value is visible, never rewritten here). */
  rawPanelMode: string | null;
  activeWindowId: string | null;
  homeless: boolean;
  /** Label and order of a homeless project; null otherwise. */
  label: string | null;
  sortOrder: number | null;
  adoptedAt: string | null;
}

interface MetaRow {
  project_id: string;
  panel_mode: string | null;
  pin_host_id: string | null;
  pin_root: string | null;
  active_window_id: string | null;
  homeless: number;
  label: string | null;
  sort_order: number | null;
  adopted_at: string | null;
}

export class ProjectMetaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProjectMetaError';
  }
}

const COLUMNS = 'project_id, panel_mode, pin_host_id, pin_root, active_window_id, homeless, label, sort_order, adopted_at';

function readLocation(row: MetaRow): PanelLocation | null {
  switch (row.panel_mode) {
    case 'follow':
      return { mode: 'follow' };
    case 'pinned-home':
      return { mode: 'pinned-home' };
    case 'pinned':
      if (!row.pin_host_id || !row.pin_root) return null;
      return { mode: 'pinned', hostId: row.pin_host_id, root: row.pin_root };
    default:
      return null;
  }
}

function toMeta(row: MetaRow): ProjectMeta {
  return {
    projectId: row.project_id,
    panelLocation: readLocation(row),
    rawPanelMode: row.panel_mode,
    activeWindowId: row.active_window_id,
    homeless: row.homeless === 1,
    label: row.label,
    sortOrder: row.sort_order,
    adoptedAt: row.adopted_at,
  };
}

/**
 * The panel location of a project with no stored one: pinned to its home when "Follow terminal cwd" is
 * off (the default: a migrated project shows exactly what it showed before), following when it is on.
 */
export function defaultPanelLocation(followTerminalCwd: boolean): PanelLocation {
  return followTerminalCwd ? { mode: 'follow' } : { mode: 'pinned-home' };
}

/** The panel location in force: the stored one, else the default. */
export function effectivePanelLocation(meta: ProjectMeta | null, followTerminalCwd: boolean): PanelLocation {
  return meta?.panelLocation ?? defaultPanelLocation(followTerminalCwd);
}

export function getProjectMetaOn(db: DB, projectId: string): ProjectMeta | null {
  const row = db
    .prepare<[string], MetaRow>(`SELECT ${COLUMNS} FROM agent_cockpit_project_meta WHERE project_id = ?`)
    .get(projectId);
  return row ? toMeta(row) : null;
}

export function listProjectMetaOn(db: DB): ProjectMeta[] {
  return db
    .prepare<[], MetaRow>(`SELECT ${COLUMNS} FROM agent_cockpit_project_meta ORDER BY rowid ASC`)
    .all()
    .map(toMeta);
}

function requireId(name: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new ProjectMetaError(`${name} is empty or contains NUL`);
  }
  return value;
}

/** Store a project's panel location (creating its meta row when it has none). */
export function setPanelLocationOn(db: DB, projectId: string, location: PanelLocation): void {
  const id = requireId('project id', projectId);
  let hostId: string | null = null;
  let root: string | null = null;
  if (location.mode === 'pinned') {
    hostId = requireId('pinned host id', location.hostId);
    try {
      root = canonicalRoot(location.root);
    } catch (err) {
      throw new ProjectMetaError((err as Error).message);
    }
  } else if (location.mode !== 'follow' && location.mode !== 'pinned-home') {
    throw new ProjectMetaError(`unknown panel mode "${String((location as { mode: unknown }).mode)}"`);
  }
  db.prepare(
    `INSERT INTO agent_cockpit_project_meta (project_id, panel_mode, pin_host_id, pin_root) VALUES (?, ?, ?, ?)
       ON CONFLICT(project_id) DO UPDATE SET
         panel_mode = excluded.panel_mode, pin_host_id = excluded.pin_host_id, pin_root = excluded.pin_root`,
  ).run(id, location.mode, hostId, root);
}

/**
 * Adopt a project (plan Q6): store the default panel location (from "Follow terminal cwd" as it is NOW) when the
 * project has no stored mode at all. A stored mode is never replaced, including one this build does not know (a newer
 * build's); only this one new table is written. Returns whether a mode was stored.
 */
export function adoptPanelLocationOn(db: DB, projectId: string, followTerminalCwd: boolean, at = new Date()): boolean {
  const id = requireId('project id', projectId);
  const mode = defaultPanelLocation(followTerminalCwd).mode;
  return (
    db
      .prepare(
        `INSERT INTO agent_cockpit_project_meta (project_id, panel_mode, adopted_at) VALUES (?, ?, ?)
           ON CONFLICT(project_id) DO UPDATE SET panel_mode = excluded.panel_mode, adopted_at = excluded.adopted_at
           WHERE agent_cockpit_project_meta.panel_mode IS NULL`,
      )
      .run(id, mode, at.toISOString()).changes > 0
  );
}

/** Store (or clear, with null) a project's active window. */
export function setActiveWindowOn(db: DB, projectId: string, windowId: string | null): void {
  const id = requireId('project id', projectId);
  const value = windowId === null ? null : requireId('window id', windowId);
  db.prepare(
    `INSERT INTO agent_cockpit_project_meta (project_id, active_window_id) VALUES (?, ?)
       ON CONFLICT(project_id) DO UPDATE SET active_window_id = excluded.active_window_id`,
  ).run(id, value);
}

/** Homeless projects (no window yet), in their order. */
export function listHomelessProjectsOn(db: DB): ProjectMeta[] {
  return db
    .prepare<[], MetaRow>(
      `SELECT ${COLUMNS} FROM agent_cockpit_project_meta WHERE homeless = 1 ORDER BY sort_order ASC, rowid ASC`,
    )
    .all()
    .map(toMeta);
}

/**
 * Create a project with a name and no window yet. It is not in `agent_cockpit_projects` (which needs a
 * host and directory), so an older build neither lists nor removes it. It follows by default.
 */
export function createHomelessProjectOn(db: DB, label: string): ProjectMeta {
  if (typeof label !== 'string' || label.trim().length === 0) throw new ProjectMetaError('project name is empty');
  const id = randomUUID();
  db.prepare(
    `INSERT INTO agent_cockpit_project_meta (project_id, panel_mode, homeless, label, sort_order)
       VALUES (?, 'follow', 1, ?,
         (SELECT MAX(n) + 1 FROM (
            SELECT COALESCE(MAX(sort_order), -1) AS n FROM agent_cockpit_projects
            UNION ALL
            SELECT COALESCE(MAX(sort_order), -1) FROM agent_cockpit_project_meta WHERE homeless = 1)))`,
  ).run(id, label);
  return getProjectMetaOn(db, id)!;
}

/** Rename a homeless project. Returns false, changing nothing, when there is no such project. */
export function renameHomelessProjectOn(db: DB, projectId: string, label: string): boolean {
  if (typeof label !== 'string' || label.trim().length === 0) throw new ProjectMetaError('project name is empty');
  return (
    db.prepare('UPDATE agent_cockpit_project_meta SET label = ? WHERE project_id = ? AND homeless = 1').run(label, projectId)
      .changes > 0
  );
}

/**
 * Delete a homeless project (it has no window by definition), with its sent-message history. Returns false when there
 * is no such project.
 */
export function deleteHomelessProjectOn(db: DB, projectId: string): boolean {
  return db.transaction(() => {
    const gone = db.prepare('DELETE FROM agent_cockpit_project_meta WHERE project_id = ? AND homeless = 1').run(projectId).changes > 0;
    if (gone) {
      deletePromptHistoryOfProjectOn(db, projectId);
      writeProjectLaunchProfileOn(db, projectId, null);
    }
    return gone;
  })();
}

/**
 * Give a homeless project its home (the host and directory of its first window): one transaction that
 * inserts its row into `agent_cockpit_projects` under the same id, label and order, and clears the
 * homeless record. From then on an older build lists it like any project.
 */
export function promoteHomelessProjectOn(db: DB, projectId: string, home: ConnectionSpec): CockpitProject {
  if (home.kind !== 'local' && home.kind !== 'remote') {
    throw new ProjectMetaError(`invalid connection kind: ${String((home as { kind: unknown }).kind)}`);
  }
  return db.transaction(() => {
    const meta = getProjectMetaOn(db, projectId);
    if (!meta?.homeless || meta.label === null) throw new ProjectMetaError(`no homeless project ${projectId}`);
    if (getProjectOn(db, projectId)) throw new ProjectMetaError(`project ${projectId} already has a home`);
    db.prepare(
      `INSERT INTO agent_cockpit_projects (id, label, kind, connection_json, created_at, last_active_at, sort_order)
         VALUES (?, ?, ?, ?, ?, NULL, ?)`,
    ).run(projectId, meta.label, home.kind, JSON.stringify(home), new Date().toISOString(), meta.sortOrder ?? 0);
    db.prepare(
      'UPDATE agent_cockpit_project_meta SET homeless = 0, label = NULL, sort_order = NULL WHERE project_id = ?',
    ).run(projectId);
    return getProjectOn(db, projectId)!;
  })();
}

/**
 * Undo a promotion made moments ago (a window move located a name-only project, then the host refused the
 * move): the project's row leaves and it is name-only again under the same id, label and order. Only a project the
 * caller just promoted (and told nobody about) may be demoted. Returns false, changing nothing, when the project is
 * not a promoted one (no row, or its meta row is not the promoted shape).
 */
export function demoteToHomelessProjectOn(db: DB, projectId: string): boolean {
  return db.transaction(() => {
    const meta = getProjectMetaOn(db, projectId);
    const row = db.prepare('SELECT label, sort_order FROM agent_cockpit_projects WHERE id = ?').get(projectId) as
      | { label: string; sort_order: number | null }
      | undefined;
    if (!meta || meta.homeless || meta.label !== null || !row) return false;
    // A project with any window record is not one just located for a move that failed.
    if (db.prepare('SELECT 1 FROM agent_cockpit_windows WHERE project_id = ? LIMIT 1').get(projectId)) return false;
    db.prepare('DELETE FROM agent_cockpit_projects WHERE id = ?').run(projectId);
    db.prepare('UPDATE agent_cockpit_project_meta SET homeless = 1, label = ?, sort_order = ? WHERE project_id = ?').run(
      row.label,
      row.sort_order ?? 0,
      projectId,
    );
    return true;
  })();
}
