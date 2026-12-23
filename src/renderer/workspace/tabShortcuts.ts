/**
 * Keyboard shortcuts that create a tab in the unified workspace
 * (docs/design/unified-tabs.md "Launch and consent"; checked against the
 * app's keymap: project tabs own primary+1..9, primary+, primary+E/R/F primary+Shift+L;
 * the terminal scope owns primary+D / primary+Shift+D / primary+W / primary+Shift+Z,
 * primary+Alt+arrows, primary+Shift+[ ]). "primary" is Cmd on macOS and Ctrl elsewhere.
 *
 * - New terminal tab: primary+T (already the terminal scope's new-tab key; now it opens
 *   the tab in the launching tab's directory, and also works from an agent body).
 * - New agent tab: primary+Shift+T opens a Claude session, primary+Shift+X a Codex session
 *   (no other registered key uses X).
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
 * - New window (kind, host, directory; step 4 P4.5): primary+Shift+O, handled by the unified workspace while focus is
 *   in it (a terminal or agent body, the strip). Checked against the same keymap and the main-process menu: no other
 *   registered key uses O.
 * - Show or hide the All projects area: primary+Shift+G (a window-level handler in AppShell, like the inbox;
 *   docs/design/ui-global-area.md). No other registered key or main-process menu accelerator uses G.
 * - Go to a project or window by typing (step 4 P4.6): primary+Shift+P (a window-level handler in AppShell, like the
 *   inbox). Checked against the same keymap and the main-process menu: no other registered key or accelerator uses P
 *   with primary+Shift (the byobu prefix's P and tmux control mode's prefixed P are matched after Ctrl+A, without
 *   primary or Shift).
 */
import type { HarnessId } from '@shared/agent/types';

export type TabShortcutAction = 'new-terminal' | 'new-agent' | 'new-codex';

/**
 * The new-session shortcut of each harness that has one. A harness absent here (Pi, and any id added to
 * `HARNESS_IDS` later) still gets its "New <harness> session" entries, only with no chord.
 */
export const HARNESS_TAB_SHORTCUTS: Partial<Record<HarnessId, Exclude<TabShortcutAction, 'new-terminal'>>> = {
  claude: 'new-agent',
  codex: 'new-codex',
};

/** The harness a new-session shortcut starts (the inverse of `HARNESS_TAB_SHORTCUTS`). */
export function harnessOfShortcut(action: Exclude<TabShortcutAction, 'new-terminal'>): HarnessId | null {
  const entry = Object.entries(HARNESS_TAB_SHORTCUTS).find(([, a]) => a === action);
  return entry ? (entry[0] as HarnessId) : null;
}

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
  if (key === 'x') return e.shiftKey ? 'new-codex' : null;
  if (key !== 't') return null;
  return e.shiftKey ? 'new-agent' : 'new-terminal';
}

/** Menu hint text. */
export function shortcutLabel(action: TabShortcutAction, isMac: boolean): string {
  if (action === 'new-terminal') return isMac ? '⌘T' : 'Ctrl+T';
  const letter = action === 'new-codex' ? 'X' : 'T';
  return isMac ? `⇧⌘${letter}` : `Ctrl+Shift+${letter}`;
}

/** `aria-keyshortcuts` value. */
export function ariaShortcut(action: TabShortcutAction, isMac: boolean): string {
  const mod = isMac ? 'Meta' : 'Control';
  if (action === 'new-terminal') return `${mod}+T`;
  return `${mod}+Shift+${action === 'new-codex' ? 'X' : 'T'}`;
}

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

/** primary+Shift+O: the New window dialog (step 4, P4.5). Ignores key repeat. */
export function matchNewWindowShortcut(e: KeyLike, isMac: boolean): boolean {
  const primary = isMac ? e.metaKey : e.ctrlKey;
  const other = isMac ? e.ctrlKey : e.metaKey;
  if (!primary || other || e.altKey || !e.shiftKey || e.repeat) return false;
  return e.key.toLowerCase() === 'o';
}

export const newWindowShortcutLabel = (isMac: boolean): string => (isMac ? '⇧⌘O' : 'Ctrl+Shift+O');
export const newWindowAriaShortcut = (isMac: boolean): string => (isMac ? 'Meta+Shift+O' : 'Control+Shift+O');

/** primary+Shift+P: Go to (a project or window by typing; step 4, P4.6). Ignores key repeat. */
export function matchGoToShortcut(e: KeyLike, isMac: boolean): boolean {
  const primary = isMac ? e.metaKey : e.ctrlKey;
  const other = isMac ? e.ctrlKey : e.metaKey;
  if (!primary || other || e.altKey || !e.shiftKey || e.repeat) return false;
  return e.key.toLowerCase() === 'p';
}

export const goToShortcutLabel = (isMac: boolean): string => (isMac ? '⇧⌘P' : 'Ctrl+Shift+P');
export const goToAriaShortcut = (isMac: boolean): string => (isMac ? 'Meta+Shift+P' : 'Control+Shift+P');
