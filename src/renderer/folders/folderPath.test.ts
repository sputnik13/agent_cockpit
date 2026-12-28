/** Path arithmetic of the folder field (./folderPath.ts). */
import { describe, expect, it } from 'vitest';
import { COMPLETION_LIMIT, completeTo, folderName, narrowFolders, parentOfTyped, splitTyped, trimFolder } from './folderPath';

describe('what a typed path lists', () => {
  it('is the folder up to the last slash, narrowed by what follows it', () => {
    expect(splitTyped('/work/ap')).toEqual({ parent: '/work', prefix: 'ap' });
    expect(splitTyped('/work/api/')).toEqual({ parent: '/work/api', prefix: '' });
    expect(splitTyped('/wo')).toEqual({ parent: '/', prefix: 'wo' });
    expect(splitTyped('/')).toEqual({ parent: '/', prefix: '' });
    expect(splitTyped('/work//ap')).toEqual({ parent: '/work', prefix: 'ap' });
  });

  it('is nothing for a path that is not absolute', () => {
    expect(splitTyped('')).toBeNull();
    expect(splitTyped('work/api')).toBeNull();
    expect(splitTyped('~/work')).toBeNull();
  });
});

describe('a completion and the parent', () => {
  it('a completed folder ends in a slash, so what is inside it is listed next', () => {
    expect(completeTo('/work', 'api')).toBe('/work/api/');
    expect(completeTo('/', 'work')).toBe('/work/');
  });

  it('the parent of what is typed ends in a slash; the root is its own parent', () => {
    expect(parentOfTyped('/work/api')).toBe('/work/');
    expect(parentOfTyped('/work/api/')).toBe('/work/');
    expect(parentOfTyped('/work')).toBe('/');
    expect(parentOfTyped('/')).toBe('/');
    expect(parentOfTyped('relative')).toBe('/');
  });

  it('a folder with and without a trailing slash is one folder', () => {
    expect(trimFolder('/work/api/')).toBe('/work/api');
    expect(trimFolder(' /work/api// ')).toBe('/work/api');
    expect(trimFolder('/')).toBe('/');
    expect(folderName('/work/api/')).toBe('api');
    expect(folderName('/')).toBe('/');
  });
});

describe('narrowing a listing', () => {
  const names = ['Apps', 'api', 'web-api', '.git', 'zeta', '.github'];

  it('names that start with what is typed come first, then names that contain it, ignoring case', () => {
    expect(narrowFolders(names, 'ap')).toEqual(['Apps', 'api', 'web-api']);
    expect(narrowFolders(names, 'API')).toEqual(['api', 'web-api']);
    expect(narrowFolders(names, 'nothing')).toEqual([]);
  });

  it('nothing typed lists every folder but the dot names, in the listing order', () => {
    expect(narrowFolders(names, '')).toEqual(['Apps', 'api', 'web-api', 'zeta']);
  });

  it('a dot name is offered only once a dot is typed', () => {
    expect(narrowFolders(names, 'git')).toEqual([]);
    expect(narrowFolders(names, '.gi')).toEqual(['.git', '.github']);
  });

  it('is bounded', () => {
    const many = Array.from({ length: COMPLETION_LIMIT + 30 }, (_, i) => `dir${i}`);
    expect(narrowFolders(many, 'dir')).toHaveLength(COMPLETION_LIMIT);
  });
});
