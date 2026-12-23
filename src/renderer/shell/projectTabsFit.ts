/**
 * Which project tabs the top bar shows when they do not all fit (docs/design/ui-ux-revamp.md, "Top bar,
 * project tabs and status bar"): the rest move into the "N more" menu. The active project is always shown;
 * then projects that need the user, then the others, each group in tab order. A tab that does not fit is
 * skipped and a narrower one after it may still take the space, so a quiet project never stays visible while
 * one that needs the user is moved. The visible tabs keep their order.
 */
export interface TabFitInput {
  /** Each tab's width in px, with the gap after it. */
  widths: readonly number[];
  /** The width the tab row has. */
  available: number;
  /** The width the "N more" button takes when shown. */
  moreWidth: number;
  /** The active tab's index, or -1. */
  activeIndex: number;
  /** Whether each tab's project needs the user. */
  needs: readonly boolean[];
}

/** The indices of the tabs to show, ascending. Every index when they all fit, or before the row has a width. */
export function fitProjectTabs({ widths, available, moreWidth, activeIndex, needs }: TabFitInput): number[] {
  const all = widths.map((_, i) => i);
  const total = widths.reduce((sum, w) => sum + w, 0);
  // A row that is not laid out yet (no width) shows every tab until it is.
  if (available <= 0 || total <= available) return all;
  const budget = available - moreWidth;
  const order = [
    ...(activeIndex >= 0 && activeIndex < widths.length ? [activeIndex] : []),
    ...all.filter((i) => i !== activeIndex && needs[i]),
    ...all.filter((i) => i !== activeIndex && !needs[i]),
  ];
  const shown = new Set<number>();
  let used = 0;
  for (const i of order) {
    const w = widths[i]!;
    // The active tab stays even when it alone is wider than the room.
    if (i === activeIndex || used + w <= budget) {
      shown.add(i);
      used += w;
    }
  }
  return all.filter((i) => shown.has(i));
}
