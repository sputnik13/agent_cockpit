/**
 * Sent-message history of the agent message box (`agent_cockpit_prompt_history`, migration 0022; docs/DESIGN.md
 * "Sent-message history (persisted data)"): one row per distinct message per project, ordered by `seq` (a repeat takes
 * a new one), at most {@link PROMPT_HISTORY_LIMIT} per project. The table is create-only and has no foreign key:
 * a project's rows are deleted here when the project is ({@link deletePromptHistoryOfProjectOn}, called from the
 * project removals), and rows an older build left behind for a project it removed are pruned
 * ({@link pruneOrphanPromptHistoryOn}).
 *
 * Whether new messages are written at all is the user's "Remember sent messages" choice, kept in
 * `agent_cockpit_model_meta` ({@link MODEL_META_KEYS.rememberSentMessages}), never in `config.json`: an older build's
 * settings save drops keys it does not know, and a privacy choice must not turn itself back on.
 *
 * History text is the user's own typing: nothing here logs it or puts it in an error message. As in ./projects.ts,
 * each function takes an explicit database (`*On`).
 */
import type Database from 'better-sqlite3';
import { PROMPT_HISTORY_LIMIT, isRecordablePrompt } from '@shared/promptHistory';
import { MODEL_META_KEYS, getModelMetaOn, setModelMetaOn } from './modelMeta';

type DB = Database.Database;

const TABLE = 'agent_cockpit_prompt_history';

const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 1024 && !v.includes('\0');

/** A database that has not run migration 0022 (a test schema, a half-migrated profile) has nothing to read or delete. */
function hasTable(db: DB): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(TABLE) !== undefined;
}

/**
 * Record `text` as the newest sent message of `projectId` (a repeat moves to the newest place; the oldest past the
 * limit leave). A text that is not recordable (blank, starting with a space, too long) is ignored.
 */
export function addPromptOn(db: DB, projectId: string, text: string, now: Date = new Date()): void {
  if (!isId(projectId)) throw new Error('prompt history: a project id is required');
  if (!isRecordablePrompt(text)) return;
  db.transaction(() => {
    const next = db.prepare<[string], { seq: number | null }>(`SELECT MAX(seq) AS seq FROM ${TABLE} WHERE project_id = ?`).get(projectId);
    db.prepare(
      `INSERT INTO ${TABLE} (project_id, text, seq, sent_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(project_id, text) DO UPDATE SET seq = excluded.seq, sent_at = excluded.sent_at`,
    ).run(projectId, text, (next?.seq ?? 0) + 1, now.toISOString());
    db.prepare(
      `DELETE FROM ${TABLE}
        WHERE project_id = ? AND seq NOT IN (
          SELECT seq FROM ${TABLE} WHERE project_id = ? ORDER BY seq DESC LIMIT ?)`,
    ).run(projectId, projectId, PROMPT_HISTORY_LIMIT);
  })();
}

/** The sent messages of `projectId`, newest first. A row this build cannot use is skipped, never changed. */
export function listPromptsOn(db: DB, projectId: string): string[] {
  if (!isId(projectId) || !hasTable(db)) return [];
  const rows = db
    .prepare<[string, number], { text: unknown }>(`SELECT text FROM ${TABLE} WHERE project_id = ? ORDER BY seq DESC LIMIT ?`)
    .all(projectId, PROMPT_HISTORY_LIMIT);
  return rows.flatMap((r) => (typeof r.text === 'string' && r.text.length > 0 ? [r.text] : []));
}

/** Forget every sent message of `projectId` (Clear history, and the project's removal). Returns how many rows left. */
export function deletePromptHistoryOfProjectOn(db: DB, projectId: string): number {
  if (!hasTable(db)) return 0;
  return db.prepare(`DELETE FROM ${TABLE} WHERE project_id = ?`).run(projectId).changes;
}

/** Forget every sent message of every project (Clear history for all projects). */
export function clearAllPromptHistoryOn(db: DB): number {
  if (!hasTable(db)) return 0;
  return db.prepare(`DELETE FROM ${TABLE}`).run().changes;
}

/**
 * Delete the rows of projects that no longer exist: neither listed (`agent_cockpit_projects`) nor name-only (a
 * homeless row of `agent_cockpit_project_meta`). An older build that removes a project knows nothing of this table.
 */
export function pruneOrphanPromptHistoryOn(db: DB): number {
  if (!hasTable(db)) return 0;
  return db
    .prepare(
      `DELETE FROM ${TABLE}
        WHERE project_id NOT IN (SELECT id FROM agent_cockpit_projects)
          AND project_id NOT IN (SELECT project_id FROM agent_cockpit_project_meta WHERE homeless = 1)`,
    )
    .run().changes;
}

/**
 * "Remember sent messages": on when nothing is stored (the shipped default), off when the user turned it off. A value
 * this build does not know (a newer build's) reads as off: a privacy choice fails toward not writing.
 */
export function rememberSentMessagesOn(db: DB): boolean {
  const stored = getModelMetaOn(db, MODEL_META_KEYS.rememberSentMessages);
  return stored === null || stored === 'on';
}

export function setRememberSentMessagesOn(db: DB, remember: boolean): void {
  setModelMetaOn(db, MODEL_META_KEYS.rememberSentMessages, remember ? 'on' : 'off');
}

export type ComposerKeySetValue = 'readline' | 'system';

/**
 * The message box's key set: `readline` when nothing is stored (the shipped default). A value this build does not know
 * (a newer build's) reads as `system`, which claims no key: an unknown choice falls back to the platform's own keys.
 */
export function composerKeySetOn(db: DB): ComposerKeySetValue {
  const stored = getModelMetaOn(db, MODEL_META_KEYS.composerKeySet);
  return stored === null || stored === 'readline' ? 'readline' : 'system';
}

export function setComposerKeySetOn(db: DB, keySet: ComposerKeySetValue): void {
  setModelMetaOn(db, MODEL_META_KEYS.composerKeySet, keySet);
}
