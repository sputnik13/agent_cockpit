import { app } from 'electron';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import Database from 'better-sqlite3';
import { migrations, type Migration } from './migrations';
import {
  backupRequiredOn,
  latestCompleteBackup,
  listIncompleteBackups,
  takeStep4Backup,
  type BackupResult,
} from './backup';
import { MODEL_META_KEYS, getModelMetaOn, setModelMetaOn } from './modelMeta';
import { logger } from '../logger';

type DB = Database.Database;

let dbInstance: DB | null = null;

/**
 * Open the profile's store and bring it up to date. Before the first step-4 migration is applied to a
 * profile that has data, a verified backup is taken (./backup.ts); when it fails this throws
 * `StoreBackupError`, closes the database and migrates nothing (the caller offers Retry and Quit).
 */
export function getDb(): DB {
  if (dbInstance) return dbInstance;

  const userData = app.getPath('userData');
  mkdirSync(userData, { recursive: true });
  const dbPath = join(userData, 'store.db');

  const db = new Database(dbPath);
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');

    let backup: BackupResult | null = null;
    if (backupRequiredOn(db)) {
      for (const leftover of listIncompleteBackups(userData)) {
        logger.warn(`incomplete store backup left by an earlier attempt (kept, not used): ${leftover}`, 'store');
      }
      backup = takeStep4Backup({ db, userDataDir: userData, appVersion: app.getVersion() });
      logger.info(`store backed up before the host/project model migration: ${backup.dir}`, 'store');
    }

    runMigrations(db);

    // Record where the backup is, once. A start that took it but stopped at a later migration did not
    // record it, and the retry takes none (0015 is applied), so the newest complete one is recorded then.
    // Nothing is written when there is no backup (a fresh profile) or it is already recorded.
    try {
      if (getModelMetaOn(db, MODEL_META_KEYS.backupDir) === null) {
        const dir = backup?.dir ?? latestCompleteBackup(userData);
        if (dir !== null) setModelMetaOn(db, MODEL_META_KEYS.backupDir, dir);
      }
    } catch (err) {
      // The backup itself is complete (its manifest is on disk); only the pointer to it is missing.
      logger.warn(`could not record the store backup location: ${String(err)}`, 'store');
    }
  } catch (err) {
    db.close();
    throw err;
  }

  dbInstance = db;
  return db;
}

export function closeDb(): void {
  if (dbInstance) {
    dbInstance.close();
    dbInstance = null;
  }
}

/**
 * Apply every migration of `list` not yet recorded in `migrations`, in order, each
 * in its own transaction. A recorded version the list does not know (written by a
 * newer build) is ignored, which is what lets an older build open a newer profile.
 */
export function runMigrations(db: DB, list: readonly Migration[] = migrations): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  const applied = new Set(
    db
      .prepare<[], { version: string }>('SELECT version FROM migrations')
      .all()
      .map((r) => r.version),
  );

  const insertMigration = db.prepare('INSERT INTO migrations (version) VALUES (?)');
  for (const m of list) {
    if (applied.has(m.version)) continue;
    db.transaction(() => {
      db.exec(m.sql);
      insertMigration.run(m.version);
    })();
  }
}
