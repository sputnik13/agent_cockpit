import { describe, expect, it } from 'vitest';
import {
  ariaShortcut,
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
    expect(matchTabShortcut(ev({ metaKey: true, shiftKey: true, key: 'X' }), true)).toBe('new-codex');
    expect(matchTabShortcut(ev({ metaKey: true, key: 'x' }), true)).toBeNull();
    expect(shortcutLabel('new-codex', true)).toBe('⇧⌘X');
    expect(ariaShortcut('new-codex', false)).toBe('Control+Shift+X');
    expect(matchTabShortcut(ev({ ctrlKey: true }), false)).toBe('new-terminal');
    expect(matchTabShortcut(ev({ ctrlKey: true, shiftKey: true }), false)).toBe('new-agent');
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
