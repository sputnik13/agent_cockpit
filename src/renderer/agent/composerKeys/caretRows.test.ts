// @vitest-environment jsdom
/**
 * The mirror `caretRows.ts` measures with wraps the text where the box does: in the box's client width, which leaves
 * out a vertical scrollbar (a box at its height cap shows one; it takes width outside macOS). jsdom has no layout, so
 * this checks the mirror's width itself.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { caretOnTopRow } from './caretRows';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

describe('the caret row mirror', () => {
  it('is as wide as the box without its scrollbar (client width plus borders, border-box)', () => {
    const box = document.createElement('textarea');
    box.style.width = '215px';
    box.style.borderLeftWidth = '1px';
    box.style.borderRightWidth = '1px';
    box.style.borderStyle = 'solid';
    box.value = 'a long draft';
    document.body.appendChild(box);
    // 215 wide, 2 of border, 13 of scrollbar: 200 of client area (padding included).
    Object.defineProperty(box, 'clientWidth', { value: 200, configurable: true });
    const widths: string[] = [];
    const sizing: string[] = [];
    const append = document.body.appendChild.bind(document.body);
    vi.spyOn(document.body, 'appendChild').mockImplementation(<T extends Node>(node: T): T => {
      if (node instanceof HTMLDivElement) {
        widths.push(node.style.width);
        sizing.push(node.style.boxSizing);
      }
      return append(node);
    });
    caretOnTopRow(box);
    expect(widths.length).toBeGreaterThan(0);
    expect(new Set(widths)).toEqual(new Set(['202px']));
    expect(new Set(sizing)).toEqual(new Set(['border-box']));
  });
});
