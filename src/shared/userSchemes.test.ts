import { afterEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_SCHEME_ID,
  MAX_USER_SCHEMES,
  SCHEMES,
  isKnownSchemeId,
  isSafeSchemeRecord,
  isStoredSchemeId,
  resolveScheme,
  resolveSchemeId,
  schemeRecord,
  setUserSchemes,
  userSchemeList,
  type SchemeRecord,
} from './schemes';
import {
  MAX_SCHEME_FILE_BYTES,
  contrastNotes,
  contrastRatio,
  jsonDepthExceeds,
  parseUserSchemeBytes,
  parseUserSchemeText,
} from './userSchemes';
import { legacyThemeFor, normalizeSettings } from './settings';

/**
 * User-made scheme files (package 18): the strict parser is the only thing between a file anyone can drop in the
 * profile and the CSS variables of every window, so it is tested as a parser of hostile input.
 */

const minimal = { id: 'dusk', label: 'Dusk', kind: 'dark' };
const text = (o: unknown): string => JSON.stringify(o);
const parse = (o: unknown) => parseUserSchemeText(text(o), 'dusk.json');
const problem = (o: unknown): string => {
  const r = typeof o === 'string' ? parseUserSchemeText(o, 'x.json') : parse(o);
  if (r.ok) throw new Error('expected a refusal');
  return r.problem;
};

afterEach(() => setUserSchemes([]));

describe('parseUserSchemeText: a good file', () => {
  it('builds a user record, filling what the file leaves out from the base for its kind', () => {
    const r = parse({ ...minimal, ui: { bg: '#101820', accent: '#FFAA00' } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.record.id).toBe('user:dusk');
    expect(r.record.kind).toBe('dark');
    expect(r.record.ui.bg).toBe('#101820');
    // Upper case is accepted and stored lower case.
    expect(r.record.ui.accent).toBe('#ffaa00');
    // Everything else from Solarized Dark (the dark default base).
    expect(r.record.ui.fg).toBe(SCHEMES['solarized-dark'].ui.fg);
    expect(r.record.terminal.ansi).toEqual(SCHEMES['solarized-dark'].terminal.ansi);
    expect(r.record.terminal.ansi).not.toBe(SCHEMES['solarized-dark'].terminal.ansi);
    expect(isSafeSchemeRecord(r.record)).toBe(true);
    expect(r.info).toMatchObject({ id: 'user:dusk', label: 'Dusk', kind: 'dark', file: 'dusk.json' });
  });

  it('takes its base from basedOn, and Solarized Light for a light scheme that names none', () => {
    const nord = parse({ ...minimal, basedOn: 'nord' });
    expect(nord.ok && nord.record.ui.bg).toBe(SCHEMES.nord.ui.bg);
    const light = parse({ ...minimal, kind: 'light' });
    expect(light.ok && light.record.ui.bg).toBe(SCHEMES['solarized-light'].ui.bg);
  });

  it('reads a complete record, with a version, host hues, 16 terminal colours and a contrast ratio', () => {
    const full = {
      version: 1,
      ...minimal,
      ui: { ...SCHEMES.graphite.ui },
      syntax: { ...SCHEMES.graphite.syntax },
      terminal: { ...SCHEMES.graphite.terminal, minimumContrastRatio: 4.5 },
    };
    const r = parse(full);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.record.ui).toEqual(SCHEMES.graphite.ui);
    expect(r.record.terminal.minimumContrastRatio).toBe(4.5);
  });

  it('accepts a UTF-8 byte order mark and a non-ASCII label', () => {
    const r = parseUserSchemeText(`\uFEFF${text({ ...minimal, label: 'Crépuscule 夕暮れ' })}`, 'd.json');
    expect(r.ok && r.record.label).toBe('Crépuscule 夕暮れ');
  });
});

