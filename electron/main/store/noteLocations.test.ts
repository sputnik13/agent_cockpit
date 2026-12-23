/**
 * Note locations (step 4, P4.1): a side table, so the notes table and an older build's note edits are
 * untouched; a note without a side row is at its project's home; an orphan side row is ignored.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { locationKey } from '@shared/hostProject/keys';
import { runMigrations } from './sqlite';
import { createNoteOn, deleteNoteOn } from './notes';
import {
  NoteLocationError,
  getNoteLocationOn,
  listNotesAtLocationOn,
  setNoteLocationOn,
  sweepOrphanNoteLocationsOn,
} from './noteLocations';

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

describeDb('note locations', () => {
  let db: DB;
  const home = locationKey('local', '/repo');
  const other = locationKey('h-box', '/srv/app');
  const homes: Record<string, string> = { p1: home, p2: other };

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    runMigrations(db);
  });

  afterEach(() => {
    db.close();
  });

  const note = (projectId: string, body: string) =>
    createNoteOn(db, { projectId, targetKind: 'file', targetId: 'a.ts', body });

  it('lists a note at its side-row location, else at its project home', () => {
    const n1 = note('p1', 'at home');
    const n2 = note('p1', 'elsewhere');
    const n3 = note('p2', 'p2 home');
    const n4 = note('p-gone', 'no home');
    setNoteLocationOn(db, n2.id, other);
    const at = (key: string) => listNotesAtLocationOn(db, key, (p) => homes[p] ?? null).map((n) => n.id);
    expect(at(home)).toEqual([n1.id]);
    expect(at(other)).toEqual([n2.id, n3.id]);
    expect(at(locationKey('local', '/nowhere'))).toEqual([]);
    expect(getNoteLocationOn(db, n2.id)).toBe(other);
    expect(getNoteLocationOn(db, n1.id)).toBeNull();
    void n4;
  });

  it('refuses a key that is not canonical and a note that does not exist', () => {
    const n = note('p1', 'x');
    expect(() => setNoteLocationOn(db, n.id, 'local\u0000/repo/')).toThrow(NoteLocationError);
    expect(() => setNoteLocationOn(db, 999, home)).toThrow(NoteLocationError);
  });

  it('a note deleted by an older build leaves an orphan that no read sees and that never attaches to a new note', () => {
    const n = note('p1', 'to delete');
    setNoteLocationOn(db, n.id, other);
    deleteNoteOn(db, n.id); // what an older build does: it does not know the side table
    const fresh = note('p1', 'new');
    expect(fresh.id).not.toBe(n.id);
    expect(listNotesAtLocationOn(db, other, () => null)).toEqual([]);
    expect(listNotesAtLocationOn(db, home, (p) => homes[p] ?? null).map((x) => x.id)).toEqual([fresh.id]);
    expect(sweepOrphanNoteLocationsOn(db)).toBe(1);
    expect(sweepOrphanNoteLocationsOn(db)).toBe(0);
  });
});
