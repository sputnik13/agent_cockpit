import { describe, expect, it } from 'vitest';
import type { NoteRecord } from '@shared/ipc/channels';
import { countNotes, groupNotes, lineRef, noteTime } from './noteGroups';

let nextId = 1;
function note(over: Partial<NoteRecord>): NoteRecord {
  const id = nextId++;
  return {
    id,
    projectId: 'p',
    targetKind: 'file',
    targetId: 'src/a.ts',
    body: `note ${id}`,
    createdAt: `2026-12-19T10:00:0${id % 10}.000Z`,
    updatedAt: `2026-12-19T10:00:0${id % 10}.000Z`,
    line: null,
    anchorText: null,
    resolvedAt: null,
    ...over,
  };
}

const ALL = { open: true, resolved: true, text: '' };

describe('groupNotes', () => {
  it('groups file notes under their path, project notes first, groups by path, notes by line', () => {
    const notes = [
      note({ targetId: 'src/z.ts', line: 9 }),
      note({ targetId: 'src/a.ts', line: 22 }),
      note({ targetKind: 'project', targetId: 'p', body: 'whole project' }),
      note({ targetId: 'src/a.ts', line: 19 }),
    ];
    const groups = groupNotes(notes, ALL);
    expect(groups.map((g) => g.label)).toEqual(['Project', 'src/a.ts', 'src/z.ts']);
    expect(groups[0]?.isPath).toBe(false);
    expect(groups[1]?.isPath).toBe(true);
    expect(groups[1]?.notes.map((n) => n.line)).toEqual([19, 22]);
  });

  it('keeps open or resolved notes as the filter says, and matches text in the body, path and line reference', () => {
    const open = note({ body: 'Check the redirect', line: 8 });
    const done = note({ body: 'Mention the limit', resolvedAt: '2026-12-19T11:00:00.000Z', targetId: 'docs/r.md' });
    const notes = [open, done];
    expect(groupNotes(notes, { open: true, resolved: false, text: '' }).flatMap((g) => g.notes)).toEqual([open]);
    expect(groupNotes(notes, { open: false, resolved: true, text: '' }).flatMap((g) => g.notes)).toEqual([done]);
    expect(groupNotes(notes, { open: false, resolved: false, text: '' })).toEqual([]);
    expect(groupNotes(notes, { ...ALL, text: 'REDIRECT' }).flatMap((g) => g.notes)).toEqual([open]);
    expect(groupNotes(notes, { ...ALL, text: 'docs/' }).flatMap((g) => g.notes)).toEqual([done]);
    expect(groupNotes(notes, { ...ALL, text: 'l8' }).flatMap((g) => g.notes)).toEqual([open]);
  });

  it('labels a note on another target by its kind and id', () => {
    const groups = groupNotes([note({ targetKind: 'bead', targetId: 'bd-1' })], ALL);
    expect(groups[0]).toMatchObject({ key: 'bead:bd-1', label: 'bead bd-1', isPath: false });
  });
});

describe('groupNotes by location (P4.3)', () => {
  it('the same path in the home and in another directory is two groups, the away one labelled with its directory', () => {
    const notes = [
      note({ targetId: 'src/a.ts', line: 1, body: 'home' }),
      note({ targetId: 'src/a.ts', line: 1, body: 'away', location: { hostId: 'local', root: '/agent-dir' } }),
      note({ targetKind: 'project', targetId: 'p', body: 'project away', location: { hostId: 'local', root: '/agent-dir' } }),
      note({ targetKind: 'project', targetId: 'p', body: 'project home' }),
    ];
    const groups = groupNotes(notes, ALL);
    expect(groups.map((g) => g.label)).toEqual(['Project', 'Project (in /agent-dir)', 'src/a.ts', 'src/a.ts (in /agent-dir)']);
    expect(groups.map((g) => g.notes.map((n) => n.body))).toEqual([['project home'], ['project away'], ['home'], ['away']]);
    expect(new Set(groups.map((g) => g.key)).size).toBe(4);
  });

  it('names the host of an away note that is not on this computer', () => {
    const [g] = groupNotes([note({ targetId: 'x.ts', location: { hostId: 'h-1', root: '/srv/w' } })], ALL);
    expect(g!.label).toBe('x.ts (in /srv/w on h-1)');
  });
});

describe('countNotes and lineRef', () => {
  it('counts open and resolved notes and names the line', () => {
    const notes = [note({ line: 3 }), note({ resolvedAt: 'x' }), note({})];
    expect(countNotes(notes)).toEqual({ open: 2, resolved: 1 });
    expect(lineRef(notes[0]!)).toBe('L3');
    expect(lineRef(notes[2]!)).toBe('');
  });
});

describe('noteTime', () => {
  it('says today or yesterday for recent times and the date otherwise', () => {
    const now = new Date(2026, 11, 19, 15, 0, 0);
    expect(noteTime(new Date(2026, 11, 19, 10, 44).toISOString(), now)).toMatch(/^today /);
    expect(noteTime(new Date(2026, 11, 18, 9, 2).toISOString(), now)).toMatch(/^yesterday /);
    expect(noteTime(new Date(2026, 10, 2, 9, 2).toISOString(), now)).toMatch(/2026/);
    expect(noteTime('not a time', now)).toBe('not a time');
  });
});
