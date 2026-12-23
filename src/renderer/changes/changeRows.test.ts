import { describe, expect, it } from 'vitest';
import type { FileChange } from '@shared/ipc/channels';
import { changeMarks, changeSizeText, changeTotals, splitPath, updatedText } from './changeRows';

function file(over: Partial<FileChange> & Pick<FileChange, 'status' | 'newPath'>): FileChange {
  return { oldPath: null, isBinary: false, isGenerated: false, sizeBytes: null, staged: false, ...over };
}

describe('changeRows helpers', () => {
  it('states the size of a change with only the sides it has', () => {
    expect(changeSizeText({ linesAdded: 12, linesRemoved: 30 })).toBe('+12 −30');
    expect(changeSizeText({ linesAdded: 58, linesRemoved: 0 })).toBe('+58');
    expect(changeSizeText({ linesAdded: 0, linesRemoved: 140 })).toBe('−140');
    // No size: untracked, binary, an older helper, or a mode-only change.
    expect(changeSizeText({})).toBeNull();
    expect(changeSizeText({ linesAdded: 0, linesRemoved: 0 })).toBeNull();
  });

  it('totals the files that have a size', () => {
    expect(
      changeTotals([
        file({ status: 'modified', newPath: 'a', linesAdded: 2, linesRemoved: 1 }),
        file({ status: 'untracked', newPath: 'b' }),
        file({ status: 'deleted', newPath: 'c', linesAdded: 0, linesRemoved: 9 }),
      ]),
    ).toEqual({ added: 2, removed: 10 });
  });

  it('marks each changed file and every folder above it', () => {
    const marks = changeMarks([
      file({ status: 'added', newPath: 'src/api/handlers/refund.ts' }),
      file({ status: 'untracked', newPath: 'notes/plan.md' }),
      file({ status: 'modified', newPath: 'README.md' }),
    ]);
    expect(marks.files.get('src/api/handlers/refund.ts')).toBe('added');
    expect(marks.files.get('README.md')).toBe('modified');
    expect([...marks.dirs].sort()).toEqual(['notes', 'src', 'src/api', 'src/api/handlers']);
  });

  it('splits a path into its directory and name', () => {
    expect(splitPath('src/api/routes.ts')).toEqual({ dir: 'src/api/', name: 'routes.ts' });
    expect(splitPath('README.md')).toEqual({ dir: '', name: 'README.md' });
  });

  it('says how long ago a read finished', () => {
    const at = new Date('2026-12-19T10:00:00Z');
    expect(updatedText(at, new Date('2026-12-19T10:00:40Z'))).toBe('updated just now');
    expect(updatedText(at, new Date('2026-12-19T10:05:10Z'))).toBe('updated 5 min ago');
    expect(updatedText(at, new Date('2026-12-19T12:00:00Z'))).toMatch(/^updated at /);
  });
});
