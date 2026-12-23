import { describe, expect, it } from 'vitest';
import { isTooBroadDirectory, normalizeAbsolute } from './directoryFloor';

describe('isTooBroadDirectory', () => {
  const root = '/home/u/work/repo';
  const home = '/home/u';

  it('refuses the filesystem root, however it is spelled', () => {
    for (const dir of ['/', '//', '/.', '/home/..', '/../..']) expect(isTooBroadDirectory(dir, root, home), dir).toBe(true);
  });

  it("refuses the user's home directory, with a trailing slash or a climb back into it, even when the project is elsewhere", () => {
    // A project outside home, so the ancestor rule cannot be what refuses it.
    for (const dir of ['/home/u', '/home/u/', '/home/u/notes/..', '/home/./u']) expect(isTooBroadDirectory(dir, '/srv/repo', home), dir).toBe(true);
    // Home given with a trailing slash still matches.
    expect(isTooBroadDirectory('/home/u', '/srv/repo', '/home/u/')).toBe(true);
    // A directory inside home is not home.
    expect(isTooBroadDirectory('/home/u/notes', '/srv/repo', home)).toBe(false);
  });

  it('refuses an ancestor of the project root', () => {
    for (const dir of ['/home', '/home/u/work', '/home/u/work/', '/home/u/work/repo/..']) expect(isTooBroadDirectory(dir, root, home), dir).toBe(true);
  });

  it('accepts the project root itself, a directory inside it, and a narrower sibling', () => {
    for (const dir of [root, `${root}/`, `${root}/sub`, '/home/u/other', '/home/u/work/repo-wt', '/srv/data']) {
      expect(isTooBroadDirectory(dir, root, home), dir).toBe(false);
    }
  });

  it('does not check a home it does not know (a remote host), but keeps the other floors', () => {
    expect(isTooBroadDirectory('/home/u', '/srv/repo', null)).toBe(false);
    expect(isTooBroadDirectory('/', '/srv/repo', null)).toBe(true);
    expect(isTooBroadDirectory('/srv', '/srv/repo', null)).toBe(true);
  });

  it('refuses what it cannot compare: a relative directory, or a project root that is not absolute', () => {
    expect(isTooBroadDirectory('', root, home)).toBe(true);
    expect(isTooBroadDirectory('notes', root, home)).toBe(true);
    expect(isTooBroadDirectory('~/notes', root, home)).toBe(true);
    expect(isTooBroadDirectory('/srv/notes', '~/repo', null)).toBe(true);
  });
});

describe('normalizeAbsolute', () => {
  it('collapses separators, dots and climbs, never above the root', () => {
    expect(normalizeAbsolute('/a//b/./c/../d/')).toBe('/a/b/d');
    expect(normalizeAbsolute('/../../x')).toBe('/x');
    expect(normalizeAbsolute('/')).toBe('/');
  });
});
