/**
 * Panel locations in main (step 4, P4.3): adoption on listing, the home and panel fields of a listed project, and the
 * rules of a set (a pin is one of the project's own locations; a pin to the home is stored symbolically).
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { runMigrations } from '../store/sqlite';
import { addProjectOn, listProjectsOn } from '../store/projects';
import { getProjectMetaOn } from '../store/projectMeta';
import type { ConnectionSpec } from '../providers/types';
import { shownLocationOf } from '@shared/hostProject/panelLocation';
import { LocationRefusedError } from './errors';
import { markNewProjectFollows, parsePanelLocation, setProjectPanelLocation, withPanelInfo } from './panelLocations';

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

const homeOf = (spec: ConnectionSpec) => {
  if (spec.kind !== 'local') throw new Error('unkeyed');
  return { hostId: 'local', root: spec.rootPath };
};

describeDb('panel locations', () => {
  let db: DB;
  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  });
  afterEach(() => db.close());

  const listed = () =>
    withPanelInfo(listProjectsOn(db) as never, { db: () => db, followTerminalCwd: () => false, homeOf });

  it('adopts every listed project on read (pinned to its home with "Follow terminal cwd" off) and adds its home', () => {
    const a = addProjectOn(db, { label: 'a', connection: { kind: 'local', rootPath: '/a' } });
    expect(getProjectMetaOn(db, a.id)).toBeNull();
    const [info] = listed();
    expect(info).toMatchObject({ id: a.id, home: { hostId: 'local', root: '/a' }, panel: { mode: 'pinned-home' } });
    expect(getProjectMetaOn(db, a.id)!.panelLocation).toEqual({ mode: 'pinned-home' });
    // Adopted once: turning the setting on later does not move it.
    const [again] = withPanelInfo(listProjectsOn(db) as never, { db: () => db, followTerminalCwd: () => true, homeOf });
    expect(again!.panel).toEqual({ mode: 'pinned-home' });
  });

  it('a project with a connection main cannot key lists with no home', () => {
    addProjectOn(db, { label: 'r', connection: { kind: 'remote', host: 'h', user: 'u', port: 22, remotePath: '/r' } as never });
    expect(listed()[0]!.home).toBeNull();
  });

  it('a project this build adds follows the active window', () => {
    const a = addProjectOn(db, { label: 'a', connection: { kind: 'local', rootPath: '/a' } });
    markNewProjectFollows(db, a.id);
    expect(listed()[0]!.panel).toEqual({ mode: 'follow' });
  });

  it('a store failure lists every project with its default and no error', () => {
    addProjectOn(db, { label: 'a', connection: { kind: 'local', rootPath: '/a' } });
    const projects = listProjectsOn(db);
    const out = withPanelInfo(projects as never, {
      db: () => {
        throw new Error('locked');
      },
      followTerminalCwd: () => true,
      homeOf,
    });
    expect(out[0]!.panel).toEqual({ mode: 'follow' });
  });

  it('a pin must be one of the project\'s own locations; a pin to the home is stored as pinned-home', () => {
    const home = { hostId: 'local', root: '/a' };
    const owned = [{ projectId: 'p1', hostId: 'local', root: '/agent' }];
    expect(setProjectPanelLocation(db, 'p1', { mode: 'pinned', hostId: 'local', root: '/a/' }, home, owned as never)).toEqual({
      mode: 'pinned-home',
    });
    expect(setProjectPanelLocation(db, 'p1', { mode: 'pinned', hostId: 'local', root: '/agent' }, home, owned as never)).toEqual({
      mode: 'pinned',
      hostId: 'local',
      root: '/agent',
    });
    expect(getProjectMetaOn(db, 'p1')!.panelLocation).toEqual({ mode: 'pinned', hostId: 'local', root: '/agent' });
    expect(() =>
      setProjectPanelLocation(db, 'p1', { mode: 'pinned', hostId: 'local', root: '/elsewhere' }, home, owned as never),
    ).toThrow(LocationRefusedError);
    // Another project's location is not this one's.
    expect(() =>
      setProjectPanelLocation(db, 'p2', { mode: 'pinned', hostId: 'local', root: '/agent' }, null, owned as never),
    ).toThrow(LocationRefusedError);
    expect(setProjectPanelLocation(db, 'p1', { mode: 'follow' }, home, [])).toEqual({ mode: 'follow' });
  });

  it('a pin on another host than the home is refused (host-mismatch), even a location the project owns there', () => {
    const home = { hostId: 'local', root: '/a' };
    // An owned location on another host (a window left there by an address change): follow does not follow it, and a
    // pin to it is refused the same way, so main never holds or shows another host's directory for the panels.
    const owned = [{ projectId: 'p1', hostId: 'h-other', root: '/agent' }];
    setProjectPanelLocation(db, 'p1', { mode: 'follow' }, home, []);
    let err: unknown;
    try {
      setProjectPanelLocation(db, 'p1', { mode: 'pinned', hostId: 'h-other', root: '/agent' }, home, owned as never);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LocationRefusedError);
    expect((err as LocationRefusedError).reason).toBe('host-mismatch');
    expect(getProjectMetaOn(db, 'p1')!.panelLocation).toEqual({ mode: 'follow' });
  });

  it('a stored pin on another host shows the home (shownLocationOf)', () => {
    const home = { hostId: 'local', root: '/a' };
    const win = { hostId: 'local', root: '/agent' };
    expect(shownLocationOf({ mode: 'pinned', hostId: 'h-other', root: '/agent' }, home, win)).toEqual(home);
    expect(shownLocationOf({ mode: 'pinned', hostId: 'local', root: '/agent' }, home, null)).toEqual(win);
  });

  it('refuses a malformed setting', () => {
    for (const raw of [null, {}, { mode: 'split' }, { mode: 'pinned', hostId: 'local', root: 'rel' }, { mode: 'pinned' }]) {
      expect(() => parsePanelLocation(raw)).toThrow(LocationRefusedError);
    }
  });
});
