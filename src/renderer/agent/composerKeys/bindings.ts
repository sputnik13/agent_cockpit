/**
 * The one definition of which key does what in an agent pane's message box (docs/design/ui-pane-keybindings.md "Key
 * table"): per platform, per place (the message box, the search field), and which keys are claimed by default. The
 * line editor, the claims predicate the window-level handlers ask (`composerClaims`), the cheat sheet and the conflict
 * matrix test all read this table. Pure: no DOM, no store.
 *
 * This module imports nothing from the terminal or multiplexer modules and holds no Byobu state: the keys act only on
 * events whose target is a message box or its search field, so they cannot change what a terminal pane receives.
 */

export type ComposerKeySetId = 'readline' | 'system';

export type ComposerCommand =
  // Moving
  | 'line-start'
  | 'line-end'
  | 'char-back'
  | 'char-forward'
  | 'word-back'
  | 'word-forward'
  | 'history-up'
  | 'history-down'
  | 'line-prev'
  | 'line-next'
  // Deleting, killing and yanking
  | 'kill-line-end'
  | 'kill-line-start'
  | 'kill-word-back-ws'
  | 'kill-word-back'
  | 'kill-word-forward'
  | 'delete-char'
  | 'delete-back'
  | 'transpose'
  | 'yank'
  | 'yank-pop'
  | 'undo'
  | 'newline'
  // History and search
  | 'search'
  | 'search-older'
  | 'search-newer'
  | 'search-accept'
  | 'search-accept-send'
  | 'search-cancel'
  | 'search-start'
  | 'search-end'
  // Flow
  | 'latest'
  | 'page-up'
  | 'page-down'
  | 'cheat-sheet';

/** A key as the platform names it. A letter is matched lower case by the character it produces. */
export interface Chord {
  key: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
  /** Command on macOS (only the cheat sheet's Command+/ and the search's primary+Enter). */
  meta?: boolean;
}

export type ComposerDomain = 'box' | 'search';
export type KeyGroup = 'move' | 'edit' | 'history' | 'flow';

export interface Binding {
  command: ComposerCommand;
  domain: ComposerDomain;
  group: KeyGroup;
  /** What the cheat sheet calls it. */
  label: string;
  /** The keys on macOS and elsewhere (empty: not offered on that platform in this release). */
  chords: { mac: Chord[]; other: Chord[] };
  /** Claimed by default on the platform. Off: listed in the cheat sheet as off, with why. */
  on: { mac: boolean; other: boolean };
  offWhy?: { mac?: string; other?: string };
}

const c = (key: string, more: Omit<Chord, 'key'> = {}): Chord => ({ key, ...more });
const ctrl = (key: string, more: Omit<Chord, 'key' | 'ctrl'> = {}): Chord => ({
  key,
  ctrl: true,
  ...more,
});
const alt = (key: string): Chord => ({ key, alt: true });
const both = (chords: Chord[]): { mac: Chord[]; other: Chord[] } => ({
  mac: chords,
  other: chords,
});
const ON = { mac: true, other: true };

/**
 * The table. Off macOS three keys stay what they were: Control+A selects all and Control+T opens a terminal tab (the
 * design record's defaults), and Control+W closes the agent tab (shipped behaviour: the workspace's close-tab key in
 * an agent body, `TerminalWorkspace.tsx` `closeAgentTabKey`, which the design record's table predates).
 */
