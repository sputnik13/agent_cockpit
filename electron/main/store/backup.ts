/**
 * The verified backup taken before the first host and project model migration (docs/DESIGN.md
 * "Projects and windows (persisted data)").
 *
 * Taken by `getDb()` once, when the profile's `store.db` has recorded migrations but not
 * {@link STEP4_FIRST_MIGRATION}; a fresh profile has nothing to back up. Layout:
 *
 *   <userData>/backups/pre-host-project-model-<UTC>-<pid>-<random>/
 *     store.db                 VACUUM INTO copy, verified (renamed from store.db.partial)
 *     config.json              byte copies of the three JSON files the profile has
 *     agent-pane-resume.json   (a file the profile does not have is recorded as absent)
 *     agent-permissions.json
 *     MANIFEST.json            written LAST: sha256 and size of every copy, table row counts,
 *                              the migrations recorded before, the app version
 *
 * Rules:
 * - A backup directory is complete only when it has `MANIFEST.json`. A directory without one is a
 *   partial leftover of an attempt that stopped (a crash, a failed check): it is never read, reused,
 *   overwritten or deleted; it is logged ({@link listIncompleteBackups}).
 * - Every attempt writes into a NEW directory whose name is unique per attempt, created with a
 *   non-recursive mkdir (fails if it exists), so `VACUUM INTO` (which refuses an existing target) never
 *   meets a leftover and no backup is ever overwritten.
 * - Verified before anything is migrated: the copy opens read-only, `PRAGMA integrity_check` is `ok`,
 *   its schema and every table's row count equal the source's, and the source's counts did not change
 *   while the copy was taken; each JSON copy's sha256 equals the bytes read. Any failure throws
 *   {@link StoreBackupError} and `getDb()` migrates nothing.
 * - Backups are never deleted automatically. The directory is recorded in `agent_cockpit_model_meta`
 *   after the migrations commit.
 * - It runs in the profile the build normally uses and never creates, replaces or deletes a profile.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { STEP4_FIRST_MIGRATION } from './migrations';

type DB = Database.Database;

/** Name prefix of every step-4 backup directory under `<userData>/backups`. */
export const BACKUP_DIR_PREFIX = 'pre-host-project-model-';
/** The profile files copied beside the database. */
export const BACKUP_FILES = ['config.json', 'agent-pane-resume.json', 'agent-permissions.json'] as const;
export const BACKUP_MANIFEST = 'MANIFEST.json';
const PARTIAL_DB = 'store.db.partial';

export type BackupStep = 'prepare' | 'vacuum' | 'verify' | 'finalize' | 'copy-files' | 'manifest';

export class StoreBackupError extends Error {
  readonly step: BackupStep;
  /** The attempt's directory (left in place, incomplete); null when it was not created. */
  readonly dir: string | null;
  constructor(step: BackupStep, dir: string | null, reason: string) {
    super(`backup before the host/project model migration failed (${step}): ${reason}`);
    this.name = 'StoreBackupError';
    this.step = step;
    this.dir = dir;
  }
}

export interface FileCopy {
  sha256: string;
  bytes: number;
}

export interface BackupManifest {
  format: 1;
  kind: 'pre-host-project-model';
  createdAt: string;
  appVersion: string;
  migrationsBefore: string[];
  store: FileCopy & { file: 'store.db'; integrity: 'ok'; tables: Record<string, number> };
  /** Each profile file's copy, or null when the profile does not have it. */
  files: Record<(typeof BACKUP_FILES)[number], FileCopy | null>;
}

export interface BackupResult {
  dir: string;
  manifest: BackupManifest;
}

export interface BackupOptions {
  db: DB;
  userDataDir: string;
  appVersion: string;
  now?: () => Date;
  /** Test seam: called before each step with the attempt's paths. */
  beforeStep?: (step: BackupStep, ctx: { dir: string; partialDb: string }) => void;
}

/** True when the database has recorded migrations but not the first step-4 one. */
export function backupRequiredOn(db: DB): boolean {
  const table = db
    .prepare<[], { n: number }>(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'migrations'`)
    .get();
  if (!table || table.n === 0) return false;
  const rows = db.prepare<[], { version: string }>('SELECT version FROM migrations').all();
  return rows.length > 0 && !rows.some((r) => r.version === STEP4_FIRST_MIGRATION);
}

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

function rowCounts(db: DB): Record<string, number> {
  const names = db
    .prepare<[], { name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`)
    .all()
    .map((r) => r.name);
  const out: Record<string, number> = {};
  for (const name of names) {
    out[name] = db.prepare<[], { n: number }>(`SELECT COUNT(*) AS n FROM "${name.replace(/"/g, '""')}"`).get()!.n;
  }
  return out;
}

