import { describe, expect, it } from 'vitest';
import { branchForPath } from './branchFor';

const wt = (path: string, branch: string | null, detached = false) => ({ path, branch, head: 'h', locked: false, prunable: false, detached });

describe('branchForPath', () => {
  const slice = { worktrees: [wt('/repo', 'main'), wt('/repo/.wt/feat', 'feat/x'), wt('/repo/.wt/det', null, true)] };
  it('finds the deepest worktree containing the path', () => {
    expect(branchForPath(slice, '/repo/src')).toBe('main');
    expect(branchForPath(slice, '/repo/.wt/feat')).toBe('feat/x');
    expect(branchForPath(slice, '/repo/.wt/feat/sub/')).toBe('feat/x');
    expect(branchForPath(slice, '/repo/.wt/det')).toBe('detached');
  });
  it('is null for an unknown path, a prefix-only match, an unloaded list or no path', () => {
    expect(branchForPath(slice, '/elsewhere')).toBeNull();
    expect(branchForPath(slice, '/repository')).toBeNull();
    expect(branchForPath({ worktrees: [] }, '/repo')).toBeNull();
    expect(branchForPath(undefined, '/repo')).toBeNull();
    expect(branchForPath(slice, null)).toBeNull();
  });
});
