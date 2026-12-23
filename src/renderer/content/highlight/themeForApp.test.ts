import { describe, it, expect } from 'vitest';
import { SCHEME_SHIKI_THEME } from './themeForApp';

describe('SCHEME_SHIKI_THEME', () => {
  it('gives every token a scheme variable, never a fixed colour', () => {
    const colours = SCHEME_SHIKI_THEME.tokenColors!.map((t) => t.settings.foreground).filter(Boolean);
    expect(colours.length).toBeGreaterThan(0);
    for (const c of [...colours, SCHEME_SHIKI_THEME.fg, SCHEME_SHIKI_THEME.bg]) {
      expect(c).toMatch(/^var\(--(syn-(keyword|string|number|comment|function|type|constant)|color-(fg|fg-strong|bg))\)$/);
    }
  });

  it('uses each of the seven code colours', () => {
    const used = new Set(SCHEME_SHIKI_THEME.tokenColors!.map((t) => t.settings.foreground));
    for (const role of ['keyword', 'string', 'number', 'comment', 'function', 'type', 'constant']) {
      expect(used, role).toContain(`var(--syn-${role})`);
    }
  });
});
