/**
 * Dragging a strip tab onto a project tab moves its window there (step 4, P4.6; docs/design/ui-host-project-model.md
 * "Window strip": the pointer shortcut for "Move to project…", which stays the keyboard path).
 *
 * The drag is in-page: the strip tab records which window is being dragged here as the drag starts (an HTML5
 * `dataTransfer` cannot be read during `dragover`), and the project tab asks {@link dropWindowOnProject} on drop. The
 * workspace that shows the dragged tab registers the mover that does the move and reports its outcome (never a
 * silent failure). Nothing here is persisted and no scope id is carried.
 */
import { showToast } from '../ui/Toast';

/** The `dataTransfer` type a dragged window carries (so other drop targets can tell it from text). */
export const WINDOW_DRAG_TYPE = 'application/x-agent-cockpit-window';

export interface WindowDrag {
  projectId: string;
  tabId: string;
}

let current: WindowDrag | null = null;
const listeners = new Set<() => void>();
const emit = (): void => {
  for (const l of [...listeners]) l();
};

/**
 * The drag also ends on any `drop` or `dragend` in the page (after the drop targets' own handlers: the listener is on
 * the document, outside React's root), so a drag whose source tab went away (its `dragend` never fires) or a drop
 * somewhere else never leaves project tabs offering themselves as targets.
 */
const endOnPageEvent = (): void => endWindowDrag();
function listenPage(on: boolean): void {
  if (typeof document === 'undefined') return;
  for (const type of ['drop', 'dragend'] as const) {
    if (on) document.addEventListener(type, endOnPageEvent);
    else document.removeEventListener(type, endOnPageEvent);
  }
}

export function beginWindowDrag(drag: WindowDrag): void {
  if (!current) listenPage(true);
  current = drag;
  emit();
}

export function endWindowDrag(): void {
  if (!current) return;
  current = null;
  listenPage(false);
  emit();
}

/**
 * End the drag when it is of a tab of `projectId` that `stillShown` no longer holds (the dragged tab closed or its
 * strip unmounted; omit `stillShown` for "none is shown"): its `dragend` will never come.
 */
export function endWindowDragOf(projectId: string, stillShown?: (tabId: string) => boolean): void {
  if (current && current.projectId === projectId && !(stillShown?.(current.tabId) ?? false)) endWindowDrag();
}

export function currentWindowDrag(): WindowDrag | null {
  return current;
}

/** Told when a window drag starts or ends (project tabs show themselves as drop targets meanwhile). */
export function subscribeWindowDrag(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Moves a tab of the project it is registered for into a target project, and reports the outcome itself. */
export type WindowMover = (tabId: string, targetProjectId: string) => void;
const movers = new Map<string, WindowMover>();

export function registerWindowMover(projectId: string, mover: WindowMover): () => void {
  movers.set(projectId, mover);
  return () => {
    if (movers.get(projectId) === mover) movers.delete(projectId);
  };
}

/**
 * A drop on the project tab of `targetProjectId`. Returns false when no window is being dragged (the drop is a
 * project-tab reorder), true when it was a window drop. A drop on the window's own project is nothing to do.
 */
export function dropWindowOnProject(targetProjectId: string): boolean {
  const drag = current;
  if (!drag) return false;
  endWindowDrag();
  if (drag.projectId === targetProjectId) return true;
  const mover = movers.get(drag.projectId);
  if (mover) mover(drag.tabId, targetProjectId);
  else showToast({ tone: 'error', message: 'The window was not moved.', detail: 'Its project is no longer shown. Use the tab menu’s Move to project… instead.' });
  return true;
}

/** Test-only. */
export function resetWindowDragForTest(): void {
  current = null;
  listenPage(false);
  movers.clear();
  listeners.clear();
}
