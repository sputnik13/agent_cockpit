/**
 * The compatibility shadow and model meta (step 4, P4.1): what an older build changed in the shared
 * project table is reported against the shadow; a lost shadow reports nothing and loses nothing.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { migrations } from './migrations';
import { runMigrations } from './sqlite';
import {
  addProjectOn,
  removeProjectOn,
  reorderProjectsOn,
  setProjectRunCommandOn,
  updateProjectOn,
} from './projects';
import {
  computeProjectsShadowOn,
  diffProjectsShadow,
  readProjectsShadowOn,
  writeProjectsShadowOn,
} from './compat';
import { MODEL_META_KEYS, getModelMetaJsonOn, getModelMetaOn, setModelMetaJsonOn, setModelMetaOn } from './modelMeta';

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

describeDb('compatibility shadow', () => {
  let db: DB;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
  });

  it('model meta stores text and JSON; an unreadable JSON value reads as absent', () => {
    expect(getModelMetaOn(db, 'k')).toBeNull();
    setModelMetaOn(db, 'k', 'v1');
    setModelMetaOn(db, 'k', 'v2');
    expect(getModelMetaOn(db, 'k')).toBe('v2');
    setModelMetaJsonOn(db, 'j', { a: [1] });
    expect(getModelMetaJsonOn(db, 'j')).toEqual({ a: [1] });
    setModelMetaOn(db, 'j', '{oops');
    expect(getModelMetaJsonOn(db, 'j')).toBeNull();
  });

  it('reports what an older build did to the shared table since the new build last saw it', () => {
    const a = addProjectOn(db, { label: 'a', connection: { kind: 'remote', host: 'box', user: 'u', port: 22, remotePath: '/a' } });
    const b = addProjectOn(db, { label: 'b', connection: { kind: 'local', rootPath: '/b' } });
    const c = addProjectOn(db, { label: 'c', connection: { kind: 'local', rootPath: '/c' } });
    const d = addProjectOn(db, { label: 'd', connection: { kind: 'local', rootPath: '/d' } });
    writeProjectsShadowOn(db);
    const before = JSON.stringify({ kind: 'remote', host: 'box', user: 'u', port: 22, remotePath: '/a' });

    // The older build (its migration list; the project store code it shares).
    runMigrations(db, migrations.filter((m) => m.version < '0015'));
    updateProjectOn(db, a.id, { connection: { kind: 'remote', host: 'box2', user: 'u', port: 22, remotePath: '/a' } });
    updateProjectOn(db, b.id, { label: 'b renamed' });
    setProjectRunCommandOn(db, d.id, 'make');
    removeProjectOn(db, c.id);
    const added = addProjectOn(db, { label: 'new', connection: { kind: 'local', rootPath: '/n' } });

    const diff = diffProjectsShadow(readProjectsShadowOn(db), computeProjectsShadowOn(db));
    expect(diff.baseline).toBe(true);
    expect(diff.added).toEqual([added.id]);
    expect(diff.removed).toEqual([c.id]);
    expect(diff.changed.sort()).toEqual([a.id, b.id, d.id].sort());
    expect(diff.connectionChanged).toEqual([
      { id: a.id, before, after: JSON.stringify({ kind: 'remote', host: 'box2', user: 'u', port: 22, remotePath: '/a' }) },
    ]);
  });

  it('a reorder is a change of the shared columns', () => {
    const a = addProjectOn(db, { label: 'a', connection: { kind: 'local', rootPath: '/a' } });
    const b = addProjectOn(db, { label: 'b', connection: { kind: 'local', rootPath: '/b' } });
    const shadow = computeProjectsShadowOn(db);
    reorderProjectsOn(db, [b.id, a.id]);
    expect(diffProjectsShadow(shadow, computeProjectsShadowOn(db)).changed.sort()).toEqual([a.id, b.id].sort());
  });

  it('a missing or unreadable shadow reports nothing but additions (adopt everything) and loses nothing', () => {
    const a = addProjectOn(db, { label: 'a', connection: { kind: 'local', rootPath: '/a' } });
    expect(readProjectsShadowOn(db)).toBeNull();
    setModelMetaOn(db, MODEL_META_KEYS.projectsShadow, '{"version":2}');
    expect(readProjectsShadowOn(db)).toBeNull();
    expect(diffProjectsShadow(null, computeProjectsShadowOn(db))).toEqual({
      baseline: false,
      added: [a.id],
      removed: [],
      changed: [],
      connectionChanged: [],
    });
    expect(diffProjectsShadow(computeProjectsShadowOn(db), computeProjectsShadowOn(db))).toMatchObject({
      added: [],
      removed: [],
      changed: [],
    });
  });
});
