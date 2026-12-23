import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_USER_SCHEMES, schemeRecord, setUserSchemes, userSchemeList } from '@shared/schemes';
import { MAX_SCHEME_FILE_BYTES } from '@shared/userSchemes';

const warn = vi.fn();
vi.mock('./logger', () => ({ logger: { warn: (...a: unknown[]) => warn(...a), info: vi.fn(), error: vi.fn() } }));

const { ensureUserSchemesDir, loadUserSchemes, readUserSchemes, userSchemesDir } = await import('./userSchemes');

/**
 * The loader of user scheme files (package 18) against a real directory: links, sizes, counts, non-files and
 * duplicate ids are refused per file, the folder is optional, and nothing in it is ever written.
 */

let root: string;
let dir: string;
const scheme = (id: string, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ id, label: id.toUpperCase(), kind: 'dark', ...extra });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cockpit-schemes-'));
  dir = userSchemesDir(root);
  warn.mockClear();
  setUserSchemes([]);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  setUserSchemes([]);
});

/** Every file's size and mtime, to prove a load writes nothing. */
function snapshot(d: string): string {
  return readdirSync(d)
    .sort()
    .map((n) => {
      const st = statSync(join(d, n), { throwIfNoEntry: false });
      return `${n}:${st?.size}:${st?.mtimeMs}`;
    })
    .join('|');
}

describe('readUserSchemes', () => {
  it('is empty with no problem when the folder does not exist, and never creates it', () => {
    const state = readUserSchemes(dir);
    expect(state).toEqual({ dir, schemes: [], info: [], problems: [] });
    expect(() => statSync(dir)).toThrow();
  });

  it('loads good files in name order, ignores other files, and reports bad ones by name', () => {
    mkdirSync(dir);
    writeFileSync(join(dir, 'b.json'), scheme('bravo'));
    writeFileSync(join(dir, 'a.json'), scheme('alpha'));
    writeFileSync(join(dir, 'notes.txt'), 'not a scheme');
    writeFileSync(join(dir, '.hidden.json'), scheme('hidden'));
    writeFileSync(join(dir, 'bad.json'), '{"id":"x","label":"X","kind":"dark","ui":{"bg":"url(x)"}}');
    const state = readUserSchemes(dir);
    expect(state.schemes.map((s) => s.id)).toEqual(['user:alpha', 'user:bravo']);
    expect(state.info.map((i) => i.file)).toEqual(['a.json', 'b.json']);
    expect(state.problems).toEqual([{ file: 'bad.json', problem: '"ui.bg" must be a colour written #rrggbb' }]);
  });

  it('refuses a linked file, a linked folder, a non-file and an oversized file', () => {
    mkdirSync(dir);
    const outside = join(root, 'outside.json');
    writeFileSync(outside, scheme('outside'));
    symlinkSync(outside, join(dir, 'link.json'));
    mkdirSync(join(dir, 'folder.json'));
    writeFileSync(join(dir, 'big.json'), ' '.repeat(MAX_SCHEME_FILE_BYTES + 1));
    const state = readUserSchemes(dir);
    expect(state.schemes).toEqual([]);
    expect(Object.fromEntries(state.problems.map((p) => [p.file, p.problem]))).toEqual({
      'big.json': 'larger than 32 KiB',
      'folder.json': 'is not a regular file',
      'link.json': 'is a link; links are not followed',
    });

    const linkedRoot = mkdtempSync(join(tmpdir(), 'cockpit-schemes-link-'));
    try {
      const linkedDir = userSchemesDir(linkedRoot);
      symlinkSync(dir, linkedDir);
      expect(readUserSchemes(linkedDir).problems).toEqual([{ file: 'themes', problem: 'the folder is a link; links are not followed' }]);
    } finally {
      rmSync(linkedRoot, { recursive: true, force: true });
    }
  });

  it('refuses non-UTF-8 bytes and deep nesting per file, keeping the good ones', () => {
    mkdirSync(dir);
    writeFileSync(join(dir, 'latin1.json'), Buffer.from([0x7b, 0x22, 0xe9, 0x22, 0x7d]));
    writeFileSync(join(dir, 'deep.json'), '['.repeat(10_000) + ']'.repeat(10_000));
    writeFileSync(join(dir, 'good.json'), scheme('good'));
    const state = readUserSchemes(dir);
    expect(state.schemes.map((s) => s.id)).toEqual(['user:good']);
    expect(state.problems.map((p) => p.file).sort()).toEqual(['deep.json', 'latin1.json']);
  });

  it('reads at most MAX_USER_SCHEMES files and says how many it skipped', () => {
    mkdirSync(dir);
    for (let i = 0; i < MAX_USER_SCHEMES + 3; i++) writeFileSync(join(dir, `s${String(i).padStart(2, '0')}.json`), scheme(`s${i}`));
    const state = readUserSchemes(dir);
    expect(state.schemes).toHaveLength(MAX_USER_SCHEMES);
    expect(state.problems).toEqual([
      { file: 'themes', problem: `holds ${MAX_USER_SCHEMES + 3} scheme files; only the first ${MAX_USER_SCHEMES} by name are read` },
    ]);
  });

  it('keeps the first file of an id and refuses the next', () => {
    mkdirSync(dir);
    writeFileSync(join(dir, '1.json'), scheme('same'));
    writeFileSync(join(dir, '2.json'), scheme('same', { label: 'Other' }));
    const state = readUserSchemes(dir);
    expect(state.schemes.map((s) => s.label)).toEqual(['SAME']);
    expect(state.problems).toEqual([{ file: '2.json', problem: 'its id is already used by 1.json' }]);
  });

  it('never writes to the folder: sizes and times are the same after a load', () => {
    mkdirSync(dir);
    writeFileSync(join(dir, 'a.json'), scheme('alpha'));
    writeFileSync(join(dir, 'bad.json'), '{');
    const before = snapshot(dir);
    loadUserSchemes(dir);
    loadUserSchemes(dir);
    expect(snapshot(dir)).toBe(before);
  });
});

