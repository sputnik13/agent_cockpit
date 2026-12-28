import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const seen: Array<{ path: string; flag: unknown }> = [];
vi.mock('node:fs', async (orig) => {
  const real = await orig<typeof import('node:fs')>();
  return {
    ...real,
    writeFileSync: (p: string, data: string, o?: { flag?: unknown }) => {
      seen.push({ path: String(p), flag: o?.flag });
      return real.writeFileSync(p, data, o as never);
    },
  };
});
import { writeFileAtomicSync } from './atomicWrite';

let dir: string;
beforeEach(() => {
  seen.length = 0;
  dir = mkdtempSync(join(tmpdir(), 'atomic-'));
});
afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

const posix = process.platform === 'win32' ? it.skip : it;

describe('writeFileAtomicSync', () => {
  it('writes the exact bytes and leaves no temp file', () => {
    const file = join(dir, 'a.json');
    writeFileAtomicSync(file, '{"é":1}\n');
    expect(readFileSync(file)).toEqual(Buffer.from('{"é":1}\n', 'utf8'));
    expect(readdirSync(dir)).toEqual(['a.json']);
  });

  it('replaces an existing file whole', () => {
    const file = join(dir, 'a.json');
    writeFileSync(file, 'old old old old');
    writeFileAtomicSync(file, 'new');
    expect(readFileSync(file, 'utf8')).toBe('new');
  });

  posix('creates the file with the requested mode', () => {
    const file = join(dir, 'a.json');
    writeFileAtomicSync(file, 'x', { mode: 0o600 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  posix('a stale temp of a looser mode is not written through', () => {
    const file = join(dir, 'a.json');
    writeFileSync(`${file}.tmp`, 'stale', { mode: 0o666 });
    writeFileAtomicSync(file, 'x', { mode: 0o600 });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  posix('removes its temp and keeps the old target when the write fails', () => {
    const sub = join(dir, 'ro');
    mkdirSync(sub);
    const file = join(sub, 'a.json');
    writeFileSync(file, 'keep');
    chmodSync(sub, 0o500);
    if (process.getuid?.() === 0) return; // root ignores directory modes
    expect(() => writeFileAtomicSync(file, 'new')).toThrow();
    chmodSync(sub, 0o700);
    expect(readFileSync(file, 'utf8')).toBe('keep');
    expect(readdirSync(sub)).toEqual(['a.json']);
  });

  it('removes its temp when the rename fails (target is a directory)', () => {
    const file = join(dir, 'target');
    mkdirSync(file);
    expect(() => writeFileAtomicSync(file, 'new')).toThrow();
    expect(readdirSync(dir)).toEqual(['target']);
  });

  it('uses a distinct temp name per write, beside the target', () => {
    const file = join(dir, 'a.json');
    writeFileAtomicSync(file, 'one');
    writeFileAtomicSync(file, 'two');
    const temps = seen.map((c) => c.path);
    expect(new Set(temps).size).toBe(2);
    for (const t of temps) {
      expect(dirname(t)).toBe(dir);
      expect(t.endsWith('.tmp')).toBe(true);
      expect(t).not.toBe(`${file}.tmp`);
    }
  });

  it('creates the temp exclusively', () => {
    writeFileAtomicSync(join(dir, 'a.json'), 'x');
    expect(seen[0].flag).toBe('wx');
  });

  it('two writers on one target never share a temp file: each gets its own name, even from separate calls at the same moment', () => {
    const file = join(dir, 'a.json');
    // Interleave the two writers at the point that matters: B starts (and finishes) while A's temp exists.
    // The seam is the write itself: the first writer's temp is still on disk when the second one runs.
    const temps: string[] = [];
    let nested = false;
    const original = seen.push.bind(seen);
    seen.push = (...items) => {
      temps.push(items[0]!.path);
      if (!nested) {
        nested = true;
        // Runs after the mock recorded A's path but before A wrote it: B writes whole in between.
        writeFileAtomicSync(file, 'B'.repeat(5000));
      }
      return original(...items);
    };
    try {
      writeFileAtomicSync(file, 'A'.repeat(5000));
    } finally {
      seen.push = original;
    }
    expect(new Set(temps).size).toBe(2);
    expect(readFileSync(file, 'utf8')).toBe('A'.repeat(5000));
    expect(readdirSync(dir)).toEqual(['a.json']);
  });
});
