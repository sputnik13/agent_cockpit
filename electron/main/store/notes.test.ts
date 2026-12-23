import Database from 'better-sqlite3';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { migrations } from './migrations';
import {
  createNoteOn,
  deleteNoteOn,
  exportNotesMarkdown,
  listNotesOn,
  setNoteResolvedOn,
  updateNoteOn,
} from './notes';

function dbUsable(): boolean {
  try {
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}
const describeDb = dbUsable() ? describe : describe.skip;

function migration(version: string): string {
  const m = migrations.find((x) => x.version === version);
  if (!m) throw new Error(`missing migration ${version}`);
  return m.sql;
}

describeDb('cockpit notes store', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(migration('0009_agent_cockpit_notes'));
    db.exec(migration('0012_agent_cockpit_note_anchor'));
  });
  afterEach(() => db.close());

  it('creates, lists, updates and deletes notes', () => {
    const a = createNoteOn(db, { projectId: 'p', targetKind: 'project', targetId: 'p', body: 'first' });
    createNoteOn(db, { projectId: 'p', targetKind: 'file', targetId: 'x.ts', body: 'second' });
    expect(listNotesOn(db, 'p')).toHaveLength(2);
    expect(listNotesOn(db, 'p', { targetKind: 'file' })).toHaveLength(1);

    const updated = updateNoteOn(db, a.id, 'edited');
    expect(updated?.body).toBe('edited');

    deleteNoteOn(db, a.id);
    expect(listNotesOn(db, 'p')).toHaveLength(1);
  });

  it('scopes notes by project', () => {
    createNoteOn(db, { projectId: 'p1', targetKind: 'project', targetId: 'p1', body: 'a' });
    createNoteOn(db, { projectId: 'p2', targetKind: 'project', targetId: 'p2', body: 'b' });
    expect(listNotesOn(db, 'p1')).toHaveLength(1);
    expect(listNotesOn(db, 'p2')).toHaveLength(1);
  });

  it('exports notes to markdown', () => {
    createNoteOn(db, { projectId: 'p', targetKind: 'bead', targetId: 'bd-1', body: 'check this' });
    const md = exportNotesMarkdown(listNotesOn(db, 'p'));
    expect(md).toMatch(/# Review notes/);
    expect(md).toMatch(/bead: bd-1/);
    expect(md).toMatch(/check this/);
  });

  it('round-trips a line-anchored note and exports path:line', () => {
    const n = createNoteOn(db, {
      projectId: 'p',
      targetKind: 'file',
      targetId: 'src/notes.ts',
      body: 'off-by-one here',
      line: 42,
      anchorText: '  for (let i = 0; i <= n; i++) {',
    });
    expect(n.line).toBe(42);
    expect(n.anchorText).toBe('  for (let i = 0; i <= n; i++) {');

    const listed = listNotesOn(db, 'p', { targetKind: 'file', targetId: 'src/notes.ts' });
    expect(listed).toHaveLength(1);
    expect(listed[0]?.line).toBe(42);

    const md = exportNotesMarkdown(listed);
    expect(md).toMatch(/file: src\/notes\.ts:42/);
  });

  it('keeps null line/anchor for non-line notes', () => {
    const n = createNoteOn(db, { projectId: 'p', targetKind: 'project', targetId: 'p', body: 'x' });
    expect(n.line ?? null).toBeNull();
    expect(n.anchorText ?? null).toBeNull();
  });
});

describeDb('cockpit notes resolved state (migration 0013)', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(migration('0009_agent_cockpit_notes'));
    db.exec(migration('0012_agent_cockpit_note_anchor'));
  });
  afterEach(() => db.close());

  it('reads a note written before the column existed as open, and after the migration still as open', () => {
    const before = createNoteOn(db, { projectId: 'p', targetKind: 'project', targetId: 'p', body: 'old' });
    expect(before.resolvedAt).toBeNull();
    db.exec(migration('0013_agent_cockpit_note_resolved'));
    expect(listNotesOn(db, 'p')[0]?.resolvedAt).toBeNull();
  });

  it('resolves and reopens a note without touching its body or updated time', () => {
    db.exec(migration('0013_agent_cockpit_note_resolved'));
    const n = createNoteOn(db, { projectId: 'p', targetKind: 'file', targetId: 'a.ts', body: 'b', line: 3 });
    const resolved = setNoteResolvedOn(db, n.id, true);
    expect(resolved?.resolvedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(resolved?.body).toBe('b');
    expect(resolved?.updatedAt).toBe(n.updatedAt);
    expect(setNoteResolvedOn(db, n.id, false)?.resolvedAt).toBeNull();
  });

  it('leaves the table readable by a build that does not know the column (select all, map known columns)', () => {
    db.exec(migration('0013_agent_cockpit_note_resolved'));
    const n = createNoteOn(db, { projectId: 'p', targetKind: 'project', targetId: 'p', body: 'x' });
    setNoteResolvedOn(db, n.id, true);
    // An older build inserts without the column and reads with SELECT *; both keep working.
    db.prepare(
      `INSERT INTO agent_cockpit_notes (project_id, target_kind, target_id, body, created_at, updated_at, line, anchor_text)
       VALUES ('p', 'project', 'p', 'from an old build', 't', 't', NULL, NULL)`,
    ).run();
    const rows = db.prepare(`SELECT * FROM agent_cockpit_notes WHERE project_id = ?`).all('p') as Array<{ body: string }>;
    expect(rows.map((r) => r.body)).toEqual(['x', 'from an old build']);
    expect(listNotesOn(db, 'p').map((r) => r.resolvedAt === null)).toEqual([false, true]);
  });

  it('marks a resolved note in the Markdown export', () => {
    db.exec(migration('0013_agent_cockpit_note_resolved'));
    const n = createNoteOn(db, { projectId: 'p', targetKind: 'file', targetId: 'a.ts', body: 'done', line: 8 });
    createNoteOn(db, { projectId: 'p', targetKind: 'file', targetId: 'a.ts', body: 'todo', line: 9 });
    setNoteResolvedOn(db, n.id, true);
    const md = exportNotesMarkdown(listNotesOn(db, 'p'));
    expect(md).toContain('## file: a.ts:8 (resolved)');
    expect(md).toContain('## file: a.ts:9\n');
  });
});