function schemaOf(db: DB): string {
  return JSON.stringify(
    db.prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name`).all(),
  );
}

const sameJson = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

function compactUtc(d: Date): string {
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

/** Create a new, uniquely named attempt directory (never an existing one). */
function createAttemptDir(root: string, now: Date): string {
  mkdirSync(root, { recursive: true });
  let lastError: unknown = null;
  for (let i = 0; i < 5; i += 1) {
    const dir = join(root, `${BACKUP_DIR_PREFIX}${compactUtc(now)}-${process.pid}-${randomBytes(4).toString('hex')}`);
    try {
      mkdirSync(dir); // not recursive: fails when the name exists
      return dir;
    } catch (err) {
      lastError = err;
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') break;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** Read a profile file's bytes, or null when the profile does not have it. */
function readIfPresent(file: string): Buffer | null {
  try {
    return readFileSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/** Write `bytes` to a new file (never over an existing one) and check what landed. */
function writeNew(file: string, bytes: Buffer): FileCopy {
  writeFileSync(file, bytes, { flag: 'wx' });
  const written = readFileSync(file);
  const copy = { sha256: sha256(bytes), bytes: bytes.length };
  if (sha256(written) !== copy.sha256) throw new Error(`${file}: the copy differs from the source bytes`);
  return copy;
}

/** Take and verify the step-4 backup. Throws {@link StoreBackupError}; the caller then migrates nothing. */
export function takeStep4Backup(opts: BackupOptions): BackupResult {
  const { db, userDataDir } = opts;
  const now = (opts.now ?? (() => new Date()))();
  let step: BackupStep = 'prepare';
  let dir: string | null = null;
  try {
    dir = createAttemptDir(join(userDataDir, 'backups'), now);
    const partialDb = join(dir, PARTIAL_DB);
    const at = (s: BackupStep) => {
      step = s;
      opts.beforeStep?.(s, { dir: dir!, partialDb });
    };
    at('prepare');
    const migrationsBefore = db
      .prepare<[], { version: string }>('SELECT version FROM migrations ORDER BY version')
      .all()
      .map((r) => r.version);
    const countsBefore = rowCounts(db);
    const schemaBefore = schemaOf(db);

    at('vacuum');
    // A bound path: no quoting of the profile path (it has spaces). VACUUM INTO refuses an existing
    // target; the attempt directory is new, so it never has one.
    db.prepare('VACUUM INTO ?').run(partialDb);
    const countsAfter = rowCounts(db);
    if (!sameJson(countsBefore, countsAfter)) {
      throw new Error('the profile changed while it was being copied (another process wrote it); try again');
    }

    at('verify');
    const copy = new Database(partialDb, { readonly: true, fileMustExist: true });
    try {
      const integrity = copy.pragma('integrity_check', { simple: true });
      if (integrity !== 'ok') throw new Error(`the copy fails its integrity check: ${String(integrity)}`);
      if (schemaOf(copy) !== schemaBefore) throw new Error('the copy has a different schema');
      const copyCounts = rowCounts(copy);
      if (!sameJson(copyCounts, countsBefore)) {
        throw new Error(`the copy's row counts differ: ${JSON.stringify(copyCounts)} vs ${JSON.stringify(countsBefore)}`);
      }
    } finally {
      copy.close();
    }

    at('finalize');
    const finalDb = join(dir, 'store.db');
    if (existsSync(finalDb)) throw new Error('store.db already exists in a new backup directory');
    renameSync(partialDb, finalDb);
    const dbBytes = readFileSync(finalDb);

    at('copy-files');
    const files = {} as BackupManifest['files'];
    for (const name of BACKUP_FILES) {
      const bytes = readIfPresent(join(userDataDir, name));
      files[name] = bytes === null ? null : writeNew(join(dir, name), bytes);
    }

    at('manifest');
    const manifest: BackupManifest = {
      format: 1,
      kind: 'pre-host-project-model',
      createdAt: now.toISOString(),
      appVersion: opts.appVersion,
      migrationsBefore,
      store: { file: 'store.db', sha256: sha256(dbBytes), bytes: dbBytes.length, integrity: 'ok', tables: countsBefore },
      files,
    };
    const partialManifest = join(dir, `${BACKUP_MANIFEST}.partial`);
    writeFileSync(partialManifest, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });
    renameSync(partialManifest, join(dir, BACKUP_MANIFEST));
    return { dir, manifest };
  } catch (err) {
    if (err instanceof StoreBackupError) throw err;
    throw new StoreBackupError(step, dir, err instanceof Error ? err.message : String(err));
  }
}

function backupDirs(userDataDir: string, complete: boolean): string[] {
  const root = join(userDataDir, 'backups');
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(BACKUP_DIR_PREFIX) && existsSync(join(root, n, BACKUP_MANIFEST)) === complete)
    .sort()
    .map((n) => join(root, n));
}

/** Step-4 backup directories without a manifest: leftovers of attempts that stopped. Never deleted. */
export function listIncompleteBackups(userDataDir: string): string[] {
  return backupDirs(userDataDir, false);
}

/**
 * The newest complete step-4 backup (by when its manifest was written; names carry the time only to the
 * second), or null. Used to record the backup when the start that took it stopped before recording it (a
 * later migration failed, and the retry has no backup to take since 0015 is already applied).
 */
export function latestCompleteBackup(userDataDir: string): string | null {
  let best: { dir: string; at: bigint } | null = null;
  for (const dir of backupDirs(userDataDir, true)) {
    try {
      const at = statSync(join(dir, BACKUP_MANIFEST), { bigint: true }).mtimeNs;
      if (best === null || at >= best.at) best = { dir, at };
    } catch {
      // A manifest that vanished between the listing and the stat: not a candidate.
    }
  }
  return best?.dir ?? null;
}
