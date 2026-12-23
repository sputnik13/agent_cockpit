import { describe, expect, it } from 'vitest';
import { deepestRoot, hasScheme, normalizeAbsolute, relativeInside, stripLineSuffix } from './pathContainment';

describe('pathContainment', () => {
  it('normalizes without climbing above /', () => {
    expect(normalizeAbsolute('/a//b/./c/../d/')).toBe('/a/b/d');
    expect(normalizeAbsolute('/../../etc')).toBe('/etc');
  });

  it('is strictly inside: the root itself, a sibling prefix and a climb-out are not', () => {
    expect(relativeInside('/repo', '/repo/src/a.ts')).toBe('src/a.ts');
    expect(relativeInside('/repo/', '/repo')).toBeNull();
    expect(relativeInside('/repo', '/repo-other/a.ts')).toBeNull();
    expect(relativeInside('/repo', '/repo/../home/.ssh/id_rsa')).toBeNull();
  });

  it('picks the deepest containing root and ignores a relative root', () => {
    expect(deepestRoot(['/repo', '/repo/.worktrees/x', 'rel'], '/repo/.worktrees/x/a.ts')).toEqual({
      root: '/repo/.worktrees/x',
      rel: 'a.ts',
    });
    expect(deepestRoot(['rel'], '/rel/a.ts')).toBeNull();
  });

  it('strips line and fragment suffixes, and tells a path from a scheme', () => {
    expect(stripLineSuffix('/a/b.ts:42')).toBe('/a/b.ts');
    expect(stripLineSuffix('b.ts:4:2')).toBe('b.ts');
    expect(stripLineSuffix('b.ts:4-9')).toBe('b.ts');
    expect(stripLineSuffix('b.ts#L12-L20')).toBe('b.ts');
    expect(hasScheme('b.ts')).toBe(false);
    expect(hasScheme('/a:b')).toBe(false);
    expect(hasScheme('vscode://x')).toBe(true);
  });
});
