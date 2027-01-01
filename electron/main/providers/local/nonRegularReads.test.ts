import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { localExportFile } from './export';
import { localReadFile } from './reads';
import { localReadFileBytes } from './readFileBytes';

/**
 * A device (`/dev/zero`) or a named pipe reports size 0, so a size cap alone lets it through and its read never
 * ends. The provider reads decide from a stat that never opens, and refuse anything that is not a regular file.
 * Every test here is time-bounded so a regression fails instead of hanging the suite.
 */
let dir: string;
let fifo: string;
let fifoLink: string;
let zeroLink: string;
let plain: string;
let plainLink: string;
let sub: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cockpit-nonreg-'));
  fifo = join(dir, 'pipe');
  execFileSync('mkfifo', [fifo]);
  fifoLink = join(dir, 'pipe-link');
  symlinkSync(fifo, fifoLink);
  zeroLink = join(dir, 'zero-link');
  symlinkSync('/dev/zero', zeroLink);
  plain = join(dir, 'plain.txt');
  writeFileSync(plain, 'hello\n');
  plainLink = join(dir, 'plain-link');
  symlinkSync(plain, plainLink);
  sub = join(dir, 'sub');
  mkdirSync(sub);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** `getFile` does a SYNCHRONOUS read: it blocks the event loop, so it runs in a child that is killed on a timeout. */
function getFileInChild(path: string): { result: unknown; timedOut: boolean } {
  const files = resolve(__dirname, '../../git/files.ts');
  const r = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { getFile } from ${JSON.stringify(files)}; process.stdout.write(JSON.stringify(await getFile('/', ${JSON.stringify(path)})));`,
    ],
    { timeout: 1500, killSignal: 'SIGKILL', encoding: 'utf8', maxBuffer: 1 << 20 },
  );
  if (r.status !== 0) return { result: null, timedOut: true };
  return { result: JSON.parse(r.stdout), timedOut: false };
}

const REFUSED = { content: null, truncated: false, isBinary: false, sizeBytes: 0, notRegular: true };

describe('getFile (the working-tree text read)', () => {
  for (const [name, path] of [
    ['a named pipe', () => fifo],
    ['a symlink to a named pipe', () => fifoLink],
    ['a device', () => '/dev/zero'],
    ['a symlink to a device', () => zeroLink],
    ['a directory', () => sub],
  ] as const) {
    it(`refuses ${name} without reading it`, () => {
      const out = getFileInChild(path());
      expect(out.timedOut, 'the read blocked or never ended').toBe(false);
      expect(out.result).toEqual(REFUSED);
    });
  }

  it('still reads a regular file and a link to one', () => {
    for (const p of [plain, plainLink]) {
      const out = getFileInChild(p);
      expect(out.result).toMatchObject({ content: 'hello\n', sizeBytes: 6 });
      expect((out.result as { notRegular?: boolean }).notRegular).toBeUndefined();
    }
  });

  it('a missing path keeps the old not-found shape, not the refusal', () => {
    expect(getFileInChild(join(dir, 'gone')).result).toEqual({ content: null, truncated: false, isBinary: false, sizeBytes: 0 });
  });

  it('localReadFile reaches the same refusal', async () => {
    const res = await localReadFile(dir, 'sub');
    expect(res).toEqual(REFUSED);
  });
});

/** An async read of a writer-less FIFO waits forever: bound it. */
async function within<T>(p: Promise<T>, ms = 2000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, rej) => {
    timer = setTimeout(() => rej(new Error('did not answer in time (blocked)')), ms);
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

describe('readFileBytes (the capped byte read)', () => {
  it('keeps automatic image reads in the canonical worktree', async () => {
    writeFileSync(join(sub, 'image.png'), 'image bytes');
    symlinkSync(plain, join(sub, 'outside.png'));
    const opts = { worktreePath: sub, confineToWorktree: true };
    expect(await localReadFileBytes(dir, 'image.png', opts)).toMatchObject({ reason: null, exists: true });
    expect(await localReadFileBytes(dir, 'outside.png', opts)).toMatchObject({ reason: 'missing', bytesBase64: null });
    expect(await localReadFileBytes(dir, '../plain.txt', opts)).toMatchObject({ reason: 'missing', bytesBase64: null });
  });

  it('refuses a named pipe and a link to one with reason not-regular', async () => {
    for (const p of [fifo, fifoLink]) {
      expect(await within(localReadFileBytes(dir, p))).toEqual({ bytesBase64: null, sizeBytes: 0, exists: true, reason: 'not-regular' });
    }
  });

  it('refuses a symlink to a device (stat follows the link) without reading it', async () => {
    expect(await within(localReadFileBytes(dir, zeroLink))).toEqual({ bytesBase64: null, sizeBytes: 0, exists: true, reason: 'not-regular' });
  });

  it('still reads a regular file; a directory stays is-dir; a missing path stays missing', async () => {
    expect((await within(localReadFileBytes(dir, plainLink))).reason).toBeNull();
    expect((await within(localReadFileBytes(dir, sub))).reason).toBe('is-dir');
    expect((await within(localReadFileBytes(dir, join(dir, 'gone')))).reason).toBe('missing');
  });
});

describe('exportFile (Download)', () => {
  it('refuses a named pipe before opening it, and writes nothing', async () => {
    const dest = join(dir, 'out.bin');
    await expect(within(localExportFile(dir, fifo, dest))).rejects.toThrow(/not a regular file/);
    await expect(within(localExportFile(dir, zeroLink, dest))).rejects.toThrow(/not a regular file/);
    await expect(within(localExportFile(dir, plain, dest))).resolves.toBeUndefined();
  });
});
