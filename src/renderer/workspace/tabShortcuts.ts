/**
 * Keyboard shortcuts that create a tab in the unified workspace
 * (docs/design/unified-tabs.md "Launch and consent"; checked against the
 * app's keymap: project tabs own primary+1..9, primary+, primary+E/R/F primary+Shift+L;
 * the terminal scope owns primary+D / primary+Shift+D / primary+W / primary+Shift+Z,
 * primary+Alt+arrows, primary+Shift+[ ]). "primary" is Cmd on macOS and Ctrl elsewhere.
 *
 * - New terminal tab: primary+T (the terminal scope's new-tab key; it opens the tab at once on the active
 *   tab's host, in the active tab's folder, and also works from an agent body).
 * - New agent: primary+Shift+T opens the New agent dialog (harness, host, folder, session, model, approval,
 *   effort), with every field defaulted, so Enter starts. There is no chord per harness: in the dialog
 *   Alt+1..5 choose the harness (matched by the physical digit key, since Option+digit types a symbol on macOS;
 *   in a text field, a layout's Option+digit that types a plain character such as `@` stays the field's).
 * - Ask an agent about the selected terminal text: primary+Shift+K, claimed only by a terminal that has a
 *   selection (without one the chord passes through to the program). No other registered key uses K.
 * - Jump to the next agent tab that needs you: primary+Shift+J (a window-level handler in
 *   AppShell, so it works from any panel). Checked against the same keymap: no other
 *   registered key uses J; primary+J alone is avoided because Ctrl+J is a shell's newline off
 *   macOS, and primary+Shift+<letter> chords are already claimed inside the terminal scope
 *   (primary+Shift+D / Z / T), so the precedent for claiming one there exists.
 * - Open or close an agent pane's Subagents area: primary+Shift+B, claimed only while focus is inside
 *   an agent body (the pane's own handler; docs/design/ui-subagents-area.md). No other registered key
 *   uses B.
 * - Open or close the attention inbox: primary+Shift+A (a window-level handler in AppShell, like the jump).
 *   No other registered key uses A with Shift (byobu's Ctrl+A prefix is matched without Shift).
 * - Show or hide the All projects area: primary+Shift+G (a window-level handler in AppShell, like the inbox;
 *   docs/design/ui-global-area.md). No other registered key or main-process menu accelerator uses G.
 * - Go to a project or window by typing: primary+Shift+P (a window-level handler in AppShell, like the
 *   inbox). Checked against the same keymap and the main-process menu: no other registered key or accelerator uses P
 *   with primary+Shift (the byobu prefix's P is matched after Ctrl+A, without primary or Shift).
 */
import { HARNESS_IDS, type HarnessId } from '@shared/agent/types';

/** `new-terminal`: a terminal here, at once. `new-agent`: the New agent dialog. */
export type TabShortcutAction = 'new-terminal' | 'new-agent';

interface KeyLike {
  key: string;
  code?: string;
  /** A held key: it creates one tab, not one per repeat. */
  repeat?: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export const isMacPlatform = (): boolean =>
  typeof navigator !== 'undefined' && navigator.platform.toUpperCase().includes('MAC');

export function matchTabShortcut(e: KeyLike, isMac: boolean): TabShortcutAction | null {
  const primary = isMac ? e.metaKey : e.ctrlKey;
  const other = isMac ? e.ctrlKey : e.metaKey;
  if (!primary || other || e.altKey) return null;
  // By the produced character, like the backends' handlers: a physical-key (`code`) match would fire on
  // the key that types a different letter on Dvorak and similar layouts.
  if (e.repeat) return null;
  const key = e.key.toLowerCase();
  if (key !== 't') return null;
  return e.shiftKey ? 'new-agent' : 'new-terminal';
}

/** Menu hint text. */
export function shortcutLabel(action: TabShortcutAction, isMac: boolean): string {
  if (action === 'new-terminal') return isMac ? '⌘T' : 'Ctrl+T';
  return isMac ? '⇧⌘T' : 'Ctrl+Shift+T';
}

/** `aria-keyshortcuts` value. */
export function ariaShortcut(action: TabShortcutAction, isMac: boolean): string {
  const mod = isMac ? 'Meta' : 'Control';
  if (action === 'new-terminal') return `${mod}+T`;
  return `${mod}+Shift+T`;
}

/**
 * Alt+1..5 in the New agent dialog: the harness at that position of `HARNESS_IDS`. Matched by the physical digit
 * key (`code`): with Option held, macOS types a symbol, so the produced character is not the digit. No other
 * modifier, no repeat.
 */
export function harnessOfAltDigit(e: KeyLike): HarnessId | null {
  if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey || e.repeat) return null;
  const digit = /^Digit([1-9])$/.exec(e.code ?? '')?.[1];
  return digit ? (HARNESS_IDS[Number(digit) - 1] ?? null) : null;
}

