import type { ParsedPatch } from './parsePatch';

/**
 * What the Content viewer's file bar says about a file's change and how its
 * previous/next change buttons move (docs/design/ui-ux-revamp.md, "Content
 * viewer"). Pure: everything here derives from the diff bundle's own patch
 * (the same patch Diff shows) or from element positions the caller measured,
 * so the bar can never disagree with the diff on screen.
 */

/** How the file differs from what it is compared with. */
export type ChangeState = 'added' | 'deleted' | 'renamed' | 'modified';

export interface ChangeSummary {
  /** Null when the patch shows no change (an unchanged file, or an untracked
   *  one: git prints nothing for either, so the bar says nothing rather than
   *  guess). */
  state: ChangeState | null;
  additions: number;
  deletions: number;
  /** The changes the previous/next buttons step through: one per hunk. */
  changes: number;
}

export const CHANGE_STATE_WORD: Record<ChangeState, string> = {
  added: 'Added',
  deleted: 'Deleted',
  renamed: 'Renamed',
  modified: 'Modified',
};

/** Summarize a parsed patch for the file bar. */
export function summarizePatch(patch: ParsedPatch): ChangeSummary {
  let additions = 0;
  let deletions = 0;
  for (const h of patch.hunks) {
    for (const ln of h.lines) {
      if (ln.kind === 'add') additions += 1;
      else if (ln.kind === 'del') deletions += 1;
    }
  }
  const has = (prefix: string): boolean => patch.meta.some((m) => m.startsWith(prefix));
  const state: ChangeState | null = has('new file mode')
    ? 'added'
    : has('deleted file mode')
      ? 'deleted'
      : has('rename from')
        ? 'renamed'
        : patch.hunks.length > 0 || patch.binary
          ? 'modified'
          : null;
  return { state, additions, deletions, changes: patch.hunks.length };
}

/** The baseline's name as the bar shows it: HEAD when none was given, a full
 *  commit id shortened to seven characters (a branch point is a merge-base
 *  id), anything else as given. */
export function baselineLabel(baseline: string | undefined): string {
  if (baseline === undefined || baseline === '') return 'HEAD';
  return /^[0-9a-f]{40}$/i.test(baseline) ? baseline.slice(0, 7) : baseline;
}

/** A vertical extent, in the same coordinates for every argument. */
export interface Extent {
  top: number;
  bottom: number;
}

const intersects = (a: Extent, view: Extent): boolean => a.bottom > view.top && a.top < view.bottom;

/**
 * Which change the count names after the reader scrolled. The current one
 * stays while any part of it is on screen, so pressing Next on the last
 * change (which may never reach the top of a short scroll range) is never
 * undone by the scroll it caused. Once it leaves the screen, the count
 * follows the first change in view; with none in view, the last one above
 * the viewport (or the first change when the viewport is above them all).
 */
export function followChangeIndex(current: number, changes: Extent[], view: Extent): number {
  if (changes.length === 0) return 0;
  const cur = changes[current];
  if (cur && intersects(cur, view)) return current;
  const visible = changes.findIndex((c) => intersects(c, view));
  if (visible >= 0) return visible;
  let above = 0;
  changes.forEach((c, i) => {
    if (c.bottom <= view.top) above = i;
  });
  return above;
}
