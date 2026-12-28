import { describe, expect, it } from 'vitest';
import { HARNESS_IDS } from '@shared/agent/types';
import {
  altDigitLabel,
  altDigitTypesPlainText,
  ariaShortcut,
  harnessOfAltDigit,
  matchAskAgentShortcut,
  matchJumpShortcut,
  matchSubagentsShortcut,
  matchTabShortcut,
  shortcutLabel,
  subagentsAriaShortcut,
  subagentsShortcutLabel,
} from './tabShortcuts';

const ev = (o: Partial<Parameters<typeof matchTabShortcut>[0]>) => ({
  key: 't',
  code: 'KeyT',
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  ...o,
});

describe('tab creation shortcuts', () => {
  it('maps primary+T to a new terminal and primary+Shift+T to a new agent', () => {
    expect(matchTabShortcut(ev({ metaKey: true }), true)).toBe('new-terminal');
    expect(matchTabShortcut(ev({ metaKey: true, shiftKey: true, key: 'T' }), true)).toBe('new-agent');
    expect(matchTabShortcut(ev({ ctrlKey: true }), false)).toBe('new-terminal');
    expect(matchTabShortcut(ev({ ctrlKey: true, shiftKey: true }), false)).toBe('new-agent');
  });

  it('has no chord per harness: the old Codex chord (primary+Shift+X) and New window chord (primary+Shift+O) create nothing', () => {
    expect(matchTabShortcut(ev({ metaKey: true, shiftKey: true, key: 'X', code: 'KeyX' }), true)).toBeNull();
    expect(matchTabShortcut(ev({ ctrlKey: true, shiftKey: true, key: 'X', code: 'KeyX' }), false)).toBeNull();
    expect(matchTabShortcut(ev({ metaKey: true, shiftKey: true, key: 'O', code: 'KeyO' }), true)).toBeNull();
    expect(matchTabShortcut(ev({ metaKey: true, key: 'x', code: 'KeyX' }), true)).toBeNull();
  });

  it('uses the platform primary modifier only, and no Alt', () => {
    expect(matchTabShortcut(ev({ ctrlKey: true }), true)).toBeNull(); // Ctrl+T stays with the mac shell
    expect(matchTabShortcut(ev({ metaKey: true }), false)).toBeNull();
    expect(matchTabShortcut(ev({ metaKey: true, ctrlKey: true }), true)).toBeNull();
    expect(matchTabShortcut(ev({ metaKey: true, altKey: true }), true)).toBeNull();
    expect(matchTabShortcut(ev({ metaKey: true, key: 'y', code: 'KeyY' }), true)).toBeNull();
  });

  it('does not collide with any other registered shortcut', () => {
    // The app's other primary chords (project tabs 1-9, comma, E, R, F, D, W, Z, [ ], L).
    for (const [key, code, shift] of [
      ['1', 'Digit1', false], ['9', 'Digit9', false], [',', 'Comma', false], ['e', 'KeyE', false],
      ['r', 'KeyR', false], ['f', 'KeyF', false], ['d', 'KeyD', false], ['d', 'KeyD', true],
      ['w', 'KeyW', false], ['z', 'KeyZ', true], ['[', 'BracketLeft', true], [']', 'BracketRight', true],
      ['L', 'KeyL', true],
    ] as const) {
      expect(matchTabShortcut(ev({ key, code, metaKey: true, shiftKey: shift }), true)).toBeNull();
    }
  });

  it('matches on the produced character, not the physical key (Dvorak: KeyT types "y")', () => {
    expect(matchTabShortcut(ev({ metaKey: true, key: 'y', code: 'KeyT' }), true)).toBeNull();
    expect(matchTabShortcut(ev({ metaKey: true, key: 't', code: 'KeyY' }), true)).toBe('new-terminal');
  });

  it('ignores key repeat so a held key opens one tab', () => {
    expect(matchTabShortcut(ev({ metaKey: true, repeat: true }), true)).toBeNull();
    expect(matchTabShortcut(ev({ metaKey: true, shiftKey: true, repeat: true }), true)).toBeNull();
  });

  it('labels them for the menu', () => {
    expect(shortcutLabel('new-terminal', true)).toBe('⌘T');
    expect(shortcutLabel('new-agent', true)).toBe('⇧⌘T');
    expect(shortcutLabel('new-terminal', false)).toBe('Ctrl+T');
    expect(shortcutLabel('new-agent', false)).toBe('Ctrl+Shift+T');
    expect(ariaShortcut('new-agent', true)).toBe('Meta+Shift+T');
  });
});