export const BINDINGS: readonly Binding[] = [
  // ---- Moving
  {
    command: 'line-start',
    domain: 'box',
    group: 'move',
    label: 'Start of line',
    chords: both([ctrl('a')]),
    on: { mac: true, other: false },
    offWhy: { other: 'Select All on this platform; Home goes to the start of the line' },
  },
  {
    command: 'line-end',
    domain: 'box',
    group: 'move',
    label: 'End of line',
    chords: both([ctrl('e')]),
    on: ON,
  },
  {
    command: 'char-back',
    domain: 'box',
    group: 'move',
    label: 'Back one character',
    chords: both([ctrl('b')]),
    on: ON,
  },
  {
    command: 'char-forward',
    domain: 'box',
    group: 'move',
    label: 'Forward one character',
    chords: both([ctrl('f')]),
    on: ON,
  },
  {
    command: 'word-back',
    domain: 'box',
    group: 'move',
    label: 'Back one word',
    // macOS: Option+Left, the platform's own (not claimed); Option+B types a character.
    chords: { mac: [], other: [alt('b')] },
    on: ON,
  },
  {
    command: 'word-forward',
    domain: 'box',
    group: 'move',
    label: 'Forward one word',
    chords: { mac: [], other: [alt('f')] },
    on: ON,
  },
  {
    command: 'history-up',
    domain: 'box',
    group: 'move',
    label: 'Up a line; at the top, the previous sent message',
    chords: both([c('ArrowUp')]),
    on: ON,
  },
  {
    command: 'history-down',
    domain: 'box',
    group: 'move',
    label: 'Down a line; at the bottom, the next sent message or the draft set aside',
    chords: both([c('ArrowDown')]),
    on: ON,
  },
  {
    command: 'line-prev',
    domain: 'box',
    group: 'move',
    label: 'Up a line, then the previous sent message',
    chords: both([ctrl('p')]),
    on: ON,
  },
  {
    command: 'line-next',
    domain: 'box',
    group: 'move',
    label: 'Down a line, then the next sent message',
    chords: both([ctrl('n')]),
    on: ON,
  },
  // ---- Deleting, killing and yanking
  {
    command: 'kill-line-end',
    domain: 'box',
    group: 'edit',
    label: 'Cut to the end of the line (at the end: the line break)',
    chords: both([ctrl('k')]),
    on: ON,
  },
  {
    command: 'kill-line-start',
    domain: 'box',
    group: 'edit',
    label: 'Cut to the start of the line (at the start: the line break)',
    chords: both([ctrl('u')]),
    on: ON,
  },
  {
    command: 'kill-word-back-ws',
    domain: 'box',
    group: 'edit',
    label: 'Cut back to the previous space',
    chords: both([ctrl('w')]),
    on: { mac: true, other: false },
    offWhy: { other: 'Closes the agent tab on this platform' },
  },
  {
    command: 'kill-word-back',
    domain: 'box',
    group: 'edit',
    label: 'Cut back one word',
    chords: both([c('Backspace', { alt: true })]),
    on: ON,
  },
  {
    command: 'kill-word-forward',
    domain: 'box',
    group: 'edit',
    label: 'Cut forward one word',
    chords: { mac: [c('Delete', { alt: true })], other: [alt('d')] },
    on: ON,
  },
  {
    command: 'delete-char',
    domain: 'box',
    group: 'edit',
    label: 'Delete the character after the caret',
    chords: both([ctrl('d')]),
    on: ON,
  },
  {
    command: 'delete-back',
    domain: 'box',
    group: 'edit',
    label: 'Delete the character before the caret',
    chords: both([ctrl('h')]),
    on: ON,
  },
  {
    command: 'transpose',
    domain: 'box',
    group: 'edit',
    label: 'Swap the two characters at the caret',
    chords: both([ctrl('t')]),
    on: { mac: true, other: false },
    offWhy: { other: 'Opens a terminal tab on this platform' },
  },
  {
    command: 'yank',
    domain: 'box',
    group: 'edit',
    label: 'Paste the last cut text',
    chords: both([ctrl('y')]),
    on: ON,
  },
  {
    command: 'yank-pop',
    domain: 'box',
    group: 'edit',
    label: 'Right after a paste: the cut text before it',
    // macOS: Option+Y types a character (Option as Meta is not offered yet).
    chords: { mac: [], other: [alt('y')] },
    on: ON,
  },
  {
    command: 'undo',
    domain: 'box',
    group: 'edit',
    label: 'Undo',
    chords: both([ctrl('/'), ctrl('_')]),
    on: ON,
  },
  {
    command: 'newline',
    domain: 'box',
    group: 'edit',
    label: 'New line',
    chords: both([ctrl('j')]),
    on: ON,
  },
  // ---- History and search
  {
    command: 'search',
    domain: 'box',
    group: 'history',
    label: 'Search sent messages',
    chords: both([ctrl('r')]),
    on: ON,
  },
  {
    command: 'search-older',
    domain: 'search',
    group: 'history',
    label: 'In the search: an older match',
    chords: both([ctrl('r'), c('ArrowUp')]),
    on: ON,
  },
  {
    command: 'search-newer',
    domain: 'search',
    group: 'history',
    label: 'In the search: a newer match',
    chords: both([ctrl('s'), c('ArrowDown')]),
    on: ON,
  },
  {
    command: 'search-accept',
    domain: 'search',
    group: 'history',
    label: 'In the search: put the match in the message box (not sent)',
    chords: both([c('Enter'), ctrl('j'), c('Tab')]),
    on: ON,
  },
  {
    command: 'search-accept-send',
    domain: 'search',
    group: 'history',
    label: 'In the search: use the match and send it',
    chords: { mac: [c('Enter', { meta: true })], other: [ctrl('Enter')] },
    on: ON,
  },
  {
    command: 'search-cancel',
    domain: 'search',
    group: 'history',
    label: 'In the search: cancel, the draft as it was',
    chords: both([c('Escape'), ctrl('g')]),
    on: ON,
  },
  {
    // The same key as in the box, so a window chord on it (the Edit view off macOS) stands down here too.
    command: 'search-end',
    domain: 'search',
    group: 'history',
    label: 'In the search: end of the search text',
    chords: both([ctrl('e')]),
    on: ON,
  },
  {
    command: 'search-start',
    domain: 'search',
    group: 'history',
    label: 'In the search: start of the search text',
    chords: both([ctrl('a')]),
    on: { mac: true, other: false },
    offWhy: { other: 'Select All on this platform; Home goes to the start' },
  },
  // ---- Flow
  {
    command: 'latest',
    domain: 'box',
    group: 'flow',
    label: 'Jump to the latest output',
    chords: both([ctrl('l')]),
    on: ON,
  },
  {
    command: 'page-up',
    domain: 'box',
    group: 'flow',
    label: 'Scroll the conversation up a page',
    chords: both([c('PageUp', { shift: true })]),
    on: ON,
  },
  {
    command: 'page-down',
    domain: 'box',
    group: 'flow',
    label: 'Scroll the conversation down a page',
    chords: both([c('PageDown', { shift: true })]),
    on: ON,
  },
  {
    command: 'cheat-sheet',
    domain: 'box',
    group: 'flow',
    label: 'These keys',
    chords: { mac: [c('F1'), c('/', { meta: true })], other: [c('F1')] },
    on: ON,
  },
];

