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
    // (derived from another setting) has no row.
    const mirrors: readonly string[] = LEGACY_MIRROR_KEYS;
    for (const key of mirrors) expect(ids.filter((x) => x === key), key).toHaveLength(0);
    for (const key of Object.keys(DEFAULT_SETTINGS).filter((k) => !mirrors.includes(k))) {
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

  it('tags what the code does: next connect, new sessions, rebuilds now, experimental', () => {
    // The daemon applies the Cockpit mux scrollback pair as soon as main sends it (every topology read): no tag.
    expect(def('muxScrollbackLines').tags).toBeUndefined();
    expect(def('muxPersistScrollback').tags).toBeUndefined();
    expect(def('devEnv.memoryMaxMb').tags).toEqual(['next-connect']);
    expect(def('deterministicSessionNames').tags).toEqual(['next-connect']);
    expect(def('tmuxPauseMode').tags).toEqual(['next-connect', 'experimental']);
    expect(def('agentIdleMinutes').tags).toEqual(['new-sessions']);
    expect(def('agentPermissions').tags).toEqual(['new-sessions']);
    expect(def('terminalRenderer').tags).toEqual(['rebuilds-now']);
    // Read on every sweep or render: no tag.
    expect(def('sessionIdleTimeoutMin').tags).toBeUndefined();
    expect(def('fontSize').tags).toBeUndefined();
  });

  it('does not offer Reset for the backend and renderer, whose default depends on the install', () => {
    expect(def('terminalBackend').resettable).toBe(false);
    expect(def('terminalRenderer').resettable).toBe(false);
    const s: AppSettings = { ...DEFAULT_SETTINGS, terminalBackend: 'cockpit-mux', terminalRenderer: 'wterm' };
    expect(isChanged(def('terminalBackend'), s)).toBe(false);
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
    const s: AppSettings = { ...DEFAULT_SETTINGS, devEnv: { mode: 'tmux', memoryMaxMb: 1024, tasksMax: 100 } };
    expect(resetPatch(def('devEnv.memoryMaxMb'), s)).toEqual({
      devEnv: { mode: 'tmux', memoryMaxMb: DEFAULT_SETTINGS.devEnv.memoryMaxMb, tasksMax: 100 },
    });
    expect(resetPatch(def('fontSize'), s)).toEqual({ fontSize: DEFAULT_SETTINGS.fontSize });
  });

  it('Reset all keeps the backend, renderer, approved directories and permission defaults', () => {
    const patch = resetAllPatch();
    // `theme` too: main derives it from the scheme for older builds.
    for (const kept of ['terminalBackend', 'terminalRenderer', 'agentConsent', 'agentPermissions', 'theme']) {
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
