import { isInGlobalArea } from '../globalArea/areaFocus';
import { isModalDialogOpen } from '../terminal/keyboardScope';

/** A control that holds the user's own typing: the create chords never take a key from one. */
const TEXT_ENTRY = 'textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]';
/** An open menu or list: its keys are its own (arrows, type-ahead, Escape). */
const MENU = '[role="menu"], [role="menubar"], [role="listbox"]';
const OPEN_MENU = '[role="menu"][data-state="open"], [role="listbox"][data-state="open"]';
/** A body the workspace (or another panel) keeps mounted but hidden: nothing typed there is the user's on screen. */
const HIDDEN_BODY = '[role="tabpanel"].hidden, [hidden]';

/**
 * Whether the window owns a create chord's key (primary+T, primary+Shift+T): the app window has the keyboard and
 * nothing else does. That is the page itself (nothing focused: the last tab closed, a dialog or menu gave the
 * keyboard back), any panel's own root (a click on an offline card or the empty strip's text focuses the panel host
 * root, outside the workspace's element), a control in any panel, and the workspace itself. It is NOT: a key typed
 * in a text field (except this workspace's agent composer and terminals, which take the chords as they always
 * did), an open dialog or menu, the All projects area, or a hidden body. `workspace` is this workspace's root element
 * (its agent bodies and terminals are inside it; the strip in the group header holds neither). Inside a terminal the backend still owns primary+T (the caller
 * leaves it to `isTerminalKeyboardTarget`).
 */
export function windowOwnsCreateChord(target: EventTarget | null, workspace: Element): boolean {
  if (isModalDialogOpen() || document.querySelector(OPEN_MENU) !== null) return false;
  if (target === document || target === document.documentElement || target === document.body) return true;
  if (!(target instanceof Element)) return false;
  if (target instanceof HTMLInputElement) return false;
  if (target.closest(MENU) || target.closest(HIDDEN_BODY) || isInGlobalArea(target)) return false;
  if (target.closest(TEXT_ENTRY)) {
    // The agent composer and a terminal's input are text fields, and the chords have always worked from this
    // workspace's agent bodies and terminals. Another panel's (the Run panel's terminal) keeps its keys.
    if (!(workspace.contains(target) && target.closest('[data-agent-body], .ac-term'))) return false;
  }
  return true;
}
