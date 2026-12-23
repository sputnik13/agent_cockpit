import { describe, expect, it } from 'vitest';
import { parsePatch } from './parsePatch';
import { baselineLabel, followChangeIndex, summarizePatch } from './changeNav';

const lines = (...l: string[]): string => [...l, ''].join('\n');

describe('summarizePatch', () => {
  it('a modified file: state, line counts and one change per hunk', () => {
    const s = summarizePatch(
      parsePatch(
        lines(
          'diff --git a/f.ts b/f.ts',
          '--- a/f.ts',
          '+++ b/f.ts',
          '@@ -1,2 +1,2 @@',
          '-a',
          '+b',
          ' c',
          '@@ -10,2 +10,3 @@',
          ' x',
          '+y',
          '+z',
        ),
      ),
    );
    expect(s).toEqual({ state: 'modified', additions: 3, deletions: 1, changes: 2 });
  });

  it('reads added, deleted and renamed from git’s header lines', () => {
    const added = parsePatch(lines('diff --git a/n b/n', 'new file mode 100644', '--- /dev/null', '+++ b/n', '@@ -0,0 +1 @@', '+x'));
    const deleted = parsePatch(lines('diff --git a/o b/o', 'deleted file mode 100644', '--- a/o', '+++ /dev/null', '@@ -1 +0,0 @@', '-x'));
    const renamed = parsePatch(lines('diff --git a/o b/n', 'similarity index 100%', 'rename from o', 'rename to n'));
    expect(summarizePatch(added).state).toBe('added');
    expect(summarizePatch(deleted).state).toBe('deleted');
    expect(summarizePatch(renamed)).toEqual({ state: 'renamed', additions: 0, deletions: 0, changes: 0 });
  });

  it('a binary change is modified with no line changes to step through', () => {
    const s = summarizePatch(parsePatch(lines('diff --git a/i.png b/i.png', 'Binary files a/i.png and b/i.png differ')));
    expect(s).toEqual({ state: 'modified', additions: 0, deletions: 0, changes: 0 });
  });

  it('an empty patch (unchanged or untracked) says nothing', () => {
    expect(summarizePatch(parsePatch('')).state).toBeNull();
  });
});

describe('baselineLabel', () => {
  it('HEAD by default, a merge-base id shortened, a name as given', () => {
    expect(baselineLabel(undefined)).toBe('HEAD');
    expect(baselineLabel('')).toBe('HEAD');
    expect(baselineLabel('0123456789abcdef0123456789abcdef01234567')).toBe('0123456');
    expect(baselineLabel('main')).toBe('main');
  });
});

describe('followChangeIndex', () => {
  const changes = [
    { top: 0, bottom: 100 },
    { top: 300, bottom: 400 },
    { top: 900, bottom: 950 },
  ];

  it('keeps the current change while any of it is on screen', () => {
    // The last change can sit low on a short scroll range: Next must not be undone by the scroll it caused.
    expect(followChangeIndex(2, changes, { top: 350, bottom: 950 })).toBe(2);
  });

  it('follows the first change in view once the current one leaves the screen', () => {
    expect(followChangeIndex(0, changes, { top: 250, bottom: 500 })).toBe(1);
  });

  it('with no change in view, names the last one above the viewport', () => {
    expect(followChangeIndex(0, changes, { top: 500, bottom: 800 })).toBe(1);
    expect(followChangeIndex(2, changes, { top: -500, bottom: -100 })).toBe(0);
  });

  it('an empty list is change 0', () => {
    expect(followChangeIndex(3, [], { top: 0, bottom: 10 })).toBe(0);
  });
});
