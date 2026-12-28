/**
 * The npm tarball reader for the downloaded Claude Agent SDK: Node's zlib and a small ustar reader, nothing run and no
 * dependency. Only regular files and directories under `package/` are accepted; everything is read and checked in
 * memory (bounded: the gunzip output is capped) before one byte is written, and each file is written with `wx` into a
 * directory this run just made, so nothing can be redirected through an existing path.
 *
 * Refused (the whole archive): a link of any kind (symbolic or hard), a device, FIFO or any other entry type; an
 * absolute path, a drive letter, a backslash, a `.`/`..`/empty segment, a control character, a path outside
 * `package/`; a duplicate path (also by case, which a macOS volume would merge); too many entries; a file or a total
 * over the caps; a header whose checksum is wrong; an archive that ends early.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

export interface TarLimits {
  maxEntries: number;
  maxFileBytes: number;
  maxUnpackedBytes: number;
}

const MiB = 1024 * 1024;
export const TAR_LIMITS: TarLimits = { maxEntries: 2000, maxFileBytes: 32 * MiB, maxUnpackedBytes: 64 * MiB };

/** The archive is not one the app installs (the message says why; it never holds file content). */
export class TarRefused extends Error {}

export interface TarEntry {
  /** Relative to the package root (`package/` removed), `/`-separated. */
  path: string;
  type: 'file' | 'dir';
  data: Buffer;
}

const BLOCK = 512;
const MAX_DEPTH = 32;

/** Printable text of a refused name for the message: no control characters, bounded. */
const shown = (name: string): string =>
  // eslint-disable-next-line no-control-regex -- control characters are what is replaced
  JSON.stringify(name.replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, 120));

function cstr(buf: Buffer, start: number, len: number): string {
  const field = buf.subarray(start, start + len);
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
}

function octal(field: Buffer, what: string): number {
  // The base-256 form (high bit set) is for sizes no package of this kind has.
  if ((field[0]! & 0x80) !== 0) throw new TarRefused(`unsupported ${what} encoding`);
  const t = cstr(field, 0, field.length).trim();
  if (t === '') return 0;
  if (!/^[0-7]+$/.test(t)) throw new TarRefused(`malformed ${what}`);
  return parseInt(t, 8);
}

function checksumOk(h: Buffer): boolean {
  const stored = octal(h.subarray(148, 156), 'header checksum');
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i]!;
  return sum === stored;
}

/** The records of a pax extended header (`<len> <key>=<value>\n`). */
function paxRecords(data: Buffer): Map<string, string> {
  const out = new Map<string, string>();
  let off = 0;
  while (off < data.length) {
    const space = data.indexOf(0x20, off);
    if (space === -1) break;
    const len = parseInt(data.subarray(off, space).toString('ascii'), 10);
    if (!Number.isSafeInteger(len) || len <= 0 || off + len > data.length) throw new TarRefused('malformed pax header');
    const record = data.subarray(space + 1, off + len - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq > 0) out.set(record.slice(0, eq), record.slice(eq + 1));
    off += len;
  }
  return out;
}

const TYPE_NAMES: Record<string, string> = {
  '1': 'hard link',
  '2': 'symbolic link',
  '3': 'character device',
  '4': 'block device',
  '6': 'FIFO',
  '7': 'contiguous file',
  K: 'long link name',
};

/** The entry's path inside the package, or a refusal. */
export function packagePath(raw: string, dir: boolean): string {
  // eslint-disable-next-line no-control-regex -- control characters are refused
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) throw new TarRefused(`a control character or backslash in ${shown(raw)}`);
  if (raw.startsWith('/') || /^[A-Za-z]:/.test(raw)) throw new TarRefused(`an absolute path ${shown(raw)}`);
  const p = dir && raw.endsWith('/') ? raw.slice(0, -1) : raw;
  const parts = p.split('/');
  if (parts[0] !== 'package') throw new TarRefused(`an entry outside package/ ${shown(raw)}`);
  const rest = parts.slice(1);
  if (rest.length === 0) {
    if (dir) return '';
    throw new TarRefused(`an entry outside package/ ${shown(raw)}`);
  }
  if (rest.length > MAX_DEPTH) throw new TarRefused(`a path nested too deeply ${shown(raw)}`);
  for (const seg of rest) {
    if (seg === '' || seg === '.' || seg === '..') throw new TarRefused(`a path that leaves the package ${shown(raw)}`);
    if (Buffer.byteLength(seg) > 255) throw new TarRefused(`a name too long ${shown(raw)}`);
  }
  return rest.join('/');
}

