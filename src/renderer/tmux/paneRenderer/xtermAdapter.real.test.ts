// @vitest-environment jsdom
/**
 * The adapter against the REAL xterm.js (no fakes): the hand-off relies on xterm's own paste handler adding
 * bracketed-paste markers only while the application enabled DECSET 2004, so that is asserted on the real thing.
 */
import { describe, expect, it } from 'vitest';

const w = globalThis as unknown as { window: Record<string, unknown> };
// xterm.open() needs these; jsdom has neither.
w.window.matchMedia ??= (q: string) => ({
  matches: false,
  media: q,
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent: () => false,
});
w.window.ResizeObserver ??= class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
};

import { DEFAULT_SETTINGS } from '@shared/settings';
import { XtermPaneRenderer } from './xtermAdapter';

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30));

describe('XtermPaneRenderer with the real xterm.js', () => {
  it('paste() brackets the text only while the application has DECSET 2004 on, and adds no newline', async () => {
    const r = new XtermPaneRenderer({ settings: DEFAULT_SETTINGS, projectId: 'p1' });
    document.body.append(r.container);
    const got: string[] = [];
    r.onData((d) => got.push(d));
    r.paste('git status');
    r.write(bytes('\x1b[?2004h'));
    await settle();
    r.paste('git status');
    r.write(bytes('\x1b[?2004l'));
    await settle();
    r.paste('git status');
    expect(got).toEqual(['git status', '\x1b[200~git status\x1b[201~', 'git status']);
    r.dispose();
  });

  it('getSelection() is empty until text is selected, then the selected text', async () => {
    const r = new XtermPaneRenderer({ settings: DEFAULT_SETTINGS, projectId: 'p1' });
    document.body.append(r.container);
    r.write(bytes('hello world\r\nsecond line'));
    await settle();
    expect(r.getSelection()).toBe('');
    (r as unknown as { term: { selectAll(): void } }).term.selectAll();
    expect(r.getSelection()).toContain('hello world');
    expect(r.getSelection()).toContain('second line');
    r.dispose();
  });
});
