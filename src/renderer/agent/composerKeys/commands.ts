/**
 * The editing commands of the message box (docs/design/ui-pane-keybindings.md "Line and word semantics"), as pure
 * functions from the text and its selection to an edit. A line is a LOGICAL line: it ends at a line break the user
 * typed, not where the text wraps. Nothing here touches the DOM; the edit seam (`editSeam.ts`) applies the result so
 * it is an ordinary step in the box's own undo history.
 */

export interface TextState {
  text: string;
  /** Selection start and end (equal: a caret). */
  start: number;
  end: number;
}

/** Replace `[from, to)` with `insert`. */
export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

export interface CommandResult {
  /** The edit to apply, or none (a caret move). */
  edit?: TextEdit;
  /** Where the caret goes afterwards (in the text after the edit). */
  caret: number;
  /** The text the command cut, for the kill ring, and which way it was cut (consecutive kills join that way). */
  kill?: { text: string; direction: 'forward' | 'backward' };
}

const isHigh = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLow = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** One character back from `i` (a surrogate pair is one character). */
export function prevChar(text: string, i: number): number {
  if (i <= 0) return 0;
  return i >= 2 && isLow(text.charCodeAt(i - 1)) && isHigh(text.charCodeAt(i - 2)) ? i - 2 : i - 1;
}

/** One character forward from `i`. */
export function nextChar(text: string, i: number): number {
  if (i >= text.length) return text.length;
  return i + 1 < text.length && isHigh(text.charCodeAt(i)) && isLow(text.charCodeAt(i + 1))
    ? i + 2
    : i + 1;
}

export function lineStartOf(text: string, i: number): number {
  return text.lastIndexOf('\n', i - 1) + 1;
}

export function lineEndOf(text: string, i: number): number {
  const at = text.indexOf('\n', i);
  return at === -1 ? text.length : at;
}

export const onFirstLine = (text: string, i: number): boolean =>
  text.lastIndexOf('\n', i - 1) === -1;
export const onLastLine = (text: string, i: number): boolean => text.indexOf('\n', i) === -1;

/** A letter or a digit (readline's word for `M-b`, `M-f`, `M-d`, `M-Backspace`). */
const isWordChar = (ch: string): boolean => /[\p{L}\p{N}]/u.test(ch);
const isSpace = (ch: string): boolean => /\s/.test(ch);

/** The start of the word before `i`: back over what is not a word, then over the word. */
export function wordStartBefore(text: string, i: number): number {
  let at = i;
  while (at > 0 && !isWordChar(text.slice(prevChar(text, at), at))) at = prevChar(text, at);
  while (at > 0 && isWordChar(text.slice(prevChar(text, at), at))) at = prevChar(text, at);
  return at;
}

/** The end of the word after `i`: forward over what is not a word, then over the word. */
export function wordEndAfter(text: string, i: number): number {
  let at = i;
  while (at < text.length && !isWordChar(text.slice(at, nextChar(text, at))))
    at = nextChar(text, at);
  while (at < text.length && isWordChar(text.slice(at, nextChar(text, at))))
    at = nextChar(text, at);
  return at;
}

/** Back to the previous whitespace (readline's `unix-word-rubout`): over spaces, then over everything else. */
export function spaceStartBefore(text: string, i: number): number {
  let at = i;
  while (at > 0 && isSpace(text[at - 1]!)) at -= 1;
  while (at > 0 && !isSpace(text[at - 1]!)) at -= 1;
  return at;
}

const moveTo = (caret: number): CommandResult => ({ caret });

function cut(
  text: string,
  from: number,
  to: number,
  direction: 'forward' | 'backward',
): CommandResult | null {
  if (from >= to) return null;
  return {
    edit: { from, to, insert: '' },
    caret: from,
    kill: { text: text.slice(from, to), direction },
  };
}

function remove(from: number, to: number): CommandResult | null {
  if (from >= to) return null;
  return { edit: { from, to, insert: '' }, caret: from };
}

const hasSelection = (s: TextState): boolean => s.start !== s.end;

export const lineStart = (s: TextState): CommandResult => moveTo(lineStartOf(s.text, s.start));
export const lineEnd = (s: TextState): CommandResult => moveTo(lineEndOf(s.text, s.end));
export const charBack = (s: TextState): CommandResult =>
  moveTo(hasSelection(s) ? s.start : prevChar(s.text, s.start));