/** Every entry of the gzipped npm tarball, checked; throws {@link TarRefused} for anything the app does not install. */
export function readPackageTarball(tgz: Buffer, limits: TarLimits = TAR_LIMITS): TarEntry[] {
  let tar: Buffer;
  try {
    // Headers and padding on top of the content cap: a gzip bomb stops here, never in memory.
    tar = gunzipSync(tgz, { maxOutputLength: limits.maxUnpackedBytes + (limits.maxEntries + 4) * BLOCK * 3 });
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (err instanceof RangeError || code === 'ERR_BUFFER_TOO_LARGE') throw new TarRefused('the package unpacks to more than the size limit');
    throw new TarRefused('the download is not a gzip archive (or it is truncated)');
  }
  const entries: TarEntry[] = [];
  const seen = new Map<string, 'file' | 'dir'>();
  let total = 0;
  let count = 0;
  let paxPath: string | null = null;
  let longName: string | null = null;
  let off = 0;
  for (;;) {
    if (off + BLOCK > tar.length) throw new TarRefused('the archive ends early');
    const h = tar.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) break;
    if (!checksumOk(h)) throw new TarRefused('a header checksum is wrong (the archive is damaged)');
    const type = h[156] === 0 ? '0' : String.fromCharCode(h[156]!);
    const size = octal(h.subarray(124, 136), 'size');
    const start = off + BLOCK;
    if (start + size > tar.length) throw new TarRefused('the archive ends early');
    const data = tar.subarray(start, start + size);
    off = start + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') {
      const records = paxRecords(data);
      if (records.has('size') || records.has('linkpath')) throw new TarRefused('an unsupported pax header');
      paxPath = records.get('path') ?? null;
      continue;
    }
    if (type === 'g') continue;
    if (type === 'L') {
      if (size > 4096) throw new TarRefused('a long name too long');
      longName = cstr(data, 0, data.length);
      continue;
    }
    const ustar = h.subarray(257, 262).toString('ascii') === 'ustar';
    const name = cstr(h, 0, 100);
    const prefix = ustar ? cstr(h, 345, 155) : '';
    const full = paxPath ?? longName ?? (prefix ? `${prefix}/${name}` : name);
    paxPath = null;
    longName = null;
    if (type !== '0' && type !== '5') throw new TarRefused(`a ${TYPE_NAMES[type] ?? `type ${shown(type)}`} entry ${shown(full)}`);
    if (++count > limits.maxEntries) throw new TarRefused(`more than ${limits.maxEntries} entries`);
    const dir = type === '5';
    const path = packagePath(full, dir);
    const key = path.toLowerCase();
    const before = seen.get(key);
    if (dir) {
      if (size !== 0) throw new TarRefused(`a directory with content ${shown(full)}`);
      if (before === 'file') throw new TarRefused(`a duplicate entry ${shown(full)}`);
      seen.set(key, 'dir');
      if (path !== '') entries.push({ path, type: 'dir', data: Buffer.alloc(0) });
      continue;
    }
    if (before) throw new TarRefused(`a duplicate entry ${shown(full)}`);
    if (size > limits.maxFileBytes) throw new TarRefused(`a file over the size limit ${shown(full)}`);
    total += size;
    if (total > limits.maxUnpackedBytes) throw new TarRefused('the package unpacks to more than the size limit');
    seen.set(key, 'file');
    entries.push({ path, type: 'file', data: Buffer.from(data) });
  }
  return entries;
}

/**
 * Write checked entries into `dest`, a directory this run created and that is empty. Files are `0644` (nothing of the
 * package is executable) and written with `wx`.
 */
export function writeEntries(entries: readonly TarEntry[], dest: string): void {
  const root = resolve(dest);
  for (const e of entries) {
    const target = resolve(join(root, ...e.path.split('/')));
    // Already refused by `packagePath`; checked again where the path is used.
    if (!target.startsWith(root + sep)) throw new TarRefused(`a path that leaves the package ${shown(e.path)}`);
    if (e.type === 'dir') {
      mkdirSync(target, { recursive: true, mode: 0o755 });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
    writeFileSync(target, e.data, { flag: 'wx', mode: 0o644 });
  }
}
