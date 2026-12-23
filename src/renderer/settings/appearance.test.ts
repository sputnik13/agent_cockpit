// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS } from '@shared/settings';
import { SCHEMES, SCHEME_IDS, setUserSchemes, type SchemeRecord } from '@shared/schemes';
import { parseUserSchemeText } from '@shared/userSchemes';
import { xtermThemeFor } from '../terminal/xtermThemes';
import { applyAppearance, applyInitialScheme, resetAppearanceForTest } from './appearance';
import { schemeCssVars } from './scheme';

let systemDark = true;
const listeners = new Set<() => void>();
const setSystemDark = (dark: boolean): void => {
  systemDark = dark;
  for (const l of listeners) l();
};

const root = () => document.documentElement;
const cssVar = (name: string) => root().style.getPropertyValue(name);

beforeEach(() => {
  systemDark = true;
  listeners.clear();
  (window as unknown as { matchMedia: (q: string) => unknown }).matchMedia = (q: string) => ({
    get matches() {
      return q.includes('dark') ? systemDark : !systemDark;
    },
    media: q,
    addEventListener: (_: string, l: () => void) => listeners.add(l),
    removeEventListener: (_: string, l: () => void) => listeners.delete(l),
  });
});

afterEach(() => {
  resetAppearanceForTest();
  delete (window as unknown as { matchMedia?: unknown }).matchMedia;
  delete (window as unknown as { api?: unknown }).api;
  root().removeAttribute('data-theme');
  root().removeAttribute('style');
});

describe('applyAppearance', () => {
  it('writes every role of the scheme in force as a CSS variable, names it and sets the native kind', () => {
    applyAppearance({ ...DEFAULT_SETTINGS, colorScheme: 'github-light' });
    const light = SCHEMES['github-light'];
    expect(root().getAttribute('data-theme')).toBe('github-light');
    expect(root().style.colorScheme).toBe('light');
    for (const [name, value] of Object.entries(schemeCssVars(light)))
      expect(cssVar(name), name).toBe(value);
    expect(cssVar('--color-bg')).toBe(light.ui.bg);
    expect(cssVar('--syn-keyword')).toBe(light.syntax.keyword);
    expect(cssVar('--ansi-9')).toBe(light.terminal.ansi[9]);
    expect(cssVar('--color-host-1')).toBe(light.ui.host[0]);
  });

  it('writes the same set of variables for every scheme, so no role keeps a previous scheme value', () => {
    const names = Object.keys(schemeCssVars(SCHEMES['solarized-dark'])).sort();
    for (const id of SCHEME_IDS)
      expect(Object.keys(schemeCssVars(SCHEMES[id])).sort(), id).toEqual(names);
  });

  it('applies the font settings', () => {
    applyAppearance({ ...DEFAULT_SETTINGS, fontSize: 15 });
    expect(cssVar('--mono-size')).toBe('15px');
    expect(cssVar('--font-mono')).not.toBe('');
  });

  it('follows a system switch while "Match the system" is on', () => {
    applyAppearance({ ...DEFAULT_SETTINGS, matchSystemScheme: true, darkScheme: 'nord' });
    expect(root().getAttribute('data-theme')).toBe('nord');
    setSystemDark(false);
    expect(root().getAttribute('data-theme')).toBe('solarized-light');
    expect(root().style.colorScheme).toBe('light');
    expect(cssVar('--color-bg')).toBe(SCHEMES['solarized-light'].ui.bg);
  });

  it('keeps the chosen scheme through a system switch while "Match the system" is off', () => {
    applyAppearance({ ...DEFAULT_SETTINGS, colorScheme: 'graphite' });
    setSystemDark(false);
    expect(root().getAttribute('data-theme')).toBe('graphite');
  });
});

describe('applyInitialScheme', () => {
  it('paints in the scheme main named before the settings arrive', () => {
    (window as unknown as { api: unknown }).api = { settings: { initialScheme: 'gruvbox-dark' } };
    applyInitialScheme();
    expect(root().getAttribute('data-theme')).toBe('gruvbox-dark');
    expect(cssVar('--color-bg')).toBe(SCHEMES['gruvbox-dark'].ui.bg);
  });

  it('does nothing when main named none', () => {
    (window as unknown as { api: unknown }).api = { settings: {} };
    applyInitialScheme();
    expect(root().hasAttribute('data-theme')).toBe(false);
  });
});

describe('settings without scheme keys (a main process older than this renderer)', () => {
  it('applies the default scheme instead of throwing', () => {
    const old = { ...DEFAULT_SETTINGS } as Record<string, unknown>;
    for (const k of ['colorScheme', 'matchSystemScheme', 'lightScheme', 'darkScheme']) delete old[k];
    expect(() => applyAppearance(old as never)).not.toThrow();
    expect(document.documentElement.getAttribute('data-theme')).toBe('solarized-dark');
  });
});

describe('user scheme files (package 18)', () => {
  const dusk = (): SchemeRecord => {
    const r = parseUserSchemeText(JSON.stringify({ id: 'dusk', label: 'Dusk', kind: 'light', ui: { bg: '#fafafa' }, terminal: { bg: '#fbfbfb' } }), 'dusk.json');
    if (!r.ok) throw new Error(r.problem);
    return r.record;
  };
  afterEach(() => setUserSchemes([]));

  it('a stored user scheme paints the default until its file loads, then the file, then the default when it goes', () => {
    applyAppearance({ ...DEFAULT_SETTINGS, matchSystemScheme: false, colorScheme: 'user:dusk' });
    expect(root().getAttribute('data-theme')).toBe('solarized-dark');
    setUserSchemes([dusk()]);
    expect(root().getAttribute('data-theme')).toBe('user:dusk');
    expect(cssVar('--color-bg')).toBe(schemeCssVars(dusk())['--color-bg']);
    expect(root().style.colorScheme).toBe('light');
    setUserSchemes([]);
    expect(root().getAttribute('data-theme')).toBe('solarized-dark');
  });

  it('the terminal theme of a user scheme is built from its record', () => {
    setUserSchemes([dusk()]);
    const theme = xtermThemeFor({ ...DEFAULT_SETTINGS, matchSystemScheme: false, colorScheme: 'user:dusk' });
    expect(theme.background).toBe('#fbfbfb');
    expect(xtermThemeFor({ ...DEFAULT_SETTINGS, matchSystemScheme: false, colorScheme: 'user:gone' })).toBe(
      xtermThemeFor({ ...DEFAULT_SETTINGS, matchSystemScheme: false, colorScheme: 'solarized-dark' }),
    );
  });
});
