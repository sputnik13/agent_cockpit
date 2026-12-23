/**
 * The verified backup before the first step-4 migration (P4.1, plan section 2.5 amended by section 7):
 * unique directory per attempt, VACUUM INTO a partial name, verification before anything is migrated,
 * manifest last, leftovers kept and never reused, nothing ever overwritten or deleted.
 */
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { migrations } from './migrations';
import { runMigrations } from './sqlite';
import { addProjectOn } from './projects';
import { createNoteOn } from './notes';
import {
  BACKUP_DIR_PREFIX,
  BACKUP_MANIFEST,
  StoreBackupError,
  backupRequiredOn,
  latestCompleteBackup,
  listIncompleteBackups,
  takeStep4Backup,
  type BackupManifest,
  type BackupStep,
} from './backup';

type DB = Database.Database;

function dbUsable(): boolean {
  try {
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}

const describeDb = dbUsable() ? describe : describe.skip;
const OLDER = migrations.filter((m) => m.version < '0015');
const sha = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

function dump(db: DB): Record<string, unknown[]> {
  const out: Record<string, unknown[]> = {};
  const tables = db
    .prepare<[], { name: string }>(`SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`)
    .all()
    .map((r) => r.name);
  for (const t of tables) out[t] = db.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all();
  return out;
}

describeDb('step-4 backup', () => {
  let root: string;
  let profile: string;
  let db: DB;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ac-backup-'));
    profile = join(root, "Agent Cockpit it's");
    mkdirSync(profile);
    db = new Database(join(profile, 'store.db'));
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    runMigrations(db, OLDER);
    const p = addProjectOn(db, { label: 'a b#c', connection: { kind: 'local', rootPath: '/a b#c' } });
    createNoteOn(db, { projectId: p.id, targetKind: 'project', targetId: '', body: 'n' });
    writeFileSync(join(profile, 'config.json'), '{"fontSize":13}\n');
    writeFileSync(join(profile, 'agent-pane-resume.json'), '{"version":1,"profiles":{}}\n');
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  const take = (beforeStep?: (s: BackupStep, ctx: { dir: string; partialDb: string }) => void) =>
    takeStep4Backup({ db, userDataDir: profile, appVersion: '9.9.9', now: () => new Date('2026-12-21T10:00:00.123Z'), beforeStep });

  it('is required only for a profile with recorded migrations and no 0015', () => {
    const fresh = new Database(':memory:');
    expect(backupRequiredOn(fresh)).toBe(false);
    fresh.exec(`CREATE TABLE migrations (version TEXT PRIMARY KEY, applied_at TEXT)`);
    expect(backupRequiredOn(fresh)).toBe(false);
    fresh.close();
    expect(backupRequiredOn(db)).toBe(true);
    runMigrations(db);
    expect(backupRequiredOn(db)).toBe(false);
  });

  it('writes a verified copy of the database and the profile files, manifest last', () => {
    const before = dump(db);
    const { dir, manifest } = take();
    expect(dir.startsWith(join(profile, 'backups', `${BACKUP_DIR_PREFIX}20261221T100000Z-`))).toBe(true);
    expect(readdirSync(dir).sort()).toEqual([BACKUP_MANIFEST, 'agent-pane-resume.json', 'config.json', 'store.db']);
    const onDisk = JSON.parse(readFileSync(join(dir, BACKUP_MANIFEST), 'utf8')) as BackupManifest;
    expect(onDisk).toEqual(manifest);
    expect(manifest).toMatchObject({
      format: 1,
      kind: 'pre-host-project-model',
      appVersion: '9.9.9',
      createdAt: '2026-12-21T10:00:00.123Z',
      migrationsBefore: OLDER.map((m) => m.version),
      store: { file: 'store.db', integrity: 'ok', sha256: sha(join(dir, 'store.db')) },
      files: { 'agent-permissions.json': null },
    });
    expect(manifest.store.tables.agent_cockpit_projects).toBe(1);
    expect(manifest.files['config.json']).toEqual({ sha256: sha(join(profile, 'config.json')), bytes: 16 });
    expect(sha(join(dir, 'agent-pane-resume.json'))).toBe(sha(join(profile, 'agent-pane-resume.json')));
    const copy = new Database(join(dir, 'store.db'), { readonly: true });
    expect(dump(copy)).toEqual(before);
    copy.close();
    expect(dump(db)).toEqual(before); // the source is untouched
    expect(listIncompleteBackups(profile)).toEqual([]);
  });

  it('every attempt gets its own directory; an earlier backup is never touched', () => {
    const first = take();
    const firstManifest = sha(join(first.dir, BACKUP_MANIFEST));
    const second = take();
    expect(second.dir).not.toBe(first.dir);
    expect(sha(join(first.dir, BACKUP_MANIFEST))).toBe(firstManifest);
  });

  it('the latest complete backup is the one finished last, not the one whose name sorts last', () => {
    expect(latestCompleteBackup(profile)).toBeNull();
    const first = take();
    // A clock that went back: the second attempt's name sorts before the first.
    const second = takeStep4Backup({ db, userDataDir: profile, appVersion: '9.9.9', now: () => new Date('2026-12-21T09:00:00.000Z') });
    expect(second.dir < first.dir).toBe(true);
    expect(latestCompleteBackup(profile)).toBe(second.dir);
    // An incomplete attempt is never the latest complete backup.
    try {
      take((step) => {
        if (step === 'manifest') throw new Error('injected');
      });
    } catch {
      // expected
    }
    expect(latestCompleteBackup(profile)).toBe(second.dir);
  });

  it('a copy that does not match the source fails verification; the attempt is left incomplete and the next one starts fresh', () => {
    let error: unknown;
    try {
      take((step, ctx) => {
        if (step !== 'verify') return;
        const copy = new Database(ctx.partialDb);
        copy.exec('DELETE FROM agent_cockpit_notes');
        copy.close();
      });
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(StoreBackupError);
    expect(error).toMatchObject({ step: 'verify' });
    const leftover = (error as StoreBackupError).dir!;
    expect(readdirSync(leftover)).toEqual(['store.db.partial']);
    expect(listIncompleteBackups(profile)).toEqual([leftover]);
    const ok = take();
    expect(ok.dir).not.toBe(leftover);
    expect(readdirSync(leftover)).toEqual(['store.db.partial']); // kept, not reused or deleted
  });

  it('a write to the profile while it is copied fails the backup', () => {
    expect(() =>
      take((step) => {
        if (step === 'vacuum') addProjectOn(db, { label: 'late', connection: { kind: 'local', rootPath: '/late' } });
      }),
    ).toThrow(expect.objectContaining({ step: 'vacuum', message: expect.stringContaining('changed while it was being copied') }));
  });

  it.each(['prepare', 'vacuum', 'verify', 'finalize', 'copy-files', 'manifest'] as const)(
    'a failure at %s throws StoreBackupError naming the step and leaves no manifest',
    (failAt) => {
      let error: StoreBackupError | null = null;
      try {
        take((step) => {
          if (step === failAt) throw new Error('injected');
        });
      } catch (err) {
        error = err as StoreBackupError;
      }
      expect(error).toBeInstanceOf(StoreBackupError);
      expect(error!.step).toBe(failAt);
      expect(existsSync(join(error!.dir!, BACKUP_MANIFEST))).toBe(false);
    },
  );

  it('a directory it cannot create fails at prepare with no directory', () => {
    writeFileSync(join(profile, 'backups'), 'not a directory');
    expect(() => take()).toThrow(expect.objectContaining({ step: 'prepare', dir: null }));
  });
});
