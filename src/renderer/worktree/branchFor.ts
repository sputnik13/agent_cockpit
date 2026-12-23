import type { WorktreeSlice } from './worktreeStore';

/**
 * The branch a directory belongs to, from a project's worktree list: the worktree whose path contains it (the
 * deepest one when worktrees nest). `detached` for a detached HEAD; null when no listed worktree contains the
 * path or the list is not loaded (never a guess, never another project's data).
 */
export function branchForPath(slice: Pick<WorktreeSlice, 'worktrees'> | undefined, path: string | null | undefined): string | null {
  if (!slice || !path) return null;
  const norm = (p: string): string => p.replace(/[\\/]+$/, '');
  const target = norm(path);
  let best: { len: number; branch: string | null; detached: boolean } | null = null;
  for (const w of slice.worktrees) {
    const base = norm(w.path);
    if (target !== base && !target.startsWith(`${base}/`) && !target.startsWith(`${base}\\`)) continue;
    if (!best || base.length > best.len) best = { len: base.length, branch: w.branch, detached: w.detached };
  }
  if (!best) return null;
  return best.branch ?? (best.detached ? 'detached' : null);
}