describe('choosing the harness in the New agent dialog (Alt+digit)', () => {
  const digit = (n: number, o: Partial<Parameters<typeof harnessOfAltDigit>[0]> = {}) =>
    // With Option held macOS types a symbol: the produced character is never the digit.
    ev({ key: '¡', code: `Digit${n}`, altKey: true, ...o });

  it('maps Alt+1..4 to the harnesses in their listed order, by the physical digit key', () => {
    expect(HARNESS_IDS.map((_, i) => harnessOfAltDigit(digit(i + 1)))).toEqual([...HARNESS_IDS]);
    expect(harnessOfAltDigit(digit(HARNESS_IDS.length + 1))).toBeNull();
    // The produced character alone is not the key (a layout where another key types "1").
    expect(harnessOfAltDigit(ev({ key: '1', code: 'KeyQ', altKey: true }))).toBeNull();
  });

  it('needs Alt alone: no other modifier, no repeat, and never the bare digit', () => {
    expect(harnessOfAltDigit(digit(1, { altKey: false }))).toBeNull();
    expect(harnessOfAltDigit(digit(1, { metaKey: true }))).toBeNull();
    expect(harnessOfAltDigit(digit(1, { ctrlKey: true }))).toBeNull();
    expect(harnessOfAltDigit(digit(1, { shiftKey: true }))).toBeNull();
    expect(harnessOfAltDigit(digit(1, { repeat: true }))).toBeNull();
  });

  it('tells a key that types a plain character (a layout`s @ # |) from one that types another symbol or nothing', () => {
    for (const key of ['@', '#', '|', '[', '~', '!']) expect(altDigitTypesPlainText(digit(2, { key }))).toBe(true);
    for (const key of ['™', '¡', '£', '2', 'Dead', ' ']) expect(altDigitTypesPlainText(digit(2, { key }))).toBe(false);
  });

  it('is labelled per platform', () => {
    expect([altDigitLabel(0, true), altDigitLabel(3, false)]).toEqual(['⌥1', 'Alt+4']);
  });
});

describe('the Subagents area shortcut', () => {
  it('is primary+Shift+B by the produced character, on neither a repeat nor another modifier', () => {
    expect(matchSubagentsShortcut(ev({ metaKey: true, shiftKey: true, key: 'B' }), true)).toBe(true);
    expect(matchSubagentsShortcut(ev({ ctrlKey: true, shiftKey: true, key: 'b' }), false)).toBe(true);
    expect(matchSubagentsShortcut(ev({ metaKey: true, key: 'b' }), true)).toBe(false);
    expect(matchSubagentsShortcut(ev({ ctrlKey: true, shiftKey: true, key: 'B' }), true)).toBe(false);
    expect(matchSubagentsShortcut(ev({ metaKey: true, shiftKey: true, altKey: true, key: 'B' }), true)).toBe(false);
    expect(matchSubagentsShortcut(ev({ metaKey: true, shiftKey: true, key: 'B', repeat: true }), true)).toBe(false);
    expect(matchSubagentsShortcut(ev({ metaKey: true, shiftKey: true, key: 'x', code: 'KeyB' }), true)).toBe(false);
    expect([subagentsShortcutLabel(true), subagentsShortcutLabel(false)]).toEqual(['⇧⌘B', 'Ctrl+Shift+B']);
    expect([subagentsAriaShortcut(true), subagentsAriaShortcut(false)]).toEqual(['Meta+Shift+B', 'Control+Shift+B']);
  });

  it('is claimed by no other shortcut of the workspace', () => {
    const b = ev({ metaKey: true, shiftKey: true, key: 'B', code: 'KeyB' });
    expect(matchTabShortcut(b, true)).toBeNull();
    expect(matchJumpShortcut(b, true)).toBe(false);
    expect(matchAskAgentShortcut(b, true)).toBe(false);
  });
});
