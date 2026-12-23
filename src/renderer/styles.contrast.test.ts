/**
 * Contrast check for every colour scheme (docs/design/ui-ux-revamp.md, "Contrast check"). The ratios are computed
 * from the scheme records themselves (src/shared/schemes.ts), so changing a value that drops a role under its target
 * fails here, and the stylesheet's default tokens are checked to be the default record. Method: WCAG 2.x relative
 * luminance and contrast ratio; a translucent wash is composited over its surface in sRGB, as the browser does.
 *
 * Pairs measured, per scheme (text 4.5:1, interface parts 3:1):
 * - strong, primary and secondary text on bg, panel, panel-2 and elev;
 * - accent, added, removed and warn as text on bg, panel and panel-2;
 * - text on an accent fill; control border on bg, panel and panel-2; focus ring and accent indicator on all four;
 * - each status word on its badge wash; primary text on the accent badge wash; primary text on added and removed
 *   diff lines;
 * - the four host hues as text on bg, panel and panel-2;
 * - the seven code colours on bg and panel (code is drawn on those), and on added and removed diff lines;
 * - terminal text on the terminal background, selected text on the selection, and 14 of the 16 ANSI colours on the
 *   terminal background (3:1; black and bright black on a dark scheme, white and bright white on a light one, are
 *   near the background by definition and left out).
 * Solarized Dark (classic) keeps the app's earlier values and is expected to miss the text targets.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_SCHEME_ID, SCHEMES, type SchemeRecord } from '@shared/schemes';
import { BADGE_TONE_CLASSES, BADGE_WASH_PERCENT } from './ui/Badge';
import { DIFF_LINE_WASH_PERCENT } from './ui/wash';
import { schemeCssVars } from './settings/scheme';

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'styles.css'), 'utf8');

/** The hex custom properties declared in one block of the stylesheet, by name without the leading dashes. */
function hexIn(blockStart: string): Record<string, string> {
  const start = css.indexOf(blockStart);
  if (start < 0) throw new Error(`block not found: ${blockStart}`);
  const body = css.slice(start, css.indexOf('}', start));
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) out[m[1]!] = m[2]!.toLowerCase();
  return out;
}

function rgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)) as [number, number, number];
}
function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((c) => {
    const v = c / 255;
    return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}
/** `color` at `percent` opacity composited over `surface`. */
function wash(color: string, surface: string, percent: number): string {
  const p = percent / 100;
  const c = rgb(color);
  const s = rgb(surface);
  return `#${c
    .map((v, i) =>
      Math.round(v * p + s[i]! * (1 - p))
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

const TEXT = 4.5;
const UI = 3;

type Ui = SchemeRecord['ui'];
type UiRole = Exclude<keyof Ui, 'host'>;
const ALL_SURFACES: UiRole[] = ['bg', 'panel', 'panel2', 'elev'];
/**
 * The base surfaces status and accent text is checked on. Some of it is also drawn on hover, selected and
 * menu-highlight washes, which these checks do not cover and which do not all pass yet (measured in Solarized Dark:
 * accent text on hover 4.12, secondary text on a selected row 3.98, a checked menu item under the highlight 3.47, a
 * danger menu item 4.04). That is a known follow-up, not a claim that they pass.
 */
const BASE_SURFACES: UiRole[] = ['bg', 'panel', 'panel2'];

interface Check {
  role: string;
  fg: UiRole;
  on: UiRole[];
  target: number;
}
const CHECKS: Check[] = [
  { role: 'strong text', fg: 'fgStrong', on: ALL_SURFACES, target: TEXT },
  { role: 'primary text', fg: 'fg', on: ALL_SURFACES, target: TEXT },
  { role: 'secondary text', fg: 'dim', on: ALL_SURFACES, target: TEXT },
  { role: 'accent as text', fg: 'accent', on: BASE_SURFACES, target: TEXT },
  { role: 'added', fg: 'added', on: BASE_SURFACES, target: TEXT },
  { role: 'removed', fg: 'removed', on: BASE_SURFACES, target: TEXT },
  { role: 'warn', fg: 'warn', on: BASE_SURFACES, target: TEXT },
  { role: 'text on accent fill', fg: 'onAccent', on: ['accent'], target: TEXT },
  { role: 'control border', fg: 'controlEdge', on: BASE_SURFACES, target: UI },
  { role: 'focus ring', fg: 'focus', on: ALL_SURFACES, target: UI },
  { role: 'accent indicator', fg: 'accent', on: ALL_SURFACES, target: UI },
];

const PASSING = Object.values(SCHEMES).filter((s) => s.id !== 'solarized-dark-classic');
const classic = SCHEMES['solarized-dark-classic'];

describe.each(PASSING.map((s) => [s.label, s] as const))('contrast: %s', (_label, scheme) => {
  const ui = scheme.ui;

  it('defines every role as a hex value', () => {
    for (const [role, value] of Object.entries(ui)) {
      for (const v of Array.isArray(value) ? value : [value]) expect(v, role).toMatch(/^#[0-9a-f]{6}$/);
    }
    for (const [role, v] of Object.entries(scheme.syntax)) expect(v, role).toMatch(/^#[0-9a-f]{6}$/);
    expect(scheme.terminal.ansi).toHaveLength(16);
  });

  it.each(CHECKS)('$role meets $target:1', ({ fg, on, target }) => {
    for (const s of on) {
      const ratio = contrast(ui[fg], ui[s]);
      expect(ratio, `${fg} on ${s} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(target);
    }
  });

  it('status words meet 4.5:1 on their badge wash', () => {
    for (const tone of ['added', 'removed', 'warn'] as const) {
      expect(BADGE_TONE_CLASSES[tone]).toContain(`bg-${tone}/${BADGE_WASH_PERCENT}`);
      for (const s of BASE_SURFACES) {
        const ratio = contrast(ui[tone], wash(ui[tone], ui[s], BADGE_WASH_PERCENT));
        expect(ratio, `${tone} on its wash over ${s} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT);
      }
    }
  });

  it('accent badge text (the foreground colour) meets 4.5:1 on its accent wash', () => {
    expect(BADGE_TONE_CLASSES.accent).toContain(`bg-accent/${BADGE_WASH_PERCENT}`);
    expect(BADGE_TONE_CLASSES.accent).toContain('text-fg');
    for (const s of ALL_SURFACES) {
      const ratio = contrast(ui.fg, wash(ui.accent, ui[s], BADGE_WASH_PERCENT));
      expect(ratio, `fg on accent wash over ${s} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT);
    }
  });

  it('primary text and every code colour meet 4.5:1 on added and removed diff lines', () => {
    for (const tone of ['added', 'removed'] as const) {
      const line = wash(ui[tone], ui.bg, DIFF_LINE_WASH_PERCENT);
      for (const [role, colour] of [['fg', ui.fg], ...Object.entries(scheme.syntax)] as [string, string][]) {
        const ratio = contrast(colour, line);
        expect(ratio, `${role} on ${tone} line = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT);
      }
    }
  });

  it('host hues meet 4.5:1 as text', () => {
    for (const [i, hue] of ui.host.entries()) {
      for (const s of BASE_SURFACES) {
        const ratio = contrast(hue, ui[s]);
        expect(ratio, `host ${i + 1} on ${s} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT);
      }
    }
  });

  it('code colours meet 4.5:1 on the surfaces code is drawn on', () => {
    for (const [role, colour] of Object.entries(scheme.syntax)) {
      for (const s of ['bg', 'panel'] as const) {
        const ratio = contrast(colour, ui[s]);
        expect(ratio, `${role} on ${s} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(TEXT);
      }
    }
  });

  it('terminal text and selected text meet 4.5:1, and 14 of 16 ANSI colours 3:1', () => {
    const t = scheme.terminal;
    expect(contrast(t.fg, t.bg), 'terminal text').toBeGreaterThanOrEqual(TEXT);
    expect(contrast(t.selectionFg, t.selection), 'selected text').toBeGreaterThanOrEqual(TEXT);
    const nearBackground = scheme.kind === 'dark' ? [0, 8] : [7, 15];
    for (const [i, colour] of t.ansi.entries()) {
      if (nearBackground.includes(i)) continue;
      const ratio = contrast(colour, t.bg);
      expect(ratio, `ANSI ${i} = ${ratio.toFixed(2)}`).toBeGreaterThanOrEqual(UI);
    }
  });
});

describe('High Contrast', () => {
  it('keeps text at 7:1 or better', () => {
    const { ui } = SCHEMES['high-contrast'];
    for (const role of ['fgStrong', 'fg', 'dim', 'accent', 'added', 'removed', 'warn'] as const) {
      for (const s of BASE_SURFACES) expect(contrast(ui[role], ui[s]), `${role} on ${s}`).toBeGreaterThanOrEqual(7);
    }
  });
});

describe('Solarized Dark (classic)', () => {
  it("keeps the app's earlier interface values", () => {
    expect(classic.ui).toMatchObject({
      bg: '#002b36',
      panel: '#073642',
      panel2: '#0a3a47',
      elev: '#0d4150',
      fgStrong: '#93a1a1',
      fg: '#93a1a1',
      dim: '#586e75',
      muted: '#43585f',
      accent: '#268bd2',
      onAccent: '#ffffff',
      focus: '#268bd2',
      edge: '#0f3e4b',
      edgeStrong: '#164b5a',
      controlEdge: '#164b5a',
      added: '#859900',
      removed: '#dc322f',
      warn: '#b58900',
      info: '#268bd2',
    });
  });

  it('is not the default, because its secondary text fails the text target', () => {
    expect(DEFAULT_SCHEME_ID).not.toBe(classic.id);
    expect(contrast(classic.ui.dim, classic.ui.bg)).toBeLessThan(TEXT);
  });
});

describe('the stylesheet defaults', () => {
  it('are the default scheme, so the page paints in it before the settings load', () => {
    const vars = schemeCssVars(SCHEMES[DEFAULT_SCHEME_ID]);
    const declared = { ...hexIn('@theme {'), ...hexIn(':root {') };
    // Every hex token the stylesheet declares that a scheme sets is the record's value...
    for (const [name, value] of Object.entries(declared)) {
      if (`--${name}` in vars) expect(value, name).toBe(vars[`--${name}`]);
    }
    // ...and every interface, host, code and terminal-palette token of the record has a default there.
    for (const [name, value] of Object.entries(vars)) {
      if (!value.startsWith('#')) continue;
      expect(declared[name.slice(2)], name).toBe(value);
    }
  });

  it('carry no per-scheme blocks: a scheme is a record, applied as variables', () => {
    expect(css).not.toMatch(/\[data-theme=/);
  });
});