export const charForward = (s: TextState): CommandResult =>
  moveTo(hasSelection(s) ? s.end : nextChar(s.text, s.end));
export const wordBack = (s: TextState): CommandResult => moveTo(wordStartBefore(s.text, s.start));
export const wordForward = (s: TextState): CommandResult => moveTo(wordEndAfter(s.text, s.end));

/**
 * `C-k`: cut to the end of the line; at the end of a line, the line break (so repeated presses join and clear lines).
 * With a selection, the selection. Null: nothing to cut.
 */
export function killLineEnd(s: TextState): CommandResult | null {
  if (hasSelection(s)) return cut(s.text, s.start, s.end, 'forward');
  const end = lineEndOf(s.text, s.start);
  return cut(s.text, s.start, end === s.start ? Math.min(s.text.length, end + 1) : end, 'forward');
}

/** `C-u`: cut to the start of the line; at the start of a line, the line break before it. */
export function killLineStart(s: TextState): CommandResult | null {
  if (hasSelection(s)) return cut(s.text, s.start, s.end, 'backward');
  const start = lineStartOf(s.text, s.start);
  return cut(s.text, start === s.start ? Math.max(0, start - 1) : start, s.start, 'backward');
}

/** `C-w`: cut back to the previous whitespace (a path goes in one press). With a selection, the selection. */
export function killWordBackToSpace(s: TextState): CommandResult | null {
  if (hasSelection(s)) return cut(s.text, s.start, s.end, 'backward');
  return cut(s.text, spaceStartBefore(s.text, s.start), s.start, 'backward');
}

/** `M-Backspace`: cut back one word of letters and digits. */
export function killWordBack(s: TextState): CommandResult | null {
  if (hasSelection(s)) return cut(s.text, s.start, s.end, 'backward');
  return cut(s.text, wordStartBefore(s.text, s.start), s.start, 'backward');
}

/** `M-d`: cut forward one word. */
export function killWordForward(s: TextState): CommandResult | null {
  if (hasSelection(s)) return cut(s.text, s.start, s.end, 'forward');
  return cut(s.text, s.end, wordEndAfter(s.text, s.end), 'forward');
}

/** `C-d`: delete the character after the caret (the selection, when there is one). Nothing on an empty box. */
export function deleteChar(s: TextState): CommandResult | null {
  if (hasSelection(s)) return remove(s.start, s.end);
  return remove(s.start, nextChar(s.text, s.start));
}

/** `C-h`: delete the character before the caret (the selection, when there is one). */
export function deleteBack(s: TextState): CommandResult | null {
  if (hasSelection(s)) return remove(s.start, s.end);
  return remove(prevChar(s.text, s.start), s.start);
}

/**
 * `C-t`: swap the character before the caret with the one after it and move past both; at the end of a line, swap
 * the two before the caret. Nothing at the start of the text or with fewer than two characters.
 */
export function transpose(s: TextState): CommandResult | null {
  if (hasSelection(s)) return null;
  const { text } = s;
  let at = s.start;
  if (at === 0) return null;
  if (at >= text.length || text[at] === '\n') at = prevChar(text, at);
  const before = prevChar(text, at);
  if (before === at || at >= text.length) return null;
  const after = nextChar(text, at);
  const a = text.slice(before, at);
  const b = text.slice(at, after);
  return { edit: { from: before, to: after, insert: b + a }, caret: after };
}

/** Insert `insert` over the selection (a yank, a line break). */
export function insertText(s: TextState, insert: string): CommandResult {
  return { edit: { from: s.start, to: s.end, insert }, caret: s.start + insert.length };
}

/**
 * Where `C-p` / `C-n` take the caret off macOS (where the platform has no such move): the same column of the logical
 * line above or below, or null at the first or last line.
 */
export function lineMove(s: TextState, direction: -1 | 1): number | null {
  const { text } = s;
  const caret = direction < 0 ? s.start : s.end;
  const start = lineStartOf(text, caret);
  const column = caret - start;
  if (direction < 0) {
    if (start === 0) return null;
    const prevStart = lineStartOf(text, start - 1);
    return Math.min(prevStart + column, start - 1);
  }
  const end = lineEndOf(text, caret);
  if (end >= text.length) return null;
  const nextStart = end + 1;
  return Math.min(nextStart + column, lineEndOf(text, nextStart));
}
