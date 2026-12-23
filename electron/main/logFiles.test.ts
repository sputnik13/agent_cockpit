import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { logFilePaths, MAX_FILE_BYTES, MAX_READ_LIMIT, readEarlierEntries, readTail, type LogFileLocation, type ReadTail } from './logFiles';

let dir: string;
let loc: LogFileLocation;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ac-logfiles-'));
  loc = { dir, fileName: 'main.log', maxFiles: 3 };
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** An older build's line: no source. */
const oldLine = (ts: string, message: string, context?: string): string =>
  JSON.stringify({ ts, level: 'info', ...(context ? { context } : {}), message });
/** This build's line. */
const newLine = (ts: string, message: string): string =>
  JSON.stringify({ ts, level: 'debug', message, source: 'watch', event: 'watch.refresh', scope: { project: 'p1' } });
const write = (name: string, lines: string[]): void => writeFileSync(join(dir, name), lines.join('\n') + '\n');
const ts = (s: number): string => `2026-12-19T10:00:${String(s).padStart(2, '0')}.000Z`;

describe('readEarlierEntries', () => {
  it('reads old-format and new-format lines from the same file', async () => {
    write('main.log', [oldLine(ts(1), 'from an older build', 'remote-connect'), newLine(ts(2), 'from this build')]);
    const r = await readEarlierEntries({ limit: 10 }, loc);
    expect(r.reachedStart).toBe(true);
    expect(r.entries).toEqual([
      { ts: ts(1), level: 'info', message: 'from an older build', context: 'remote-connect', source: 'connection' },
      { ts: ts(2), level: 'debug', message: 'from this build', source: 'watch', event: 'watch.refresh', scope: { project: 'p1' } },
    ]);
  });

  it('returns only what is older than the view, skipping what it already holds at the same time', async () => {
    write('main.log', [oldLine(ts(1), 'a'), oldLine(ts(2), 'b'), oldLine(ts(3), 'c1'), oldLine(ts(3), 'c2'), oldLine(ts(4), 'd')]);
    // The view holds c2 and d: its oldest is at ts(3), and it holds one entry at that time.
    const r = await readEarlierEntries({ before: { ts: ts(3), skip: 1 }, limit: 10 }, loc);
    expect(r.entries.map((e) => e.message)).toEqual(['a', 'b', 'c1']);
    expect(r.reachedStart).toBe(true);
  });

  it('is bounded by the limit and says when more is left', async () => {
    write('main.log', Array.from({ length: 10 }, (_, i) => oldLine(ts(i), `m${i}`)));
    const first = await readEarlierEntries({ limit: 4 }, loc);
    expect(first.entries.map((e) => e.message)).toEqual(['m6', 'm7', 'm8', 'm9']);
    expect(first.reachedStart).toBe(false);
    const second = await readEarlierEntries({ before: { ts: ts(6), skip: 1 }, limit: 6 }, loc);
    expect(second.entries.map((e) => e.message)).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
    expect(second.reachedStart).toBe(true);
  });

  it('continues into the rotated files, newest first', async () => {
    write('main.log.2', [oldLine(ts(1), 'oldest')]);
    write('main.log.1', [oldLine(ts(2), 'older'), 'garbage line', '']);
    write('main.log', [oldLine(ts(3), 'current')]);
    const r = await readEarlierEntries({ before: { ts: ts(3), skip: 1 }, limit: 10 }, loc);
    expect(r.entries.map((e) => e.message)).toEqual(['oldest', 'older']);
    expect(r.reachedStart).toBe(true);
    // At the limit with an older rotated file still to read: more is left.
    const partial = await readEarlierEntries({ before: { ts: ts(3), skip: 1 }, limit: 1 }, loc);
    expect(partial.entries.map((e) => e.message)).toEqual(['older']);
    expect(partial.reachedStart).toBe(false);
  });

  it('a missing file is an empty history, not an error', async () => {
    const r = await readEarlierEntries({ limit: 10 }, loc);
    expect(r).toEqual({ entries: [], reachedStart: true });
  });

  it('rejects when the file cannot be read', async () => {
    write('main.log', [oldLine(ts(1), 'a')]);
    if (process.getuid?.() === 0) return; // root reads anything
    chmodSync(join(dir, 'main.log'), 0o000);
    await expect(readEarlierEntries({ limit: 10 }, loc)).rejects.toThrow();
  });

  it('rejects before the sink has started', async () => {
    await expect(readEarlierEntries({ limit: 10 }, null)).rejects.toThrow(/not set up/);
  });
});

describe('bounded reads', () => {
  it('reads at most MAX_FILE_BYTES of a file, and a cut file ends the reachable history', async () => {
    const asked: Array<[string, number]> = [];
    const read: ReadTail = async (path, maxBytes) => {
      asked.push([path, maxBytes]);
      if (path.endsWith('main.log')) return { text: [oldLine(ts(5), 'tail-a'), oldLine(ts(6), 'tail-b')].join('\n'), truncated: true };
      return { text: oldLine(ts(1), 'in an older file'), truncated: false };
    };
    const r = await readEarlierEntries({ limit: 10 }, loc, read);
    expect(r.entries.map((e) => e.message)).toEqual(['tail-a', 'tail-b']);
    expect(r.reachedStart).toBe(true);
    // The older rotation is never read past a cut file.
    expect(asked).toEqual([[join(dir, 'main.log'), MAX_FILE_BYTES]]);
  });

  it(`never returns more than MAX_READ_LIMIT entries`, async () => {
    const lines = Array.from({ length: MAX_READ_LIMIT + 500 }, (_, i) => oldLine(ts(i % 60), `m${i}`)).join('\n');
    const read: ReadTail = async (path) => (path.endsWith('main.log') ? { text: lines, truncated: false } : null);
    const r = await readEarlierEntries({ limit: 1_000_000 }, loc, read);
    expect(r.entries).toHaveLength(MAX_READ_LIMIT);
    expect(r.entries.at(-1)!.message).toBe(`m${MAX_READ_LIMIT + 499}`);
    expect(r.reachedStart).toBe(false);
  });

  it('readTail returns a whole small file, and only the last bytes of a larger one without its cut first line', async () => {
    write('main.log', ['first line', 'second line', 'third line']);
    const path = join(dir, 'main.log');
    expect(await readTail(path, 1024)).toEqual({ text: 'first line\nsecond line\nthird line\n', truncated: false });
    // The last 15 bytes start inside "second line": that partial line is dropped.
    expect(await readTail(path, 15)).toEqual({ text: 'third line\n', truncated: true });
    expect(await readTail(join(dir, 'missing.log'), 1024)).toBeNull();
  });
});

describe('logFilePaths', () => {
  it('lists the active file then each rotation', () => {
    expect(logFilePaths({ dir: '/l', fileName: 'main.log', maxFiles: 2 })).toEqual(['/l/main.log', '/l/main.log.1', '/l/main.log.2']);
  });
});