/** A key the composer never claims: an input method composing, a dead key, AltGr, or Control and Alt together. */
export interface KeyLike {
  key: string;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  getModifierState?: (key: string) => boolean;
}

function isLetter(key: string): boolean {
  return key.length === 1 && key.toLowerCase() !== key.toUpperCase();
}

/** Whether `e` is `chord`. A symbol (`/`, `_`) is matched by the character, whatever Shift it took on the layout. */
export function chordMatches(chord: Chord, e: KeyLike): boolean {
  if (e.ctrlKey !== !!chord.ctrl || e.altKey !== !!chord.alt || e.metaKey !== !!chord.meta)
    return false;
  if (chord.key.length === 1) {
    if (isLetter(chord.key)) return !e.shiftKey && e.key.toLowerCase() === chord.key;
    return e.key === chord.key;
  }
  return e.shiftKey === !!chord.shift && e.key === chord.key;
}

/** Never claimed, whatever the table says (KB-3): composition, dead keys, AltGr, Control with Alt. */
export function isUnclaimable(e: KeyLike): boolean {
  if (e.isComposing || e.key === 'Process' || e.key === 'Dead' || e.key === 'Unidentified')
    return true;
  if (e.ctrlKey && e.altKey) return true;
  return e.getModifierState?.('AltGraph') === true;
}

export interface ResolveContext {
  mac: boolean;
  keySet: ComposerKeySetId;
  domain: ComposerDomain;
}

/** The bindings of a place on a platform that are claimed. */
export function activeBindings(ctx: Omit<ResolveContext, 'keySet'>): Binding[] {
  return BINDINGS.filter((b) => b.domain === ctx.domain && (ctx.mac ? b.on.mac : b.on.other));
}

/** The command `e` runs in the message box or its search field, or null: the key is left to the platform. */
export function resolveKey(e: KeyLike, ctx: ResolveContext): ComposerCommand | null {
  if (ctx.keySet !== 'readline' || isUnclaimable(e)) return null;
  for (const b of activeBindings(ctx)) {
    const chords = ctx.mac ? b.chords.mac : b.chords.other;
    if (chords.some((ch) => chordMatches(ch, e))) return b.command;
  }
  return null;
}

const NAMED: Record<string, { mac: string; other: string }> = {
  ArrowUp: { mac: '↑', other: 'Up' },
  ArrowDown: { mac: '↓', other: 'Down' },
  Backspace: { mac: '⌫', other: 'Backspace' },
  Delete: { mac: '⌦', other: 'Delete' },
  PageUp: { mac: 'PageUp', other: 'PageUp' },
  PageDown: { mac: 'PageDown', other: 'PageDown' },
  Enter: { mac: 'Return', other: 'Enter' },
  Escape: { mac: 'Esc', other: 'Esc' },
  Tab: { mac: 'Tab', other: 'Tab' },
};

/** A chord in this platform's notation: ⌃K, ⌥⌫, ⌘/ on macOS; Ctrl+K, Alt+Backspace elsewhere. */
export function chordLabel(chord: Chord, mac: boolean): string {
  const named = NAMED[chord.key];
  const key = named
    ? mac
      ? named.mac
      : named.other
    : chord.key.length === 1
      ? chord.key.toUpperCase()
      : chord.key;
  if (mac)
    return `${chord.ctrl ? '⌃' : ''}${chord.alt ? '⌥' : ''}${chord.shift ? '⇧' : ''}${chord.meta ? '⌘' : ''}${key}`;
  return [
    chord.ctrl ? 'Ctrl' : null,
    chord.alt ? 'Alt' : null,
    chord.shift ? 'Shift' : null,
    chord.meta ? 'Meta' : null,
    key,
  ]
    .filter(Boolean)
    .join('+');
}
