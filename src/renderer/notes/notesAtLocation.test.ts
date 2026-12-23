// @vitest-environment jsdom
/**
 * Line notes by location (step 4, P4.3): a file at one location never shows another location's notes on the same
 * path. A note with no location is the project's home's (every note an older build wrote).
 */
import { describe, expect, it } from 'vitest';
import type { NoteRecord } from '@shared/ipc/channels';
import { lineNotesByLine, noteIsAt } from './notesStore';

const note = (id: number, over: Partial<NoteRecord> = {}): NoteRecord => ({
  id,
  projectId: 'p',
  targetKind: 'file',
  targetId: 'README.md',
  body: `n${id}`,
  createdAt: 'x',
  updatedAt: 'x',
  line: 1,
  ...over,
});
const AWAY = { hostId: 'local', root: '/agent-dir' };

describe('line notes by location', () => {
  const notes = [note(1), note(2, { location: AWAY }), note(3, { location: { hostId: 'local', root: '/other' } })];

  it('the home shows only notes with no location', () => {
    expect(lineNotesByLine(notes, 'README.md').get(1)!.map((n) => n.id)).toEqual([1]);
    expect(lineNotesByLine(notes, 'README.md', null).get(1)!.map((n) => n.id)).toEqual([1]);
  });

  it('a location shows only its own notes (root compared canonically)', () => {
    expect(lineNotesByLine(notes, 'README.md', AWAY).get(1)!.map((n) => n.id)).toEqual([2]);
    expect(lineNotesByLine(notes, 'README.md', { hostId: 'local', root: '/agent-dir/' }).get(1)!.map((n) => n.id)).toEqual([2]);
    expect(lineNotesByLine(notes, 'README.md', { hostId: 'h-1', root: '/agent-dir' }).size).toBe(0);
  });

  it('noteIsAt', () => {
    expect(noteIsAt(note(1), null)).toBe(true);
    expect(noteIsAt(note(1), AWAY)).toBe(false);
    expect(noteIsAt(note(2, { location: AWAY }), null)).toBe(false);
  });
});
