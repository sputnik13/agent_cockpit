/**
 * Lexical POSIX containment for link targets from untrusted text (agent output).
 * Pure: no filesystem access. The provider's `resolvePath` resolves the target on
 * the correct host; these helpers decide whether the result lies inside one of the
 * allowed roots (the project root, a listed worktree, or an agent session's own
 * directory when it clears the shared floor in `@shared/paths/directoryFloor`).
 *
 * Lexical only: a symlink inside a root that points outside it is NOT detected (the
 * provider does not canonicalize; remote has no realpath). The callback classifier
 * (electron/main/callback/classify.ts) uses the same "deepest worktree wins" rule.
 */

import { normalizeAbsolute } from '@shared/paths/directoryFloor';

export { normalizeAbsolute };

/** `subject` relative to `root` when it is strictly inside it, else null. Both must be absolute. */
export function relativeInside(root: string, subject: string): string | null {
  const base = normalizeAbsolute(root);
  const target = normalizeAbsolute(subject);
  const prefix = base === '/' ? '/' : `${base}/`;
  return target.length > prefix.length && target.startsWith(prefix) ? target.slice(prefix.length) : null;
}

/** The deepest root strictly containing `subject` (a linked worktree can live inside the primary one). */
export function deepestRoot(
  roots: readonly string[],
  subject: string,
): { root: string; rel: string } | null {
  let best: { root: string; rel: string } | null = null;
  for (const root of roots) {
    if (!root.startsWith('/')) continue;
    const rel = relativeInside(root, subject);
    if (rel !== null && (best === null || normalizeAbsolute(root).length > normalizeAbsolute(best.root).length)) {
      best = { root, rel };
    }
  }
  return best;
}

/**
 * Strip a line/column reference that agents append to a file link: `#L12`, `#L12-L20`, `#L12C3`, any other
 * `#fragment`, and a trailing `:12`, `:12:3` or `:12-20`. The line is not used: the Content viewer opens the file.
 */
export function stripLineSuffix(target: string): string {
  const hash = target.indexOf('#');
  const noFragment = hash >= 0 ? target.slice(0, hash) : target;
  return noFragment.replace(/:\d+(?::\d+)?(?:-\d+)?$/, '');
}

/** A URI scheme prefix (`vscode:`, `data:`, …). Checked after the line suffix is stripped, so `a.ts:12` is a path. */
export function hasScheme(target: string): boolean {
  return /^[a-z][a-z0-9+.-]*:/i.test(target);
}
