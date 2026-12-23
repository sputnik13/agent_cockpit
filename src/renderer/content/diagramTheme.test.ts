import { describe, expect, it } from 'vitest';
import { SCHEMES, SCHEME_IDS } from '@shared/schemes';
import { mermaidThemeVariables } from './diagramTheme';

describe('mermaidThemeVariables', () => {
  it('gives Mermaid plain colour values from each record (it derives shades, so no CSS variables)', () => {
    for (const id of SCHEME_IDS) {
      const vars = mermaidThemeVariables(SCHEMES[id]);
      expect(vars.darkMode, id).toBe(SCHEMES[id].kind === 'dark');
      for (const [name, value] of Object.entries(vars)) {
        if (name === 'darkMode') continue;
        expect(value, `${id} ${name}`).toMatch(/^#[0-9a-f]{6}$/i);
      }
    }
  });

  it('draws nodes and text in pairs the contrast check measures', () => {
    const { ui } = SCHEMES.nord;
    expect(mermaidThemeVariables(SCHEMES.nord)).toMatchObject({
      primaryColor: ui.elev,
      primaryTextColor: ui.fg,
      background: ui.panel,
      lineColor: ui.dim,
      noteBkgColor: ui.panel2,
      noteTextColor: ui.fg,
    });
  });
});
