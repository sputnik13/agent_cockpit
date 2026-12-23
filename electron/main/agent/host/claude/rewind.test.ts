// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { checkpointingFrom, failedText, LISTED_FILES, listedFiles, restoredText, sameFiles } from './rewind';

describe('Claude rewind helpers', () => {
  it('sameFiles: the same files in any order with the same line counts, nothing else', () => {
    const a = { kind: 'files' as const, files: ['/r/a', '/r/b'], insertions: 3, deletions: 1 };
    expect(sameFiles(a, { ...a, files: ['/r/b', '/r/a'] })).toBe(true);
    expect(sameFiles(a, { ...a, files: ['/r/a'] })).toBe(false);
    expect(sameFiles(a, { ...a, files: ['/r/a', '/r/c'] })).toBe(false);
    expect(sameFiles(a, { ...a, insertions: 4 })).toBe(false);
    expect(sameFiles(a, { ...a, deletions: 0 })).toBe(false);
    expect(sameFiles(a, { kind: 'history', turns: 2 })).toBe(false);
  });

  it("checkpointingFrom: on, off, or neither from the probe's answer", () => {
    expect(checkpointingFrom({ canRewind: false, error: 'No file checkpoint found for this message.' })).toBe(true);
    expect(checkpointingFrom({ canRewind: false, error: 'File rewinding is not enabled.' })).toBe(false);
    expect(checkpointingFrom({ canRewind: false, error: 'something else' })).toBeNull();
    expect(checkpointingFrom({ canRewind: true })).toBeNull();
  });

  it('restoredText says only what Claude reports: deleted files, and no count of restored files when some were left', () => {
    const all = restoredText({ kind: 'files', files: ['/r/a', '/r/b'], insertions: 3, deletions: 1, skippedLinks: 0 }, '/r');
    expect(all).toMatch(/the 2 files \(\+3 −1\) the dry run listed were put back, and any created after it deleted/);
    expect(all).toMatch(/does not report each file/);
    const some = restoredText({ kind: 'files', files: ['/r/a', '/r/b'], skippedLinks: 1 }, '/r');
    expect(some).toMatch(/left 1 as it is .* does not say which: check the 2 files the dry run listed: a, b$/);
    expect(some).not.toMatch(/put back/);
    expect(all).toMatch(/: a, b$/);
  });

  it('names the files the dry run listed, relative to the directory, the first ones then a count, as plain text', () => {
    const files = Array.from({ length: LISTED_FILES + 2 }, (_, i) => `/r/src/f${i}.ts`);
    expect(listedFiles(files, '/r')).toEqual([...files.slice(0, LISTED_FILES).map((_, i) => `src/f${i}.ts`), 'and 2 more']);
    expect(listedFiles(['/elsewhere/x', '/r/a\u202eb\nc'], '/r')).toEqual(['../elsewhere/x', 'a b c']);
    const text = restoredText({ kind: 'files', files, skippedLinks: 3 }, '/r');
    expect(text).toContain('src/f0.ts, src/f1.ts');
    expect(text).toContain(`src/f${LISTED_FILES - 1}.ts, and 2 more`);
    expect(text).not.toContain(`f${LISTED_FILES}.ts`);
    expect(failedText('boom', ['/r/a'], '/r')).toBe("Claude's rewind failed (boom); some of these files may already be rewound, check them: a");
  });
});
