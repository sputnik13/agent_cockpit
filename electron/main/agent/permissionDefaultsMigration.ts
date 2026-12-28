/**
 * The one-time conversion of a profile's stored agent permission defaults from the earlier shipped default (Ask) to
 * the present one (Auto). The owner's decision; docs/DESIGN.md "Agent permission defaults (persisted data)".
 *
 * Reading is safe without it: a value that is not stored reads as Ask (`normalizeAgentPermissions`). This is the one
 * place an established profile's `config.json` is written at startup, and it is explicit, backed up and done once:
 *  - It runs after the store opened, under the single-instance lock, only while the marker
 *    (`agent_cockpit_model_meta`, `MODEL_META_KEYS.agentPermissionsAutoDefault`) is absent. The marker is in the
 *    database, never in `config.json`: an older build's settings save drops config keys it does not know, and the
 *    conversion would then run again over a choice the user made since.
 *  - It converts only a STORED value equal to the earlier default, per harness (`convertOldPermissionDefaults`). Any
 *    other stored value stays exactly; a harness with nothing stored stays unstored (Ask). With nothing to convert
 *    (a fresh profile, whose first file already records Auto, included) it writes nothing to `config.json` and sets
 *    the marker.
 *  - Before the file changes it is copied to `config.json.pre-auto-default.bak` (0600, never over an existing file:
 *    a numbered name then), and only the `agentPermissions` key is written, through `ConfigStore.save` (merged into
 *    a fresh read).
 *  - The marker is written in one database transaction around the file write: a marker that cannot be written stops
 *    the conversion before the file changes, and a failed backup or write rolls the marker back. Either failure is a
 *    WARN and leaves the profile reading what it stored; the next start tries again. (A commit that fails after the
 *    write leaves the file converted and the marker unset: the WARN says so.) While the marker is unset, a default
 *    the user chooses is converted like any other stored Ask at the next start.
 *  - A settings file that cannot be read is never converted: what it stored is not known. The marker is set, so a
 *    file written later (which then stores Ask) is not converted either.
 *
 * Nothing here depends on what an older build writes later: it may drop the key (Ask in force) or keep it.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import type Database from 'better-sqlite3';
import { convertOldPermissionDefaults, type AgentPermissions, type ConvertedHarness } from '@shared/agent/permissions';
import type { AppSettings } from '@shared/settings';
import type { FileRead } from '../config';
import { getModelMetaOn, MODEL_META_KEYS, setModelMetaOn } from '../store/modelMeta';

/** How many backup names are tried before the conversion gives up (each earlier one is kept, never overwritten). */
const BACKUP_NAME_TRIES = 50;

export type AutoDefaultOutcome =
  /** The marker was already set: nothing read, nothing written. */
  | 'done-before'
  /** Nothing stored equals the earlier default: `config.json` untouched, marker set. */
  | 'nothing-to-convert'
  /** The settings file cannot be read: never converted, marker set. */
  | 'unreadable'
  /** Backed up, written, marker set. */
  | 'converted'
  /**
   * The marker, the backup or the write failed: the marker is unset and the next start tries again. The file is as
   * it was, except when only the marker's commit failed after the write: then it is converted (its backup beside
   * it) and the next start finds nothing to convert and sets the marker.
   */
  | 'failed';

/** What the marker records (JSON). Read only by people; its presence is what counts. */
export interface AutoDefaultMarker {
  at: string;
  outcome: 'nothing-to-convert' | 'unreadable' | 'converted';
  converted?: ConvertedHarness[];
  /** The backup's file name, beside `config.json`. */
  backup?: string;
}

export interface AutoDefaultDeps {
  marker: {
    /** The stored marker, or null. */
    get(): string | null;
    set(value: string): void;
    /** Run `fn` so that a throw undoes every `set` made inside it. */
    atomically<T>(fn: () => T): T;
  };
  config: {
    /** The settings file. */
    path(): string;
    /** The file as stored, not normalized. */
    readStored(): FileRead;
    /** `ConfigStore.save`: the patch's keys set on a fresh read of the file. */
    save(patch: Partial<AppSettings>): AppSettings;
  };
  log(level: 'info' | 'warn', message: string): void;
  now?: () => Date;
}

