/**
 * Loads user-made colour scheme files from `<userData>/themes/*.json` (docs/design/ui-ux-revamp.md, package 18; the
 * format: docs/reference/colour-scheme-files.md). Read-only: this module never creates, changes or deletes a file in that
 * directory (Preferences' "Open folder" creates the empty directory itself when it is missing, nothing else).
 *
 * Bounds and refusals, each reported for the file with one line and the file skipped (never the whole load):
 * - the directory itself must be a real directory, not a link;
 * - at most MAX_USER_SCHEMES `.json` files are read, in name order; the rest are reported once;
 * - a file must be a regular file, not a link (opened with O_NOFOLLOW, then checked again on the open handle, so a
 *   file swapped for a link between the listing and the read is still refused), at most MAX_SCHEME_FILE_BYTES;
 * - its content is checked by the shared strict parser (`parseUserSchemeBytes`);
 * - an id another file already used is refused (the first by name wins).
 *
 * Every refused file is written to the app log once per load (source `settings`, event `scheme.file.invalid`), so the
 * Logs window shows it beside Preferences' list.
 */
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { MAX_USER_SCHEMES, setUserSchemes, type UserSchemeId } from '@shared/schemes';
import { MAX_SCHEME_FILE_BYTES, USER_SCHEMES_DIR, parseUserSchemeBytes, type UserSchemesState } from '@shared/userSchemes';
import { logger } from './logger';

/** The longest file name considered (longer names are reported, not read). */
const MAX_FILE_NAME = 128;

export function userSchemesDir(userData: string): string {
  return join(userData, USER_SCHEMES_DIR);
}

function errCode(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : undefined;
}

/** Read at most `max + 1` bytes of an open file (one more than allowed tells a file that grew past the cap). */
function readBounded(fd: number, max: number): Uint8Array {
  const buf = Buffer.alloc(max + 1);
  let total = 0;
  while (total < buf.length) {
    const n = readSync(fd, buf, total, buf.length - total, null);
    if (n === 0) break;
    total += n;
  }
  return buf.subarray(0, total);
}

function readSchemeFile(path: string): { bytes: Uint8Array } | { problem: string } {
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    return { problem: `could not be read (${errCode(err) ?? 'error'})` };
  }
  if (st.isSymbolicLink()) return { problem: 'is a link; links are not followed' };
  if (!st.isFile()) return { problem: 'is not a regular file' };
  if (st.size > MAX_SCHEME_FILE_BYTES) return { problem: `larger than ${MAX_SCHEME_FILE_BYTES / 1024} KiB` };
  let fd: number;
  try {
    // O_NOFOLLOW: a link put in place after the check above fails the open (ELOOP) instead of being followed.
    // O_NONBLOCK: a FIFO swapped in after the check opens at once and fails the fstat check below, instead of blocking main.
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch (err) {
    return { problem: errCode(err) === 'ELOOP' ? 'is a link; links are not followed' : `could not be read (${errCode(err) ?? 'error'})` };
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) return { problem: 'is not a regular file' };
    const bytes = readBounded(fd, MAX_SCHEME_FILE_BYTES);
    if (bytes.byteLength > MAX_SCHEME_FILE_BYTES) return { problem: `larger than ${MAX_SCHEME_FILE_BYTES / 1024} KiB` };
    return { bytes };
  } catch (err) {
    return { problem: `could not be read (${errCode(err) ?? 'error'})` };
  } finally {
    closeSync(fd);
  }
}

/** Read every scheme file in `dir` (pure of global state: {@link loadUserSchemes} applies the result). */
export function readUserSchemes(dir: string): UserSchemesState {
  const state: UserSchemesState = { dir, schemes: [], info: [], problems: [] };
  let dirStat;
  try {
    dirStat = lstatSync(dir);
  } catch (err) {
    // No directory: no user schemes, and nothing to report (it is optional).
    if (errCode(err) === 'ENOENT') return state;
    state.problems.push({ file: USER_SCHEMES_DIR, problem: `the folder could not be read (${errCode(err) ?? 'error'})` });
    return state;
  }
  if (dirStat.isSymbolicLink()) {
    state.problems.push({ file: USER_SCHEMES_DIR, problem: 'the folder is a link; links are not followed' });
    return state;
  }
  if (!dirStat.isDirectory()) {
    state.problems.push({ file: USER_SCHEMES_DIR, problem: 'is not a folder' });
    return state;
  }
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json') && !n.startsWith('.')).sort();
  } catch (err) {
    state.problems.push({ file: USER_SCHEMES_DIR, problem: `the folder could not be listed (${errCode(err) ?? 'error'})` });
    return state;
  }
  if (names.length > MAX_USER_SCHEMES) {
    state.problems.push({
      file: USER_SCHEMES_DIR,
      problem: `holds ${names.length} scheme files; only the first ${MAX_USER_SCHEMES} by name are read`,
    });
    names = names.slice(0, MAX_USER_SCHEMES);
  }
  const seen = new Map<UserSchemeId, string>();
  for (const name of names) {
    const file = name.length > MAX_FILE_NAME ? `${name.slice(0, MAX_FILE_NAME)}…` : name;
    if (name.length > MAX_FILE_NAME) {
      state.problems.push({ file, problem: `the file name is longer than ${MAX_FILE_NAME} characters` });
      continue;
    }
    const read = readSchemeFile(join(dir, name));
    if ('problem' in read) {
      state.problems.push({ file, problem: read.problem });
      continue;
    }
    const parsed = parseUserSchemeBytes(read.bytes, file);
    if (!parsed.ok) {
      state.problems.push({ file, problem: parsed.problem });
      continue;
    }
    const first = seen.get(parsed.info.id);
    if (first) {
      state.problems.push({ file, problem: `its id is already used by ${first}` });
      continue;
    }
    seen.set(parsed.info.id, file);
    state.schemes.push(parsed.record);
    state.info.push(parsed.info);
  }
  return state;
}

/** Problems already written to the log, so a reload with the same bad file does not write it again. */
let logged = new Set<string>();

/**
 * Read the directory, hold the schemes it has (the shared registry, which the window background and the settings'
 * legacy mirror read), and log each refused file once. Returns what Preferences shows.
 */
export function loadUserSchemes(dir: string): UserSchemesState {
  const state = readUserSchemes(dir);
  setUserSchemes(state.schemes);
  const now = new Set<string>();
  for (const p of state.problems) {
    const key = `${dir}\n${p.file}\n${p.problem}`;
    now.add(key);
    if (logged.has(key)) continue;
    logger.warn(`Colour scheme file ${p.file} was not loaded: ${p.problem}`, {
      source: 'settings',
      context: 'settings',
      event: 'scheme.file.invalid',
      fields: { file: p.file },
    });
  }
  logged = now;
  return state;
}

/** The directory, created if it is missing (Preferences' "Open folder"). Never touches a file in it. */
export function ensureUserSchemesDir(dir: string): void {
  try {
    const st = lstatSync(dir);
    // A link or a non-folder is never opened or followed (the loader refuses it too).
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('the themes folder is a link or not a folder; links are not followed');
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  mkdirSync(dir, { recursive: true });
}
