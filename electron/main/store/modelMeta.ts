/**
 * Bookkeeping of the host/project model (`agent_cockpit_model_meta`, migration 0018): one text value per
 * key. Every new flag of step 4 lives here, never in `config.json` (an older build's settings save drops
 * keys it does not know). Values are opaque text; {@link getModelMetaJsonOn} reads a JSON value and
 * treats an unreadable one as absent, so a value written by a newer build never breaks this one.
 *
 * As in ./projects.ts, each function takes an explicit database (`*On`), so tests drive their own.
 */
import type Database from 'better-sqlite3';

type DB = Database.Database;

/** The keys in use. A key's meaning never changes; a new meaning gets a new key. */
export const MODEL_META_KEYS = {
  /** Directory of the verified backup taken before migration 0015 (store/backup.ts). */
  backupDir: 'backup.pre-host-project-model',
  /** The compatibility shadow of `agent_cockpit_projects` (store/compat.ts). */
  projectsShadow: 'compat.projects-shadow',
  /**
   * The hash of this profile's section of the older builds' `agent-pane-resume.json` as last mirrored or read, in
   * canonical form (agent/agentWindowFacts.ts): different at a start means an older build wrote the file.
   */
  agentResumeMirror: 'compat.agent-resume-mirror',
  /** The orphan windows whose notice the user acknowledged: a JSON array of window ids. */
  orphansAcknowledged: 'windows.orphans-acknowledged',
  /**
   * Set once the profile's stored agent permission defaults were converted from the earlier Ask default to Auto, or
   * found to need no conversion (agent/permissionDefaultsMigration.ts): a JSON record of when and what. Here, not in
   * `config.json`: an older build's settings save would drop it and the conversion would run again over a later choice.
   */
  agentPermissionsAutoDefault: 'agent_permissions_auto_default_v1',
  /**
   * Set once the notice of that conversion was handed to a window (agent/permissionDefaultsNotice.ts): a JSON record
   * of when. Here for the same reason: dropped from `config.json` by an older build, the notice would show again.
   */
  agentPermissionsAutoDefaultNotice: 'agent_permissions_auto_default_notice_v1',
  /**
   * "Remember sent messages" of the agent message box (store/promptHistory.ts): `off` once the user turned it off,
   * `on` once turned on again; absent is on. Here, not in `config.json`: dropped by an older build's settings save, the
   * choice would turn itself back on.
   */
  rememberSentMessages: 'composer.remember-sent-messages',
  /**
   * The message box's key set (Preferences > Keyboard): `readline` or `system`; absent is `readline`. Here, not in
   * `config.json`, for the same reason: an older build's save would drop it and bring Readline back by itself.
   */
  composerKeySet: 'composer.key-set',
  /** User-configured harness homes and entry generations, durable across older app preferences saves. */
  agentLaunchProfiles: 'agent.launch-profiles.v1',
} as const;

/** The stored value of `key`, or null when there is none. */
export function getModelMetaOn(db: DB, key: string): string | null {
  const row = db
    .prepare<[string], { value: string }>('SELECT value FROM agent_cockpit_model_meta WHERE key = ?')
    .get(key);
  return row ? row.value : null;
}

/** Store `value` under `key` (replacing any earlier value). */
export function setModelMetaOn(db: DB, key: string, value: string): void {
  db.prepare(
    `INSERT INTO agent_cockpit_model_meta (key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(key, value, new Date().toISOString());
}

/** Also used during project cleanup against a store that predates model metadata. */
export function deleteModelMetaOn(db: DB, key: string): void {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get('agent_cockpit_model_meta');
  if (table) db.prepare('DELETE FROM agent_cockpit_model_meta WHERE key = ?').run(key);
}

/** The JSON value of `key`, or null when it is absent or not valid JSON. */
export function getModelMetaJsonOn(db: DB, key: string): unknown {
  const raw = getModelMetaOn(db, key);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** Store `value` as JSON under `key`. */
export function setModelMetaJsonOn(db: DB, key: string, value: unknown): void {
  setModelMetaOn(db, key, JSON.stringify(value));
}
