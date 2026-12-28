/**
 * `worktreeForCwd(worktrees, cwd)`: the listed worktree a directory is in. With `followTerminalCwd` on, the unified
 * workspace selects the worktree an agent tab's session directory is in (`workspace/TerminalWorkspace.tsx`).
 */
import type { WorktreeRecord } from '@shared/ipc/channels';

/**
 * Returns the path of the worktree whose path is the longest path-segment-aware
 * prefix of `cwd`, or `null` when no worktree contains `cwd`.
 *
 * "Path-segment-aware" means we only consider matches on a path separator
 * boundary — `/repo` matches `/repo/src` but NOT `/repo-fork/src`. An exact
 * match (`cwd === worktree.path`) is accepted as a prefix of itself.
 */
export function worktreeForCwd(worktrees: WorktreeRecord[], cwd: string): string | null {
  if (!cwd) return null;

  // Normalize: strip trailing slash from cwd for consistent comparison.
  const normalizedCwd = cwd.endsWith('/') && cwd.length > 1 ? cwd.slice(0, -1) : cwd;

  let best: string | null = null;
  let bestLen = -1;

  for (const wt of worktrees) {
    const wtPath = wt.path.endsWith('/') && wt.path.length > 1 ? wt.path.slice(0, -1) : wt.path;
    if (!wtPath) continue;

    // Accept as prefix only when cwd is exactly the worktree path OR cwd
    // starts with the worktree path followed by a path separator.
    if (normalizedCwd === wtPath || normalizedCwd.startsWith(wtPath + '/')) {
      if (wtPath.length > bestLen) {
        bestLen = wtPath.length;
        best = wt.path;
      }
    }
  }

  return best;
}
