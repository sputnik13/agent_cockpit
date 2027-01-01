/**
 * The one way the line editor changes the message box (docs/design/ui-pane-keybindings.md "Undo"): select the range,
 * then let the browser replace it (`insertText` / `delete`), so each edit is an ordinary step of the box's own undo
 * history and fires the same `input` event typing does (React's `onChange` sets the draft). Where the browser cannot
 * (no `execCommand`, as in jsdom), the range is replaced directly and an `input` event dispatched: the draft still
 * follows, without an undo step.
 *
 * Nothing here sets React state: the box's own `input` event does, through React's `onChange`.
 */
import type { TextEdit } from './commands';

type ExecCommand = (command: string, showUi?: boolean, value?: string) => boolean;

function exec(command: string, value?: string): boolean {
  const run = (document as unknown as { execCommand?: ExecCommand }).execCommand;
  if (typeof run !== 'function') return false;
  try {
    return run.call(document, command, false, value);
  } catch {
    return false;
  }
}

/** Replace `edit`'s range in `el`, then put the caret at `caret` (an offset in the text after the edit). */
export function applyEdit(el: HTMLTextAreaElement, edit: TextEdit, caret: number): void {
  const { from, to, insert } = edit;
  if (from === to && insert.length === 0) {
    el.setSelectionRange(caret, caret);
    return;
  }
  if (document.activeElement !== el) el.focus();
  el.setSelectionRange(from, to);
  // An empty range must never reach `delete`: it would delete the character before the caret.
  const done = insert.length > 0 ? exec('insertText', insert) : exec('delete');
  if (!done || el.value.slice(from, from + insert.length) !== insert) {
    el.setRangeText(insert, from, to, 'end');
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
  el.setSelectionRange(caret, caret);
}

/** Replace the whole text (a recalled message, the draft set aside, a search result). */
export function replaceAll(
  el: HTMLTextAreaElement,
  text: string,
  caret: number = text.length,
): void {
  if (el.value === text) {
    el.setSelectionRange(caret, caret);
    return;
  }
  applyEdit(el, { from: 0, to: el.value.length, insert: text }, caret);
}

/** The box's own undo (the browser's history of its edits). False when the browser has none to offer. */
export function undo(el: HTMLTextAreaElement): boolean {
  if (document.activeElement !== el) el.focus();
  return exec('undo');
}
