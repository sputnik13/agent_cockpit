/**
 * Project meta: panel locations with a derived default (no row written to derive it),
 * tolerant reads of a newer build's panel mode, and homeless projects promoted into the one
 * authoritative project table under the same id.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { migrations } from './migrations';
import { runMigrations } from './sqlite';
import { addProjectOn, listProjectsOn, removeProjectOn } from './projects';
import { insertWindowOn } from './windows';
import {
  ProjectMetaError,
  adoptPanelLocationOn,
  createHomelessProjectOn,
  demoteToHomelessProjectOn,
  defaultPanelLocation,
  effectivePanelLocation,
  getProjectMetaOn,
  listHomelessProjectsOn,
  listProjectMetaOn,
  promoteHomelessProjectOn,
  renameHomelessProjectOn,
  setActiveWindowOn,
  setPanelLocationOn,
} from './projectMeta';

type DB = Database.Database;

function dbUsable(): boolean {
  try {
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}

const describeDb = dbUsable() ? describe : describe.skip;

describeDb('project meta', () => {
  let db: DB;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
  });

  it('a project with no row has the default location: pinned to its home, or following with "Follow terminal cwd"', () => {
    expect(defaultPanelLocation(false)).toEqual({ mode: 'pinned-home' });
    expect(defaultPanelLocation(true)).toEqual({ mode: 'follow' });
    const p = addProjectOn(db, { label: 'p', connection: { kind: 'local', rootPath: '/r' } });
    expect(getProjectMetaOn(db, p.id)).toBeNull();
    expect(effectivePanelLocation(getProjectMetaOn(db, p.id), false)).toEqual({ mode: 'pinned-home' });
    expect(listProjectMetaOn(db)).toEqual([]); // deriving wrote nothing
  });

  it('adoption stores the default once, never replaces a stored mode, and keeps a newer build\'s mode', () => {
    expect(adoptPanelLocationOn(db, 'p1', false)).toBe(true);
    expect(getProjectMetaOn(db, 'p1')!.panelLocation).toEqual({ mode: 'pinned-home' });
    // Idempotent: a later "Follow terminal cwd" change no longer moves an adopted project.
    expect(adoptPanelLocationOn(db, 'p1', true)).toBe(false);
    expect(getProjectMetaOn(db, 'p1')!.panelLocation).toEqual({ mode: 'pinned-home' });
    expect(adoptPanelLocationOn(db, 'p2', true)).toBe(true);
    expect(getProjectMetaOn(db, 'p2')!.panelLocation).toEqual({ mode: 'follow' });
    // A row with no mode (only an active window) is adopted; its other columns stay.
    setActiveWindowOn(db, 'p3', 'w');
    expect(adoptPanelLocationOn(db, 'p3', false)).toBe(true);
    expect(getProjectMetaOn(db, 'p3')).toMatchObject({ panelLocation: { mode: 'pinned-home' }, activeWindowId: 'w' });
    // A user's choice and a newer build's mode are never replaced.
    setPanelLocationOn(db, 'p4', { mode: 'pinned', hostId: 'h-1', root: '/srv' });
    expect(adoptPanelLocationOn(db, 'p4', true)).toBe(false);
    expect(getProjectMetaOn(db, 'p4')!.panelLocation).toEqual({ mode: 'pinned', hostId: 'h-1', root: '/srv' });
    db.prepare(`INSERT INTO agent_cockpit_project_meta (project_id, panel_mode) VALUES ('p5', 'split')`).run();
    expect(adoptPanelLocationOn(db, 'p5', false)).toBe(false);
    expect(getProjectMetaOn(db, 'p5')!.rawPanelMode).toBe('split');
    // Only the meta table is written (T14: no old table touched).
    expect(listProjectsOn(db)).toEqual([]);
  });

  it('stores each panel location and the active window independently', () => {
    setPanelLocationOn(db, 'p1', { mode: 'pinned', hostId: 'h-1', root: '/srv/app/' });
    setActiveWindowOn(db, 'p1', 'agent-1');
    expect(getProjectMetaOn(db, 'p1')).toMatchObject({
      panelLocation: { mode: 'pinned', hostId: 'h-1', root: '/srv/app' },
      activeWindowId: 'agent-1',
      homeless: false,
    });
    setPanelLocationOn(db, 'p1', { mode: 'follow' });
    expect(getProjectMetaOn(db, 'p1')).toMatchObject({ panelLocation: { mode: 'follow' }, activeWindowId: 'agent-1' });
    setActiveWindowOn(db, 'p1', null);
    expect(getProjectMetaOn(db, 'p1')!.activeWindowId).toBeNull();
    expect(() => setPanelLocationOn(db, 'p1', { mode: 'pinned', hostId: 'h', root: 'rel' })).toThrow(ProjectMetaError);
    expect(() => setPanelLocationOn(db, 'p1', { mode: 'sideways' } as never)).toThrow(ProjectMetaError);
  });

  it('a panel mode a newer build wrote reads as unknown (the default applies) and is kept', () => {
    db.prepare(`INSERT INTO agent_cockpit_project_meta (project_id, panel_mode) VALUES ('p1', 'split')`).run();
    const meta = getProjectMetaOn(db, 'p1')!;
    expect(meta.panelLocation).toBeNull();
    expect(meta.rawPanelMode).toBe('split');
    expect(effectivePanelLocation(meta, true)).toEqual({ mode: 'follow' });
    setActiveWindowOn(db, 'p1', 'w');
    expect(getProjectMetaOn(db, 'p1')!.rawPanelMode).toBe('split');
  });

  it('a homeless project is invisible to the project store an older build runs, and promotion makes it one project with the same id', () => {
    const a = addProjectOn(db, { label: 'a', connection: { kind: 'local', rootPath: '/a' } });
    const h = createHomelessProjectOn(db, 'Empty one');
    expect(h).toMatchObject({ homeless: true, label: 'Empty one', sortOrder: 1, panelLocation: { mode: 'follow' } });
    expect(listHomelessProjectsOn(db).map((m) => m.projectId)).toEqual([h.projectId]);
    // The older build's migration list and project store: it lists only the homed project.
    runMigrations(db, migrations.filter((m) => m.version < '0015'));
    expect(listProjectsOn(db).map((p) => p.id)).toEqual([a.id]);

    const promoted = promoteHomelessProjectOn(db, h.projectId, { kind: 'remote', host: 'box', user: 'u', port: 22, remotePath: '/srv' });
    expect(promoted).toMatchObject({ id: h.projectId, label: 'Empty one', kind: 'remote', runCommand: null });
    expect(listProjectsOn(db).map((p) => p.id)).toEqual([a.id, h.projectId]);
    expect(getProjectMetaOn(db, h.projectId)).toMatchObject({ homeless: false, label: null, sortOrder: null });
    expect(listHomelessProjectsOn(db)).toEqual([]);
    expect(() => promoteHomelessProjectOn(db, h.projectId, { kind: 'local', rootPath: '/x' })).toThrow(ProjectMetaError);
    expect(() => createHomelessProjectOn(db, '  ')).toThrow(ProjectMetaError);
  });

  it('a homeless project is renamed in place (same id and order); a located or unknown project is not one', () => {
    const a = addProjectOn(db, { label: 'a', connection: { kind: 'local', rootPath: '/a' } });
    const h = createHomelessProjectOn(db, 'Draft');
    expect(renameHomelessProjectOn(db, h.projectId, 'Final')).toBe(true);
    expect(getProjectMetaOn(db, h.projectId)).toMatchObject({ homeless: true, label: 'Final', sortOrder: h.sortOrder });
    expect(renameHomelessProjectOn(db, a.id, 'x')).toBe(false);
    expect(renameHomelessProjectOn(db, 'p-none', 'x')).toBe(false);
    expect(() => renameHomelessProjectOn(db, h.projectId, '  ')).toThrow(ProjectMetaError);
    // Promotion carries the new name into the project table.
    expect(promoteHomelessProjectOn(db, h.projectId, { kind: 'local', rootPath: '/w' }).label).toBe('Final');
    // Once located its meta row is no homeless one: renaming it here changes nothing (the project table owns the name).
    expect(renameHomelessProjectOn(db, h.projectId, 'Stale')).toBe(false);
    expect(getProjectMetaOn(db, h.projectId)).toMatchObject({ homeless: false, label: null });
  });

  it('a promotion that fails leaves the homeless record as it was (one transaction)', () => {
    const h = createHomelessProjectOn(db, 'x');
    db.exec(`CREATE TRIGGER fail_insert BEFORE INSERT ON agent_cockpit_projects BEGIN SELECT RAISE(ABORT, 'injected'); END;`);
    expect(() => promoteHomelessProjectOn(db, h.projectId, { kind: 'local', rootPath: '/x' })).toThrow(/injected/);
    expect(getProjectMetaOn(db, h.projectId)).toMatchObject({ homeless: true, label: 'x' });
  });

  it('a promotion just made can be undone: name-only again under the same id, label and order', () => {
    const a = addProjectOn(db, { label: 'a', connection: { kind: 'local', rootPath: '/a' } });
    const h = createHomelessProjectOn(db, 'Later');
    const order = getProjectMetaOn(db, h.projectId)?.sortOrder;
    promoteHomelessProjectOn(db, h.projectId, { kind: 'local', rootPath: '/w' });
    expect(demoteToHomelessProjectOn(db, h.projectId)).toBe(true);
    expect(listProjectsOn(db).map((p) => p.id)).toEqual([a.id]);
    expect(getProjectMetaOn(db, h.projectId)).toMatchObject({ homeless: true, label: 'Later', sortOrder: order });
    // Only a promoted project: a name-only one, a project added as such, or an unknown id are left alone.
    expect(demoteToHomelessProjectOn(db, h.projectId)).toBe(false);
    expect(demoteToHomelessProjectOn(db, a.id)).toBe(false);
    expect(demoteToHomelessProjectOn(db, 'p-none')).toBe(false);
    expect(listProjectsOn(db).map((p) => p.id)).toEqual([a.id]);
    // A located project with a meta row (adoption writes one) and a window is never demoted.
    setPanelLocationOn(db, a.id, { mode: 'follow' });
    insertWindowOn(db, { id: 'agent-1', projectId: a.id, kind: 'agent', hostId: 'local', directory: '/a', harness: 'claude' });
    expect(demoteToHomelessProjectOn(db, a.id)).toBe(false);
    expect(listProjectsOn(db).map((p) => p.id)).toEqual([a.id]);
  });

  it('meta rows survive the removal of their project (no foreign key to the project table)', () => {
    const p = addProjectOn(db, { label: 'p', connection: { kind: 'local', rootPath: '/r' } });
    setPanelLocationOn(db, p.id, { mode: 'pinned-home' });
    removeProjectOn(db, p.id);
    expect(getProjectMetaOn(db, p.id)).toMatchObject({ panelLocation: { mode: 'pinned-home' } });
  });
});
