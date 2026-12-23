/**
 * Panel locations in main (docs/ARCHITECTURE.md "Panels by Location"): where each
 * project's panels show, persisted in `agent_cockpit_project_meta` (never `config.json`, never an old table).
 *
 * - **Adoption.** A project with no stored mode is adopted once: pinned to its home when "Follow terminal cwd" is off
 *   (the default; a migrated project shows exactly what it showed), following when it is on. Run at start and on
 *   every project listing, so a project an older build adds is adopted on the next read. A project this build adds
 *   follows ({@link markNewProjectFollows}).
 * - **Setting.** `follow`, `pinned-home`, or `pinned` to a location that is one of the project's own (its home, a
 *   window record's location, its current pin). A pin to the home is stored as the symbolic `pinned-home`.
 *
 * Pure apart from the database handed in: the home and the owned locations come from `deps`.
 */
import type Database from 'better-sqlite3';
import type { Location } from '@shared/hostProject/keys';
import { sameLocation, type PanelLocation } from '@shared/hostProject/panelLocation';
import type { ProjectInfo } from '@shared/ipc/channels';
import type { ConnectionSpec } from '../providers/types';
import {
  adoptPanelLocationOn,
  effectivePanelLocation,
  listProjectMetaOn,
  setPanelLocationOn,
  type ProjectMeta,
} from '../store/projectMeta';
import { LocationRefusedError } from './errors';
import { parseLocation, type OwnedLocation } from './service';

type DB = Database.Database;

export interface PanelLocationDeps {
  db: () => DB;
  /** "Follow terminal cwd" as it is now (decides the adopted default only). */
  followTerminalCwd: () => boolean;
  /** A project's home location; throws for a spec main cannot key (then the project has no home location). */
  homeOf: (spec: ConnectionSpec) => Location;
}

/** Adopt every listed project that has no stored panel mode. Returns how many were adopted. Never throws. */
export function adoptPanelLocations(db: DB, projectIds: readonly string[], followTerminalCwd: boolean): number {
  let adopted = 0;
  for (const id of projectIds) {
    try {
      if (adoptPanelLocationOn(db, id, followTerminalCwd)) adopted += 1;
    } catch {
      /* best-effort: an unadopted project reads the default, exactly as before the row existed */
    }
  }
  return adopted;
}

/** A project this build added follows the active window (plan Q6: new projects follow). */
export function markNewProjectFollows(db: DB, projectId: string): void {
  setPanelLocationOn(db, projectId, { mode: 'follow' });
}

/**
 * The projects as the renderer lists them, each with its home location and its panel location (adopting the ones
 * that have none first). A store failure degrades to no panel field (the renderer then pins to the home).
 */
export function withPanelInfo(
  projects: ReadonlyArray<ProjectInfo & { connection: ConnectionSpec }>,
  deps: PanelLocationDeps,
): ProjectInfo[] {
  const follow = deps.followTerminalCwd();
  let metas = new Map<string, ProjectMeta>();
  try {
    const db = deps.db();
    adoptPanelLocations(
      db,
      projects.map((p) => p.id),
      follow,
    );
    metas = new Map(listProjectMetaOn(db).map((m) => [m.projectId, m]));
  } catch {
    /* no meta: every project reads its default */
  }
  return projects.map((p) => {
    let home: Location | null = null;
    try {
      home = deps.homeOf(p.connection);
    } catch {
      home = null;
    }
    const meta = metas.get(p.id) ?? null;
    return { ...p, home, panel: effectivePanelLocation(meta, follow) };
  });
}

/** Parse a renderer-supplied panel setting, or throw `LocationRefusedError('invalid')`. */
export function parsePanelLocation(raw: unknown): PanelLocation {
  const v = raw as { mode?: unknown } | null;
  if (v && typeof v === 'object') {
    if (v.mode === 'follow') return { mode: 'follow' };
    if (v.mode === 'pinned-home') return { mode: 'pinned-home' };
    if (v.mode === 'pinned') {
      const location = parseLocation(raw);
      return { mode: 'pinned', hostId: location.hostId, root: location.root };
    }
  }
  throw new LocationRefusedError('invalid', 'invalid panel location: expected follow, pinned-home or pinned');
}

/**
 * Store a project's panel location. A pin must be on the home's host, else `LocationRefusedError('host-mismatch')`
 * (the panels never show another host's directory: follow does not follow a window there either), and name one of
 * the project's own locations (`owned`), else `LocationRefusedError('project-mismatch')`; a pin equal to the home is
 * stored as `pinned-home`. Returns what was stored.
 */
export function setProjectPanelLocation(
  db: DB,
  projectId: string,
  raw: unknown,
  home: Location | null,
  owned: readonly OwnedLocation[],
): PanelLocation {
  let panel = parsePanelLocation(raw);
  if (panel.mode === 'pinned') {
    const pin = { hostId: panel.hostId, root: panel.root };
    if (sameLocation(pin, home)) {
      panel = { mode: 'pinned-home' };
    } else if (home && pin.hostId !== home.hostId) {
      throw new LocationRefusedError('host-mismatch', `location refused: ${pin.root} is not on the project's host`);
    } else if (!owned.some((o) => o.projectId === projectId && sameLocation(o, pin))) {
      throw new LocationRefusedError('project-mismatch', `location refused: not a location of project ${projectId}`);
    }
  }
  setPanelLocationOn(db, projectId, panel);
  return panel;
}