describe('parseUserSchemeText: refusals', () => {
  it('refuses any key it does not know, at every level, including prototype keys', () => {
    expect(problem({ ...minimal, extra: 1 })).toMatch(/unknown key "extra"/);
    expect(problem({ ...minimal, ui: { background: '#000000' } })).toMatch(/unknown key "background" in "ui"/);
    expect(problem({ ...minimal, syntax: { regex: '#000000' } })).toMatch(/in "syntax"/);
    expect(problem({ ...minimal, terminal: { font: 'x' } })).toMatch(/in "terminal"/);
    // JSON.parse makes these own keys; they must be refused, not merged.
    expect(problem(`{"id":"dusk","label":"Dusk","kind":"dark","__proto__":{"polluted":true}}`)).toMatch(/__proto__/);
    expect(problem(`{"id":"dusk","label":"Dusk","kind":"dark","ui":{"__proto__":{"bg":"#000000"}}}`)).toMatch(/__proto__/);
    expect(problem(`{"id":"dusk","label":"Dusk","kind":"dark","constructor":{"prototype":{"x":1}}}`)).toMatch(/constructor/);
    expect(problem(`{"id":"dusk","label":"Dusk","kind":"dark","prototype":{}}`)).toMatch(/prototype/);
  });

  it('never changes Object.prototype or a built-in record, whatever the file holds', () => {
    const before = JSON.stringify(SCHEMES);
    const hostile = [
      `{"__proto__":{"polluted":"yes"},"id":"a","label":"A","kind":"dark"}`,
      `{"id":"a","label":"A","kind":"dark","ui":{"__proto__":{"polluted":"yes"}}}`,
      `{"id":"a","label":"A","kind":"dark","terminal":{"ansi":{"__proto__":[]}}}`,
      `{"constructor":{"prototype":{"polluted":"yes"}},"id":"a","label":"A","kind":"dark"}`,
    ];
    for (const h of hostile) parseUserSchemeText(h, 'h.json');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
    expect(JSON.stringify(SCHEMES)).toBe(before);
  });

  it('takes colours only as #rrggbb: no CSS functions, url(), names, variables or injected declarations', () => {
    for (const bad of [
      'red',
      '#fff',
      '#11223344',
      'rgb(0,0,0)',
      'url(https://example.com/x.png)',
      'url(data:image/svg+xml,<svg/>)',
      'var(--color-bg)',
      '#000000; background-image: url(x)',
      '#000000 !important',
      'expression(alert(1))',
      ' #000000',
      '#00000g',
      0x000000,
      null,
      ['#000000'],
    ]) {
      expect(problem({ ...minimal, ui: { bg: bad } })).toMatch(/"ui\.bg" must be a colour written #rrggbb/);
    }
    expect(problem({ ...minimal, syntax: { keyword: 'url(x)' } })).toMatch(/syntax\.keyword/);
    expect(problem({ ...minimal, terminal: { cursor: 'blue' } })).toMatch(/terminal\.cursor/);
  });

  it('checks the lists: four host hues, sixteen terminal colours, each a colour', () => {
    expect(problem({ ...minimal, ui: { host: ['#000000'] } })).toMatch(/list of 4 colours/);
    expect(problem({ ...minimal, terminal: { ansi: Array(15).fill('#000000') } })).toMatch(/list of 16 colours/);
    expect(problem({ ...minimal, terminal: { ansi: [...Array(15).fill('#000000'), 'url(x)'] } })).toMatch(/terminal\.ansi\[15\]/);
    expect(problem({ ...minimal, terminal: { ansi: { length: 16 } } })).toMatch(/list of 16/);
  });

  it('refuses an id a built-in scheme has, or one that is not a plain slug', () => {
    expect(problem({ ...minimal, id: 'solarized-dark' })).toMatch(/built-in scheme's/);
    expect(problem({ ...minimal, id: 'nord' })).toMatch(/built-in/);
    for (const id of ['', 'Dusk', 'user:dusk', '../dusk', 'a'.repeat(41), '-dusk', 'dusk scheme', '__proto__', 7]) {
      expect(problem({ ...minimal, id })).toMatch(/"id" must be/);
    }
  });

  it('refuses a label that is empty, too long, or holds control or formatting characters', () => {
    expect(problem({ ...minimal, label: '   ' })).toMatch(/1 to 40/);
    expect(problem({ ...minimal, label: 'x'.repeat(41) })).toMatch(/1 to 40/);
    for (const label of ['Dusk\u202Eevil', 'Du\u200Bsk', 'Du\nsk', 'Du\u0007sk', 'Du\u2028sk', 'D\u00ADusk']) {
      expect(problem({ ...minimal, label })).toMatch(/control or formatting/);
    }
    expect(problem({ ...minimal, label: 3 })).toMatch(/"label" must be text/);
  });

  it('refuses a missing or unknown kind, base or version, and a bad contrast ratio', () => {
    expect(problem({ id: 'dusk', label: 'Dusk' })).toMatch(/"kind"/);
    expect(problem({ ...minimal, kind: 'dim' })).toMatch(/"kind"/);
    expect(problem({ ...minimal, basedOn: 'user:other' })).toMatch(/"basedOn"/);
    expect(problem({ ...minimal, basedOn: '__proto__' })).toMatch(/"basedOn"/);
    expect(problem({ ...minimal, version: 2 })).toMatch(/"version" must be 1/);
    for (const v of [0.5, 22, Number.NaN, '4.5', null]) {
      // NaN is written as null by JSON.stringify: still refused.
      expect(problem({ ...minimal, terminal: { minimumContrastRatio: v } })).toMatch(/minimumContrastRatio/);
    }
  });

  it('refuses JSON that is not one object, and text that is not JSON', () => {
    for (const t of ['[]', '"dusk"', 'null', '42', 'true', '', '{', '{"id":"dusk",}', '// comment\n{}']) {
      expect(problem(t)).toMatch(/must be a JSON object|not valid JSON/);
    }
    expect(problem({ ...minimal, ui: [] })).toMatch(/"ui" must be an object/);
    expect(problem({ ...minimal, terminal: 'dark' })).toMatch(/"terminal" must be an object/);
  });

  it('refuses deep nesting before parsing it, quickly, even a megabyte of brackets', () => {
    expect(problem({ ...minimal, ui: { host: [['#000000']] } })).toMatch(/nested deeper than 3/);
    const bomb = '['.repeat(1_000_000);
    const start = Date.now();
    const r = parseUserSchemeText(bomb, 'bomb.json');
    expect(r.ok).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
    // Brackets inside strings are not nesting.
    expect(jsonDepthExceeds('{"a":"[[[[[[[[[[{{{{{"}', 3)).toBe(false);
    expect(jsonDepthExceeds('{"a":"\\"[[[[["}', 1)).toBe(false);
    expect(jsonDepthExceeds('[[[[', 3)).toBe(true);
  });

  it('refuses a file over the size cap without parsing it', () => {
    const huge = text({ ...minimal, label: 'D' }) + ' '.repeat(MAX_SCHEME_FILE_BYTES);
    expect(problem(huge)).toMatch(/larger than 32 KiB/);
    const bytes = new Uint8Array(MAX_SCHEME_FILE_BYTES + 1).fill(0x20);
    const r = parseUserSchemeBytes(bytes, 'big.json');
    expect(r.ok ? '' : r.problem).toMatch(/larger than/);
  });

  it('refuses bytes that are not UTF-8, and reads UTF-8 bytes', () => {
    const bad = new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
    const r = parseUserSchemeBytes(bad, 'latin.json');
    expect(r.ok ? '' : r.problem).toBe('not UTF-8 text');
    const overlong = new Uint8Array([0x7b, 0xc0, 0xaf, 0x7d]);
    expect(parseUserSchemeBytes(overlong, 'o.json').ok).toBe(false);
    const good = new TextEncoder().encode(text({ ...minimal, label: 'Dämmerung' }));
    const ok = parseUserSchemeBytes(good, 'd.json');
    expect(ok.ok && ok.record.label).toBe('Dämmerung');
  });

  it('never throws, whatever it is given', () => {
    const inputs = [
      '\u0000',
      '{"id":"\\ud800","label":"x","kind":"dark"}',
      `{"id":"dusk","label":"Dusk","kind":"dark","ui":{"bg":"${'#'.repeat(10_000)}"}}`,
      '{"id":"dusk","label":"Dusk","kind":"dark","terminal":{"minimumContrastRatio":1e999}}',
      '{"a":'.repeat(2) + '1}}',
    ];
    for (const i of inputs) expect(() => parseUserSchemeText(i, 'f.json')).not.toThrow();
  });
});

describe('contrast notes', () => {
  it('measures WCAG contrast and lists the roles under their target', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#777777', '#777777')).toBe(1);
    // Every built-in tuned scheme passes the roles the note checks.
    for (const id of ['solarized-dark', 'nord', 'github-light', 'high-contrast'] as const) {
      expect(contrastNotes(SCHEMES[id])).toEqual([]);
    }
    const r = parse({ ...minimal, ui: { fg: '#0a3a47' } });
    expect(r.ok && r.info.contrast.map((c) => c.role)).toContain('Primary text');
  });
});

describe('the user scheme registry', () => {
  const user = (id: string, over: Partial<SchemeRecord> = {}): SchemeRecord => {
    const r = parse({ ...minimal, id });
    if (!r.ok) throw new Error(r.problem);
    return { ...r.record, ...over };
  };

  it('holds safe user records only, copied, first of each id, at most MAX_USER_SCHEMES', () => {
    const good = user('dusk');
    const unsafe = { ...user('evil'), ui: { ...good.ui, bg: 'url(x)' } };
    const builtIn = { ...SCHEMES.nord };
    setUserSchemes([good, unsafe, builtIn, user('dusk', { label: 'Second' }), { id: 'user:x' }, null, 'x']);
    expect(userSchemeList().map((r) => r.id)).toEqual(['user:dusk']);
    expect(schemeRecord('user:dusk')?.label).toBe('Dusk');
    good.ui.bg = '#ffffff';
    expect(schemeRecord('user:dusk')?.ui.bg).not.toBe('#ffffff');
    setUserSchemes(Array.from({ length: MAX_USER_SCHEMES + 5 }, (_, i) => user(`s${i}`)));
    expect(userSchemeList()).toHaveLength(MAX_USER_SCHEMES);
  });

  it('resolves a loaded user scheme, and falls back to the default when its file is not loaded', () => {
    const choice = { colorScheme: 'user:dusk' as const, matchSystemScheme: false, lightScheme: 'solarized-light' as const, darkScheme: 'solarized-dark' as const };
    expect(resolveSchemeId(choice, true)).toBe(DEFAULT_SCHEME_ID);
    expect(isKnownSchemeId('user:dusk')).toBe(false);
    setUserSchemes([user('dusk')]);
    expect(resolveSchemeId(choice, true)).toBe('user:dusk');
    expect(resolveScheme(choice, true).label).toBe('Dusk');
    // Match the system with a user dark choice whose file is gone: the dark default.
    setUserSchemes([]);
    expect(resolveSchemeId({ ...choice, matchSystemScheme: true, darkScheme: 'user:dusk' }, true)).toBe('solarized-dark');
  });

  it('never resolves a prototype key or a malformed id to a record', () => {
    for (const id of ['__proto__', 'constructor', 'toString', 'user:', 'user:__proto__', 'user:Dusk', 'user:../x']) {
      expect(schemeRecord(id)).toBeUndefined();
    }
  });
});

describe('settings keep a user scheme id (persisted-data compatibility)', () => {
  it('keeps a well-formed user id while its file is missing, and drops anything else to the old fallbacks', () => {
    expect(isStoredSchemeId('user:dusk')).toBe(true);
    expect(isStoredSchemeId('user:Dusk')).toBe(false);
    const s = normalizeSettings({ colorScheme: 'user:dusk', theme: 'solarized-light', darkScheme: 'user:night' });
    expect(s.colorScheme).toBe('user:dusk');
    expect(s.darkScheme).toBe('user:night');
    // Not loaded: no known kind, so the legacy mirror an older build reads keeps what was stored.
    expect(s.theme).toBe('solarized-light');
    const bad = normalizeSettings({ colorScheme: 'user:../x', theme: 'solarized-light', lightScheme: 'nope' });
    expect(bad.colorScheme).toBe('solarized-light');
    expect(bad.lightScheme).toBe('solarized-light');
  });

  it('mirrors a loaded user scheme kind into the legacy theme', () => {
    const r = parse({ ...minimal, kind: 'light' });
    if (!r.ok) throw new Error(r.problem);
    setUserSchemes([r.record]);
    expect(legacyThemeFor('user:dusk', 'solarized-dark')).toBe('solarized-light');
    expect(normalizeSettings({ colorScheme: 'user:dusk' }).theme).toBe('solarized-light');
  });
});