/**
 * Whether the key of an Alt+digit would type a plain character into a text field. Some macOS layouts put a
 * character a path can need on Option and a digit (`@`, `#`, `|`): in a text field that key is the field's, and
 * the dialog takes only one that types another symbol or nothing (the digit itself, off macOS).
 */
export function altDigitTypesPlainText(e: KeyLike): boolean {
  return e.key.length === 1 && e.key >= '!' && e.key <= '~' && !(e.key >= '0' && e.key <= '9');
}

/** The hint of a harness's Alt+digit in the dialog ("⌥1", "Alt+1"). */
export const altDigitLabel = (index: number, isMac: boolean): string => (isMac ? `⌥${index + 1}` : `Alt+${index + 1}`);

/** primary+Shift+J: jump to the next agent tab that needs the user. Ignores key repeat. */
export function matchJumpShortcut(e: KeyLike, isMac: boolean): boolean {
  const primary = isMac ? e.metaKey : e.ctrlKey;
  const other = isMac ? e.ctrlKey : e.metaKey;
  if (!primary || other || e.altKey || !e.shiftKey || e.repeat) return false;
  // By the produced character, like the other tab shortcuts.
  return e.key.toLowerCase() === 'j';
}

export const jumpShortcutLabel = (isMac: boolean): string => (isMac ? '⇧⌘J' : 'Ctrl+Shift+J');
export const jumpAriaShortcut = (isMac: boolean): string => (isMac ? 'Meta+Shift+J' : 'Control+Shift+J');

/** primary+Shift+A: open or close the attention inbox. Ignores key repeat. */
export function matchInboxShortcut(e: KeyLike, isMac: boolean): boolean {
  const primary = isMac ? e.metaKey : e.ctrlKey;
  const other = isMac ? e.ctrlKey : e.metaKey;
  if (!primary || other || e.altKey || !e.shiftKey || e.repeat) return false;
  return e.key.toLowerCase() === 'a';
}

export const inboxShortcutLabel = (isMac: boolean): string => (isMac ? '⇧⌘A' : 'Ctrl+Shift+A');
export const inboxAriaShortcut = (isMac: boolean): string => (isMac ? 'Meta+Shift+A' : 'Control+Shift+A');

/** primary+Shift+G: show the All projects area and move the keyboard into it, or hide it. Ignores key repeat. */
export function matchGlobalAreaShortcut(e: KeyLike, isMac: boolean): boolean {
  const primary = isMac ? e.metaKey : e.ctrlKey;
  const other = isMac ? e.ctrlKey : e.metaKey;
  if (!primary || other || e.altKey || !e.shiftKey || e.repeat) return false;
  return e.key.toLowerCase() === 'g';
}

export const globalAreaShortcutLabel = (isMac: boolean): string => (isMac ? '⇧⌘G' : 'Ctrl+Shift+G');
export const globalAreaAriaShortcut = (isMac: boolean): string => (isMac ? 'Meta+Shift+G' : 'Control+Shift+G');

/** primary+Shift+K: hand the terminal's selection to an agent. Ignores key repeat. */
export function matchAskAgentShortcut(e: KeyLike, isMac: boolean): boolean {
  const primary = isMac ? e.metaKey : e.ctrlKey;
  const other = isMac ? e.ctrlKey : e.metaKey;
  if (!primary || other || e.altKey || !e.shiftKey || e.repeat) return false;
  return e.key.toLowerCase() === 'k';
}

export const askAgentShortcutLabel = (isMac: boolean): string => (isMac ? '⇧⌘K' : 'Ctrl+Shift+K');

/** primary+Shift+B: open or close the Subagents area of the agent pane that has focus. Ignores key repeat. */
export function matchSubagentsShortcut(e: KeyLike, isMac: boolean): boolean {
  const primary = isMac ? e.metaKey : e.ctrlKey;
  const other = isMac ? e.ctrlKey : e.metaKey;
  if (!primary || other || e.altKey || !e.shiftKey || e.repeat) return false;
  return e.key.toLowerCase() === 'b';
}

export const subagentsShortcutLabel = (isMac: boolean): string => (isMac ? '⇧⌘B' : 'Ctrl+Shift+B');
export const subagentsAriaShortcut = (isMac: boolean): string => (isMac ? 'Meta+Shift+B' : 'Control+Shift+B');

/** primary+Shift+P: Go to (a project or window by typing). Ignores key repeat. */
export function matchGoToShortcut(e: KeyLike, isMac: boolean): boolean {
  const primary = isMac ? e.metaKey : e.ctrlKey;
  const other = isMac ? e.ctrlKey : e.metaKey;
  if (!primary || other || e.altKey || !e.shiftKey || e.repeat) return false;
  return e.key.toLowerCase() === 'p';
}

export const goToShortcutLabel = (isMac: boolean): string => (isMac ? '⇧⌘P' : 'Ctrl+Shift+P');
export const goToAriaShortcut = (isMac: boolean): string => (isMac ? 'Meta+Shift+P' : 'Control+Shift+P');
