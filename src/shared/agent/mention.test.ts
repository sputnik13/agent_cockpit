import { describe, expect, it } from 'vitest';
import { checkMentionFiles, insertMention, isMentionPath, mentionAt, mentionText, MENTION_PATH_LIMIT, MENTION_RESULTS_LIMIT } from './mention';

describe('isMentionPath', () => {
  it('takes a relative path inside the directory', () => {
    for (const p of ['a.ts', 'src/app.ts', '.github/workflows/ci.yml', 'src/.gitignore', 'dir with space/file.md', 'café.md', '😀.md'])
      expect(isMentionPath(p), p).toBe(true);
  });

  it('refuses anything that could lead outside or read as another path', () => {
    for (const p of [
      '',
      '/etc/passwd',
      '~/.ssh/id_rsa',
      '../outside',
      'src/../../x',
      'src/./x',
      'src//x',
      'src/',
      'a\\b',
      'a"b',
      'evil‮txt.exe',
      'zero​width',
      'new\nline',
      '.env',
      'config/.aws/credentials',
      '.ssh/id_rsa',
      'src/.npmrc',
      'server:resource',
      'a\u2800b',
      'a\u3164b',
      'a\u180eb',
      'a\u{e0041}b',
      'a\ud800b',
      'x'.repeat(MENTION_PATH_LIMIT + 1),
      42,
      null,
    ]) {
      expect(isMentionPath(p), String(p)).toBe(false);
    }
  });
});

describe('checkMentionFiles', () => {
  it('keeps the safe files, bounded and without duplicates', () => {
    const raw = [
      { path: 'a.ts', dir: false },
      { path: '../x', dir: false },
      { path: 'a.ts', dir: false },
      { path: 'src', dir: true },
      { path: '/abs' },
      'not an object',
      null,
    ];
    expect(checkMentionFiles(raw)).toEqual([
      { path: 'a.ts', dir: false },
      { path: 'src', dir: true },
    ]);
    expect(checkMentionFiles(Array.from({ length: 80 }, (_, i) => ({ path: `f${i}` })))).toHaveLength(MENTION_RESULTS_LIMIT);
    expect(checkMentionFiles('nope')).toEqual([]);
  });
});

describe('mentionAt', () => {
  it('finds the @word the caret is in', () => {
    expect(mentionAt('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionAt('look at @src/ap', 15)).toEqual({ start: 8, query: 'src/ap' });
    expect(mentionAt('look at @src/ap now', 12)).toEqual({ start: 8, query: 'src' });
    expect(mentionAt('line\n@x', 7)).toEqual({ start: 5, query: 'x' });
  });

  it('is null outside one, and for an e-mail address', () => {
    expect(mentionAt('mail a@b.com', 12)).toBeNull();
    expect(mentionAt('@src done', 9)).toBeNull();
    expect(mentionAt('plain', 5)).toBeNull();
    expect(mentionAt('@"quoted', 8)).toBeNull();
    // Claude's MCP resource mention, not a file.
    expect(mentionAt('@github:issue', 13)).toBeNull();
  });
});

describe('insertMention', () => {
  it('replaces the whole @word with the path and a space', () => {
    expect(insertMention('see @ap', 4, { path: 'src/app.ts', dir: false })).toEqual({ text: 'see @src/app.ts ', caret: 16 });
    expect(insertMention('see @ap and more', 4, { path: 'src/app.ts', dir: false })).toEqual({ text: 'see @src/app.ts and more', caret: 16 });
  });

  it('quotes a path with a space and ends a directory with /', () => {
    expect(mentionText({ path: 'my docs/a.md', dir: false })).toBe('@"my docs/a.md"');
    expect(mentionText({ path: 'src', dir: true })).toBe('@src/');
  });
});