describe('loadUserSchemes', () => {
  it('holds the loaded schemes and logs each refused file once across reloads', () => {
    mkdirSync(dir);
    writeFileSync(join(dir, 'a.json'), scheme('alpha'));
    writeFileSync(join(dir, 'bad.json'), '{');
    loadUserSchemes(dir);
    expect(userSchemeList().map((s) => s.id)).toEqual(['user:alpha']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toMatch(/^Colour scheme file bad\.json was not loaded: not valid JSON/);
    expect(warn.mock.calls[0]![1]).toMatchObject({ source: 'settings', event: 'scheme.file.invalid', fields: { file: 'bad.json' } });
    loadUserSchemes(dir);
    expect(warn).toHaveBeenCalledTimes(1);
    // Fixed, then broken again: logged again.
    writeFileSync(join(dir, 'bad.json'), scheme('fixed'));
    loadUserSchemes(dir);
    expect(schemeRecord('user:fixed')).toBeDefined();
    writeFileSync(join(dir, 'bad.json'), '{');
    loadUserSchemes(dir);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(schemeRecord('user:fixed')).toBeUndefined();
  });

  it('creates only the empty folder when asked (Open folder)', () => {
    ensureUserSchemesDir(dir);
    expect(statSync(dir).isDirectory()).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('ensureUserSchemesDir', () => {
  it('refuses a themes folder that is a link, and creates a missing one', () => {
    ensureUserSchemesDir(dir);
    expect(statSync(dir).isDirectory()).toBe(true);
    rmSync(dir, { recursive: true, force: true });
    const elsewhere = mkdtempSync(join(tmpdir(), 'cockpit-schemes-elsewhere-'));
    try {
      symlinkSync(elsewhere, dir);
      expect(() => ensureUserSchemesDir(dir)).toThrow(/link/);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });
});
