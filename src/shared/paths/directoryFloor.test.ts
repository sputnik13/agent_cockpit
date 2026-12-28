import { describe, expect, it } from 'vitest';
import { isTooBroadDirectory, isTooBroadWatchRoot, normalizeAbsolute, segmentCount } from './directoryFloor';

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

describe('isTooBroadWatchRoot (a panel location that is not a project folder)', () => {
  const here = { home: '/home/u', homeUnknown: false };
  const remote = { home: null, homeUnknown: true };

  it('refuses the filesystem root and what it cannot compare, on any host', () => {
    for (const host of [here, remote]) {
      for (const dir of ['/', '//', '/home/..', '', 'notes', '~/notes']) expect(isTooBroadWatchRoot(dir, [], host), dir).toBe(true);
    }
  });

  it('refuses the home directory where it is known, and nothing inside it', () => {
    for (const dir of ['/home/u', '/home/u/', '/home/./u']) expect(isTooBroadWatchRoot(dir, [], here), dir).toBe(true);
    expect(isTooBroadWatchRoot('/home/u/notes', [], here)).toBe(false);
    expect(isTooBroadWatchRoot('/home', [], here)).toBe(false); // no project under it, and not the home
  });

  it('refuses an ancestor of ANY project folder on the host, and accepts a folder itself, inside one, or beside one', () => {
    const roots = ['/srv/a/repo', '/work/b'];
    for (const dir of ['/srv', '/srv/a', '/srv/a/', '/work']) expect(isTooBroadWatchRoot(dir, roots, here), dir).toBe(true);
    for (const dir of ['/srv/a/repo', '/srv/a/repo/sub', '/srv/a/repo-wt', '/work/b', '/work/c', '/data']) {
      expect(isTooBroadWatchRoot(dir, roots, here), dir).toBe(false);
    }
  });

  it('where the home directory is not known, refuses fewer than three segments and accepts three', () => {
    for (const dir of ['/home', '/home/u', '/Users/u', '/srv/app', '/home/u/x/..']) expect(isTooBroadWatchRoot(dir, [], remote), dir).toBe(true);
    for (const dir of ['/home/u/src', '/srv/app/current', '/a/b/c/d']) expect(isTooBroadWatchRoot(dir, [], remote), dir).toBe(false);
    // The segment rule is only for an unknown home.
    expect(isTooBroadWatchRoot('/srv/app', [], here)).toBe(false);
  });

  it('skips a project folder that is not absolute: it rules out nothing, and the other rules still apply', () => {
    expect(isTooBroadWatchRoot('/srv/a', ['repo', ''], here)).toBe(false);
    expect(isTooBroadWatchRoot('/', ['repo'], here)).toBe(true);
  });

  it('counts segments of the normalized path', () => {
    expect([segmentCount('/'), segmentCount('/home'), segmentCount('/home/u/'), segmentCount('/a/./b/../c')]).toEqual([0, 1, 2, 2]);
  });
});