/**
 * Copy the settings file aside, byte for byte, before it is changed. Created exclusively with mode 0600, so an
 * existing backup (an earlier attempt's, or the user's own file of that name) is never written over: the next
 * numbered name is used. Read back and compared, so the conversion never proceeds on a backup that is not whole.
 */
export function backupSettingsFile(path: string): string {
  const bytes = readFileSync(path);
  for (let n = 0; n < BACKUP_NAME_TRIES; n += 1) {
    const backup = `${path}.pre-auto-default${n === 0 ? '' : `-${n + 1}`}.bak`;
    try {
      writeFileSync(backup, bytes, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') continue;
      throw error;
    }
    if (!readFileSync(backup).equals(bytes)) throw new Error(`the backup ${backup} does not match the settings file`);
    return backup;
  }
  throw new Error(`no free backup name beside ${path}`);
}

const names = (converted: readonly ConvertedHarness[]): string => converted.join(', ');

/** Run the conversion once. Never throws: a failure is logged and the app starts with what the profile stores. */
export function migrateAgentPermissionDefaults(deps: AutoDefaultDeps): AutoDefaultOutcome {
  const at = (): string => (deps.now?.() ?? new Date()).toISOString();
  const mark = (marker: Omit<AutoDefaultMarker, 'at'>): void => deps.marker.set(JSON.stringify({ at: at(), ...marker }));
  // The backup of a file that WAS written, for the WARN of a failure after the write (the marker's commit).
  let written: string | null = null;
  try {
    if (deps.marker.get() !== null) return 'done-before';
    const read = deps.config.readStored();
    if (read.kind === 'unreadable') {
      mark({ outcome: 'unreadable' });
      deps.log(
        'warn',
        `agent permission defaults: the settings file cannot be read (${read.reason}), so nothing was converted to the Auto default; new sessions ask (Ask) until a default is chosen in Preferences`,
      );
      return 'unreadable';
    }
    const conversion = read.kind === 'ok' ? convertOldPermissionDefaults(read.raw['agentPermissions']) : null;
    if (!conversion) {
      mark({ outcome: 'nothing-to-convert' });
      return 'nothing-to-convert';
    }
    const path = deps.config.path();
    const backup = deps.marker.atomically(() => {
      // First: a marker that cannot be written stops here, before a backup is made or the file changes.
      mark({ outcome: 'converted', converted: conversion.converted });
      const kept = backupSettingsFile(path);
      mark({ outcome: 'converted', converted: conversion.converted, backup: basename(kept) });
      const permissions: AgentPermissions = conversion.permissions;
      deps.config.save({ agentPermissions: permissions });
      written = kept;
      return kept;
    });
    deps.log(
      'info',
      `agent permission defaults: converted the stored Ask default to Auto for ${names(conversion.converted)} (new sessions only); the settings file as it was is kept at ${backup}`,
    );
    return 'converted';
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    deps.log(
      'warn',
      written === null
        ? `agent permission defaults: the one-time conversion to the Auto default did not complete (${why}); the settings file is as it was and it is tried again at the next start`
        : `agent permission defaults: the stored Ask default was converted to Auto (the settings file as it was is kept at ${written}), but recording that it is done failed (${why}); it is checked again at the next start`,
    );
    return 'failed';
  }
}

/** The marker in a profile's database. */
export function autoDefaultMarkerOn(db: Database.Database): AutoDefaultDeps['marker'] {
  const key = MODEL_META_KEYS.agentPermissionsAutoDefault;
  return {
    get: () => getModelMetaOn(db, key),
    set: (value) => setModelMetaOn(db, key, value),
    atomically: (fn) => db.transaction(fn)(),
  };
}
