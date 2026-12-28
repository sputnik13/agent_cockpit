import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, LEGACY_MIRROR_KEYS, type AppSettings } from '@shared/settings';
import {
  CATEGORIES,
  hitCounts,
  isChanged,
  resetAllPatch,
  resetPatch,
  searchSettings,
  sectionsOf,
  SETTING_BY_ID,
  SETTINGS,
  valueAt,
} from './settingsCatalog';

const def = (id: string) => {
  const d = SETTING_BY_ID.get(id);
  if (!d) throw new Error(`no row ${id}`);
  return d;
};

describe('settings catalog', () => {
  it('places every stored setting in exactly one row', () => {
    const ids = SETTINGS.map((d) => d.id);
    expect(new Set(ids).size).toBe(ids.length);
    // A key with nested fields is placed per field; every other key by itself; a key kept only for older builds
    // (derived from another setting, or a fixed value: the terminal backend) has no row.
    const unlisted: readonly string[] = LEGACY_MIRROR_KEYS;
    for (const key of unlisted) expect(ids.filter((x) => x === key), key).toHaveLength(0);
    for (const key of Object.keys(DEFAULT_SETTINGS).filter((k) => !unlisted.includes(k))) {
      const value = (DEFAULT_SETTINGS as unknown as Record<string, unknown>)[key];
      const nested = key === 'devEnv' ? Object.keys(value as object).map((f) => `${key}.${f}`) : [key];
      for (const id of nested) expect(ids.filter((x) => x === id), id).toHaveLength(1);
    }
  });

  it('gives every row a known category, a name and a description, and every category rows', () => {
    const known = new Set(CATEGORIES.map((c) => c.id));
    for (const d of SETTINGS) {
      expect(known.has(d.category), d.id).toBe(true);
      expect(d.name.length, d.id).toBeGreaterThan(0);
      expect(d.description.length, d.id).toBeGreaterThan(0);
    }
    for (const c of CATEGORIES) expect(sectionsOf(c.id).length, c.id).toBeGreaterThan(0);
  });

  it('tags what the code does: next connect, new sessions', () => {
    // The daemon applies the Cockpit mux scrollback pair as soon as main sends it (every topology read): no tag.
    expect(def('muxScrollbackLines').tags).toBeUndefined();
    expect(def('muxPersistScrollback').tags).toBeUndefined();
    expect(def('devEnv.memoryMaxMb').tags).toEqual(['next-connect']);
    expect(def('agentIdleMinutes').tags).toEqual(['new-sessions']);
    expect(def('agentPermissions').tags).toEqual(['new-sessions']);
    // Read on every sweep or render, or (the renderer) by terminals opened afterwards: no tag.
    expect(def('terminalRenderer').tags).toBeUndefined();
    expect(def('sessionIdleTimeoutMin').tags).toBeUndefined();
    expect(def('fontSize').tags).toBeUndefined();
  });

  it('does not offer Reset for the renderer, whose default depends on the install', () => {
    expect(def('terminalRenderer').resettable).toBe(false);
    const s: AppSettings = { ...DEFAULT_SETTINGS, terminalRenderer: 'wterm' };
    expect(isChanged(def('terminalRenderer'), s)).toBe(false);
  });

  it('lists no terminal backend: a search for it finds no row to switch', () => {
    expect(SETTING_BY_ID.has('terminalBackend')).toBe(false);
    expect(searchSettings('backend').map((h) => h.def.id)).toEqual([]);
  });

  it('lists no retired backend setting, by id or by search', () => {
    const mux = ['t', 'mux'].join('');
    for (const id of [`${mux}PauseMode`, `${mux}FormatSubscriptions`, 'deterministicSessionNames']) {
      expect(SETTING_BY_ID.has(id), id).toBe(false);
    }
    expect(searchSettings(mux).map((h) => h.def.id)).toEqual([]);
  });

  it('marks a changed value, nested fields included', () => {
    const s: AppSettings = { ...DEFAULT_SETTINGS, fontSize: 14, devEnv: { ...DEFAULT_SETTINGS.devEnv, tasksMax: 100 } };
    expect(isChanged(def('fontSize'), s)).toBe(true);
    expect(isChanged(def('colorScheme'), s)).toBe(false);
    expect(isChanged(def('colorScheme'), { ...s, colorScheme: 'nord' })).toBe(true);
    expect(isChanged(def('devEnv.tasksMax'), s)).toBe(true);
    expect(isChanged(def('devEnv.memoryMaxMb'), s)).toBe(false);
    expect(valueAt(s, 'devEnv.tasksMax')).toBe(100);
  });

  it('resets one nested field and keeps its siblings', () => {
    const s: AppSettings = { ...DEFAULT_SETTINGS, devEnv: { mode: 'none', memoryMaxMb: 1024, tasksMax: 100 } };
    expect(resetPatch(def('devEnv.memoryMaxMb'), s)).toEqual({
      devEnv: { mode: 'none', memoryMaxMb: DEFAULT_SETTINGS.devEnv.memoryMaxMb, tasksMax: 100 },
    });
    expect(resetPatch(def('fontSize'), s)).toEqual({ fontSize: DEFAULT_SETTINGS.fontSize });
  });

  it('Reset all keeps the renderer, approved directories and permission defaults, and writes no unlisted key', () => {
    const patch = resetAllPatch();
    // `theme` too: main derives it from the scheme for older builds.
    for (const kept of ['terminalRenderer', 'agentConsent', 'agentPermissions', ...LEGACY_MIRROR_KEYS]) {
      expect(patch).not.toHaveProperty(kept);
    }
    expect(patch.fontSize).toBe(DEFAULT_SETTINGS.fontSize);
    expect(patch).toMatchObject({ colorScheme: 'solarized-dark', matchSystemScheme: false });
    expect(patch.devEnv).toEqual(DEFAULT_SETTINGS.devEnv);
  });
});

describe('settings search', () => {
  it('finds names, descriptions and former names, every word anywhere, case ignored', () => {
    const ids = (q: string) => searchSettings(q).map((h) => h.def.id);
    expect(ids('FONT SIZE')).toContain('fontSize');
    expect(searchSettings('font size').find((h) => h.def.id === 'fontSize')?.matched).toBe('name');
    // A former name.
    expect(ids('color theme')).toEqual(['colorScheme']);
    expect(searchSettings('color theme')[0]?.matched).toBe('former');
    // Words in different places of one row.
    expect(ids('scrollback restarts')).toEqual(['muxPersistScrollback']);
    expect(ids('')).toEqual([]);
    expect(ids('zzz-no-such-setting')).toEqual([]);
  });

  it('counts hits per category', () => {
    const counts = hitCounts(searchSettings('scroll'));
    expect(counts.terminal).toBe(2);
    expect(counts.panels).toBe(1);
    expect(counts.appearance).toBeUndefined();
  });
});
