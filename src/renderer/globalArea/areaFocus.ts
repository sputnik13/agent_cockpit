/**
 * Keyboard focus and the All projects area (docs/design/ui-global-area.md, "Focus and keyboard").
 *
 * Focus is in one area at a time; which one is the document's own focus (never a second copy). The area remembers
 * the element outside it that had the keyboard when it took it, so hiding the area (or pressing the inbox chord again
 * from the docked list) gives the keyboard back there; when that element is gone, to the project area's active panel.
 * The area never writes project focus memory.
 */
import { useWorkspaceControlsStore } from '../workspace/workspaceControlsStore';

/** The attribute on the All projects area's landmark. */
export const GLOBAL_AREA_ATTR = 'data-global-area';

/** The id of the area's landmark (the toggle's and the sash's `aria-controls`). */
export const GLOBAL_AREA_ID = 'all-projects-area';

export function isInGlobalArea(el: Element | null | undefined): boolean {
  return !!el && el.closest(`[${GLOBAL_AREA_ATTR}]`) !== null;
}

/** True while the keyboard is inside the All projects area. */
export function isFocusInGlobalArea(): boolean {
  return typeof document !== 'undefined' && isInGlobalArea(document.activeElement);
}

/**
 * Whether a project's terminal or agent pane may take the keyboard ON ITS OWN: as it mounts, opens, becomes the shown
 * tab or the active pane, or after a project switch. False while the keyboard is in the All projects area, so a
 * project switch leaves it there (decision 6). Explicit moves (a click in the pane, Ctrl+`, a jump, the panel's own
 * focus override) never ask.
 */
export function mayTakeFocusAutomatically(): boolean {
  return !isFocusInGlobalArea();
}

let returnTo: HTMLElement | null = null;
/** True while the keyboard is being put back into the area after a press outside it briefly took it. */
let returning = false;

/** Record `from` as the element to give the keyboard back to, when it is outside the area. */
export function noteFocusFrom(from: EventTarget | null | undefined): void {
  if (returning || !(from instanceof HTMLElement) || from === document.body || isInGlobalArea(from)) return;
  returnTo = from;
}

/**
 * Put the keyboard back on `el` in the area after a pointer press outside it (a project tab) took it for the click;
 * where hiding gives it back to is not changed by that.
 */
export function returnFocusToArea(el: HTMLElement): void {
  if (!el.isConnected || !isInGlobalArea(el)) return;
  returning = true;
  try {
    el.focus({ preventScroll: true });
  } finally {
    returning = false;
  }
}

/** Record the element that has the keyboard now (before the area takes it). */
export function rememberFocusBeforeArea(): void {
  if (typeof document !== 'undefined') noteFocusFrom(document.activeElement);
}

/**
 * Give the keyboard back: to the element that had it before the area took it, or, when that one is gone (a project
 * switch replaced it, its tab closed), to the project area's active panel through the focus seam.
 */
export function giveFocusBack(): void {
  const el = returnTo;
  returnTo = null;
  if (el && el.isConnected && !isInGlobalArea(el)) {
    el.focus({ preventScroll: true });
    if (document.activeElement === el) return;
  }
  useWorkspaceControlsStore.getState().focusActivePanel();
}

/** Test-only. */
export function resetAreaFocusForTest(): void {
  returnTo = null;
  returning = false;
}
