/**
 * Window records (step 4, P4.1): validated writes, tolerant reads, never removed except by a confirmed
 * close, kept when their project is removed (including by an older build's project store code).
 * Real migrations through the real runner over an in-memory SQLite database.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { runMigrations } from './sqlite';
import { addProjectOn, removeProjectOn } from './projects';
import { createHomelessProjectOn } from './projectMeta';
import {
  WindowRecordError,
  deleteWindowOn,
  getWindowOn,
  insertWindowOn,
  listWindowsOn,
  moveWindowOn,
  orphanWindowsOn,
  setWindowClosedOn,
  updateWindowOn,
  type NewWindowRecord,
} from './windows';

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

const box = { user: 'u', host: 'box', port: 22 };

const agent = (over: Partial<NewWindowRecord> = {}): NewWindowRecord => ({
  id: 'agent-1',
  projectId: 'p1',
  kind: 'agent',
  hostId: 'h-box',
  conn: box,
  directory: '/srv/app',
  harness: 'claude',
  title: 'Main',
  ...over,
});

describeDb('window records', () => {
  let db: DB;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
  });

  it('inserts and reads back a remote agent window and a local terminal window', () => {
    const a = insertWindowOn(db, agent());
    expect(a).toMatchObject({
      id: 'agent-1',
      projectId: 'p1',
      kind: 'agent',
      hostId: 'h-box',
      conn: box,
      directory: '/srv/app',
      locationRoot: null,
      backendRef: null,
      harness: 'claude',
      title: 'Main',
      sortHint: null,
      closedAt: null,
    });
    const t = insertWindowOn(db, {
      id: 'term-uuid',
      projectId: 'p1',
      kind: 'terminal',
      hostId: 'local',
      directory: '/Users/me/a b#c',
      locationRoot: '/Users/me/a b#c/',
      backendRef: 'pane-key-1',
      sortHint: 3,
    });
    expect(t).toMatchObject({ conn: null, harness: null, locationRoot: '/Users/me/a b#c', backendRef: 'pane-key-1', sortHint: 3 });
    expect(getWindowOn(db, 'term-uuid')).toEqual(t);
    expect(listWindowsOn(db).records.map((r) => r.id)).toEqual(['agent-1', 'term-uuid']);
    expect(listWindowsOn(db, { hostId: 'local' }).records.map((r) => r.id)).toEqual(['term-uuid']);
    expect(listWindowsOn(db, { projectId: 'nope' })).toEqual({ records: [], unreadable: [] });
  });

  it('an agy agent window is written; a terminal of another harness still is', () => {
    insertWindowOn(db, agent({ id: 'agy-1', harness: 'agy' }));
    insertWindowOn(db, agent({ id: 'term-claude', kind: 'terminal', harness: 'claude' }));
    expect(listWindowsOn(db).records.map((r) => [r.id, r.kind, r.harness])).toEqual([
      ['agy-1', 'agent', 'agy'],
      ['term-claude', 'terminal', 'claude'],
    ]);
  });

  it('never replaces a record: a second insert of an id is refused and changes nothing', () => {
    insertWindowOn(db, agent());
    expect(() => insertWindowOn(db, agent({ title: 'Other', projectId: 'p2' }))).toThrow(
      expect.objectContaining({ code: 'exists' }),
    );
    expect(getWindowOn(db, 'agent-1')).toMatchObject({ title: 'Main', projectId: 'p1' });
  });

  it.each([
    ['an empty id', { id: '' }],
    ['an unknown kind', { kind: 'browser' as never }],
    ['a relative directory', { directory: 'srv/app' }],
    ['a remote window with no address', { conn: null }],
    ['a local window with an address', { hostId: 'local', conn: box }],
    ['a bad port', { conn: { ...box, port: 70000 } }],
    ['an agent with no harness', { harness: null }],
    ['an unknown harness on write', { harness: 'gemini' }],
    ['a terminal window of agy, which has no terminal view (AT30)', { kind: 'terminal', harness: 'agy' }],
    ['a non-integer sort hint', { sortHint: 1.5 }],
    ['a relative location root', { locationRoot: 'x' }],
    ['a NUL in the title', { title: 'a\u0000b' }],
  ])('refuses %s', (_name, over) => {
    expect(() => insertWindowOn(db, agent(over as Partial<NewWindowRecord>))).toThrow(WindowRecordError);
    expect(listWindowsOn(db).records).toEqual([]);
  });

  it('tolerates rows a newer build wrote: unknown kind and unparseable address are reported, unknown harness and extra address fields are read', () => {
    const raw = db.prepare(
      `INSERT INTO agent_cockpit_windows (id, project_id, kind, host_id, conn_json, directory, harness, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    raw.run('w-future', 'p1', 'browser', 'local', null, '/x', null, '2026-01-01T00:00:00.000Z');
    raw.run('w-badconn', 'p1', 'terminal', 'h-box', '{not json', '/x', null, '2026-01-02T00:00:00.000Z');
    raw.run('w-newharness', 'p1', 'agent', 'h-box', JSON.stringify({ ...box, jumpHost: 'j' }), '/x', 'gemini', '2026-01-03T00:00:00.000Z');
    const listing = listWindowsOn(db);
    expect(listing.unreadable).toEqual([
      { id: 'w-future', projectId: 'p1', reason: 'unknown kind "browser"' },
      { id: 'w-badconn', projectId: 'p1', reason: 'remote window without a readable address' },
    ]);
    expect(listing.records).toEqual([expect.objectContaining({ id: 'w-newharness', harness: 'gemini', conn: box })]);
    expect(getWindowOn(db, 'w-future')).toBeNull();
    // Reading changed nothing, and an update never rewrites the stored address.
    updateWindowOn(db, 'w-newharness', { title: 't' });
    expect(db.prepare(`SELECT conn_json FROM agent_cockpit_windows WHERE id = 'w-newharness'`).get()).toEqual({
      conn_json: JSON.stringify({ ...box, jumpHost: 'j' }),
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM agent_cockpit_windows').get()).toEqual({ n: 3 });
  });

  it('updates, moves and marks closed; each refuses an unknown id', () => {
    insertWindowOn(db, agent());
    updateWindowOn(db, 'agent-1', { title: null, sortHint: 7, locationRoot: '/srv/app/', backendRef: 'k' });
    expect(getWindowOn(db, 'agent-1')).toMatchObject({ title: null, sortHint: 7, locationRoot: '/srv/app', backendRef: 'k' });
    moveWindowOn(db, 'agent-1', 'p2');
    expect(getWindowOn(db, 'agent-1')!.projectId).toBe('p2');
    setWindowClosedOn(db, 'agent-1', '2026-03-01T00:00:00.000Z');
    expect(getWindowOn(db, 'agent-1')!.closedAt).toBe('2026-03-01T00:00:00.000Z');
    setWindowClosedOn(db, 'agent-1', null);
    expect(getWindowOn(db, 'agent-1')!.closedAt).toBeNull();
    for (const op of [
      () => updateWindowOn(db, 'x', { title: 'a' }),
      () => moveWindowOn(db, 'x', 'p2'),
      () => setWindowClosedOn(db, 'x', null),
    ]) {
      expect(op).toThrow(expect.objectContaining({ code: 'not-found' }));
    }
    expect(() => updateWindowOn(db, 'agent-1', { locationRoot: 'rel' })).toThrow(WindowRecordError);
  });

  it('a record is removed only by an explicit delete (the confirmed close)', () => {
    insertWindowOn(db, agent());
    expect(deleteWindowOn(db, 'agent-1')).toBe(true);
    expect(deleteWindowOn(db, 'agent-1')).toBe(false);
    expect(listWindowsOn(db).records).toEqual([]);
  });

  it('removing a project (the store code every older build runs) keeps its windows; they are reported as orphans', () => {
    const p = addProjectOn(db, { label: 'p', connection: { kind: 'local', rootPath: '/r' } });
    const homeless = createHomelessProjectOn(db, 'later');
    insertWindowOn(db, agent({ id: 'a-1', projectId: p.id }));
    insertWindowOn(db, agent({ id: 'a-2', projectId: homeless.projectId }));
    insertWindowOn(db, agent({ id: 'a-3', projectId: 'p-gone' }));
    expect(orphanWindowsOn(db)).toEqual([{ id: 'a-3', projectId: 'p-gone' }]);
    removeProjectOn(db, p.id);
    expect(listWindowsOn(db).records.map((r) => r.id)).toEqual(['a-1', 'a-2', 'a-3']);
    expect(orphanWindowsOn(db)).toEqual([
      { id: 'a-1', projectId: p.id },
      { id: 'a-3', projectId: 'p-gone' },
    ]);
  });
});
