/**
 * Panel locations in main: adoption on listing, the home and panel fields of a listed project, and the
 * rules of a set (a pin is one of the project's own locations, on any host; a pin to the home is stored symbolically).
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
import {
  markNewProjectFollows,
  parsePanelLocation,
  pinnedElsewhereOf,
  setProjectPanelLocation,
  withPanelInfo,
} from './panelLocations';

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

  it('a pin on another host is accepted where the project owns a record there, and stored with its host (T-CH7)', () => {
    const home = { hostId: 'local', root: '/a' };
    // The project has a window on another host: which host its own folder is on is no condition for a pin.
    const owned = [{ projectId: 'p1', hostId: 'h-other', root: '/agent' }];
    setProjectPanelLocation(db, 'p1', { mode: 'follow' }, home, []);
    expect(setProjectPanelLocation(db, 'p1', { mode: 'pinned', hostId: 'h-other', root: '/agent/' }, home, owned)).toEqual({
      mode: 'pinned',
      hostId: 'h-other',
      root: '/agent',
    });
    expect(getProjectMetaOn(db, 'p1')!.panelLocation).toEqual({ mode: 'pinned', hostId: 'h-other', root: '/agent' });
    // Exactly the columns an older build already reads: `pinned`, the host id and the root.
    expect(
      db.prepare('SELECT panel_mode, pin_host_id, pin_root FROM agent_cockpit_project_meta WHERE project_id = ?').get('p1'),
    ).toEqual({ panel_mode: 'pinned', pin_host_id: 'h-other', pin_root: '/agent' });
  });

  it('a pin on another host the project owns no record on is refused (project-mismatch) and nothing is stored', () => {
    const home = { hostId: 'local', root: '/a' };
    setProjectPanelLocation(db, 'p1', { mode: 'follow' }, home, []);
    const refused = (raw: unknown, owned: Array<{ projectId: string; hostId: string; root: string }>): unknown => {
      try {
        setProjectPanelLocation(db, 'p1', raw, home, owned);
      } catch (e) {
        return e;
      }
      return null;
    };
    for (const err of [
      // No record of the project names that directory on that host.
      refused({ mode: 'pinned', hostId: 'h-other', root: '/agent' }, []),
      // The same directory on ANOTHER host than the record's.
      refused({ mode: 'pinned', hostId: 'h-third', root: '/agent' }, [{ projectId: 'p1', hostId: 'h-other', root: '/agent' }]),
      // The home's directory on another host is not the home.
      refused({ mode: 'pinned', hostId: 'h-other', root: '/a' }, []),
      // Another project's record on that host.
      refused({ mode: 'pinned', hostId: 'h-other', root: '/agent' }, [{ projectId: 'p2', hostId: 'h-other', root: '/agent' }]),
    ]) {
      expect(err).toBeInstanceOf(LocationRefusedError);
      expect((err as LocationRefusedError).reason).toBe('project-mismatch');
    }
    expect(getProjectMetaOn(db, 'p1')!.panelLocation).toEqual({ mode: 'follow' });
  });

  it('a pin is shown where it points, on any host; following shows the active window on any host (shownLocationOf)', () => {
    const home = { hostId: 'local', root: '/a' };
    const win = { hostId: 'local', root: '/agent' };
    const far = { hostId: 'h-other', root: '/agent' };
    expect(shownLocationOf({ mode: 'pinned', hostId: 'h-other', root: '/agent' }, home, win)).toEqual(far);
    expect(shownLocationOf({ mode: 'pinned', hostId: 'local', root: '/agent' }, home, null)).toEqual(win);
    expect(shownLocationOf({ mode: 'follow' }, home, far)).toEqual(far);
    expect(shownLocationOf({ mode: 'follow' }, home, null)).toEqual(home);
    expect(shownLocationOf({ mode: 'pinned-home' }, home, far)).toEqual(home);
  });

  it('pinnedElsewhereOf names a pin on another host than the project folder\'s, and nothing else', () => {
    const home = { hostId: 'local', root: '/a' };
    const at = () => pinnedElsewhereOf(() => db, 'p1', home);
    expect(at()).toBeNull(); // no meta row
    setProjectPanelLocation(db, 'p1', { mode: 'follow' }, home, []);
    expect(at()).toBeNull();
    setProjectPanelLocation(db, 'p1', { mode: 'pinned', hostId: 'local', root: '/agent' }, home, [{ projectId: 'p1', hostId: 'local', root: '/agent' }]);
    expect(at()).toBeNull(); // on the project folder's host: its own presence reaches it
    setProjectPanelLocation(db, 'p1', { mode: 'pinned', hostId: 'h-other', root: '/far' }, home, [{ projectId: 'p1', hostId: 'h-other', root: '/far' }]);
    expect(at()).toEqual({ hostId: 'h-other', root: '/far' });
    expect(pinnedElsewhereOf(() => db, 'p1', null)).toBeNull(); // no project folder main could key
    expect(
      pinnedElsewhereOf(
        () => {
          throw new Error('locked');
        },
        'p1',
        home,
      ),
    ).toBeNull();
  });

  it('refuses a malformed setting', () => {
    for (const raw of [null, {}, { mode: 'split' }, { mode: 'pinned', hostId: 'local', root: 'rel' }, { mode: 'pinned' }]) {
      expect(() => parsePanelLocation(raw)).toThrow(LocationRefusedError);
    }
  });
});
