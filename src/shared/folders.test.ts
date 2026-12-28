/**
 * The shape of a folder path (./folders.ts): what main refuses before a path reaches a host, and what a listing may
 * hold whatever a host answered.
 */
import { describe, expect, it } from 'vitest';
import {
  FOLDER_CHECK_DEFERRED,
  FOLDER_LIST_CAP,
  FOLDER_TIME_LIMIT_MS,
  folderNameMatches,
  folderPathRefusal,
  isFolderName,
  isFolderPrefix,
  MAX_FOLDER_NAME,
  MAX_FOLDER_PATH,
} from './folders';

describe('the shape of a folder path', () => {
  it.each(['/', '/work/api', '/work/with space/and-ünicode', '/work/api/', `/${'a'.repeat(MAX_FOLDER_PATH - 1)}`])('accepts %j', (path) => {
    expect(folderPathRefusal(path)).toBeNull();
  });

  it.each([
    ['', /Type a folder/],
    ['work/api', /absolute/],
    ['~/work', /absolute/],
    ['./work', /absolute/],
    ['/work/a\u0000b', /control character/],
    ['/work/a\nb', /control character/],
    ['/work/a\u001bb', /control character/],
    ['/work/a\u007fb', /control character/],
    [`/${'a'.repeat(MAX_FOLDER_PATH)}`, /too long/],
  ])('refuses %j', (path, message) => {
    expect(folderPathRefusal(path)).toMatch(message);
  });

  it.each([undefined, null, 7, {}, ['/work']])('refuses %j, which is not text', (path) => {
    expect(folderPathRefusal(path)).toMatch(/Type a folder/);
  });
});

describe('a folder name in a listing', () => {
  it.each(['api', '.config', 'with space', 'ünicode', 'a'.repeat(MAX_FOLDER_NAME)])('accepts %j', (name) => {
    expect(isFolderName(name)).toBe(true);
  });

  it.each(['', '.', '..', 'a/b', '/etc', 'a\nb', 'a\u0000b', 'a\u001b[2J', 'a\u007f', 'a'.repeat(MAX_FOLDER_NAME + 1), 7, null, undefined, { name: 'api' }])(
    'refuses %j',
    (name) => {
      expect(isFolderName(name)).toBe(false);
    },
  );
});

describe('the name being typed', () => {
  it.each(['', 'ap', '.', '.g', 'a'.repeat(MAX_FOLDER_NAME)])('accepts %j', (prefix) => {
    expect(isFolderPrefix(prefix)).toBe(true);
  });

  it.each(['a/b', '/', 'a\tb', 'a\u0000', 'a'.repeat(MAX_FOLDER_NAME + 1), 7, null, undefined])('refuses %j', (prefix) => {
    expect(isFolderPrefix(prefix)).toBe(false);
  });

  it('narrows by containing, ignoring case, and lists a dot name only once a dot is typed', () => {
    expect(folderNameMatches('Apps', 'ap')).toBe(true);
    expect(folderNameMatches('web-api', 'API')).toBe(true);
    expect(folderNameMatches('web', 'ap')).toBe(false);
    expect(folderNameMatches('api', '')).toBe(true);
    expect(folderNameMatches('.git', '')).toBe(false);
    expect(folderNameMatches('.git', 'g')).toBe(false);
    expect(folderNameMatches('.git', '.')).toBe(true);
    expect(folderNameMatches('.git', '.g')).toBe(true);
    expect(folderNameMatches('.config', '.g')).toBe(false);
    expect(folderNameMatches('notes.d', '.')).toBe(true);
  });
});

describe('the bounds of a listing', () => {
  it('are the documented ones', () => {
    expect(FOLDER_LIST_CAP).toBe(500);
    expect(FOLDER_TIME_LIMIT_MS).toBe(5000);
  });

  it('a check that learned nothing about the folder is deferred, and one that found it missing or unreadable is not', () => {
    expect([...FOLDER_CHECK_DEFERRED].sort()).toEqual(['failed', 'not-connected', 'timeout', 'unsupported']);
  });
});
