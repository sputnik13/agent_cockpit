/**
 * Sent-message history (./promptHistory.ts): the table's persisted-data rules (create-only, no foreign key, the
 * migration runs again harmlessly), what is recorded, ordering and the cap, deletion with the project, the orphan
 * prune, and the "Remember sent messages" flag in model_meta. Real migrations over an in-memory SQLite database.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { PROMPT_HISTORY_LIMIT, PROMPT_HISTORY_MAX_BYTES } from '@shared/promptHistory';
import { migrations } from './migrations';
import { runMigrations } from './sqlite';
import { MODEL_META_KEYS, setModelMetaOn } from './modelMeta';
import { addProjectOn, removeProjectOn } from './projects';
import { createHomelessProjectOn, deleteHomelessProjectOn } from './projectMeta';
import {
  addPromptOn,
  clearAllPromptHistoryOn,
  deletePromptHistoryOfProjectOn,
  listPromptsOn,
  pruneOrphanPromptHistoryOn,
  rememberSentMessagesOn,
  setRememberSentMessagesOn,
  composerKeySetOn,
  setComposerKeySetOn,
} from './promptHistory';

type DB = Database.Database;

let db: DB;
const TABLE = 'agent_cockpit_prompt_history';

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
});
afterEach(() => db.close());

const project = (label = 'api'): string => addProjectOn(db, { label, connection: { kind: 'local', rootPath: `/work/${label}` } }).id;

describe('the history table (persisted data)', () => {
  const own = migrations.filter((m) => m.sql.includes(TABLE));

  it('is created by one migration that only CREATEs ... IF NOT EXISTS', () => {
    expect(own.map((m) => m.version)).toEqual(['0022_agent_cockpit_prompt_history']);
    const statements = own[0]!.sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n')
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    expect(statements.length).toBeGreaterThan(0);
    for (const s of statements) expect(s).toMatch(/^CREATE (TABLE|INDEX|UNIQUE INDEX) IF NOT EXISTS /);
  });

  it('has no foreign key (an older build removes a project without knowing it)', () => {
    expect(db.prepare(`PRAGMA foreign_key_list(${TABLE})`).all()).toEqual([]);
  });

  it('keeps its rows when the migrations run again', () => {
    const p = project();
    addPromptOn(db, p, 'fix the build');
    runMigrations(db, migrations);
    expect(listPromptsOn(db, p)).toEqual(['fix the build']);
  });

  it('reads as empty on a database that never ran the migration', () => {
    const bare = new Database(':memory:');
    try {
      expect(listPromptsOn(bare, 'p1')).toEqual([]);
      expect(deletePromptHistoryOfProjectOn(bare, 'p1')).toBe(0);
      expect(pruneOrphanPromptHistoryOn(bare)).toBe(0);
    } finally {
      bare.close();
    }
  });
});

describe('recording', () => {
  it('lists newest first, per project, and a repeat moves to the newest place', () => {
    const a = project('a');
    const b = project('b');
    addPromptOn(db, a, 'one');
    addPromptOn(db, a, 'two');
    addPromptOn(db, b, 'other');
    addPromptOn(db, a, 'one');
    expect(listPromptsOn(db, a)).toEqual(['one', 'two']);
    expect(listPromptsOn(db, b)).toEqual(['other']);
  });

  it('does not record a blank message, one starting with a space or one over the size limit', () => {
    const p = project();
    addPromptOn(db, p, '   ');
    addPromptOn(db, p, ' secret token');
    addPromptOn(db, p, 'x'.repeat(PROMPT_HISTORY_MAX_BYTES + 1));
    addPromptOn(db, p, 'kept');
    expect(listPromptsOn(db, p)).toEqual(['kept']);
  });

  it(`keeps at most ${PROMPT_HISTORY_LIMIT} per project, the oldest leaving first`, () => {
    const p = project();
    for (let i = 0; i < PROMPT_HISTORY_LIMIT + 5; i += 1) addPromptOn(db, p, `message ${i}`);
    const listed = listPromptsOn(db, p);
    expect(listed).toHaveLength(PROMPT_HISTORY_LIMIT);
    expect(listed[0]).toBe(`message ${PROMPT_HISTORY_LIMIT + 4}`);
    expect(listed.at(-1)).toBe('message 5');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM ${TABLE}`).get()).toEqual({ n: PROMPT_HISTORY_LIMIT });
  });

  it('refuses a call that names no project', () => {
    expect(() => addPromptOn(db, '', 'text')).toThrow('a project id is required');
  });

  it('never puts the message in an error', () => {
    db.exec(`DROP TABLE ${TABLE}`);
    let message = '';
    try {
      addPromptOn(db, 'p1', 'my private words');
    } catch (e) {
      message = String(e);
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('my private words');
  });
});

describe('deletion', () => {
  it('removing a project deletes its history and only its history', () => {
    const a = project('a');
    const b = project('b');
    addPromptOn(db, a, 'of a');
    addPromptOn(db, b, 'of b');
    removeProjectOn(db, a);
    expect(listPromptsOn(db, a)).toEqual([]);
    expect(listPromptsOn(db, b)).toEqual(['of b']);
  });

  it('deleting a name-only project deletes its history', () => {
    const p = createHomelessProjectOn(db, 'scratch').projectId;
    addPromptOn(db, p, 'hello');
    expect(deleteHomelessProjectOn(db, p)).toBe(true);
    expect(listPromptsOn(db, p)).toEqual([]);
  });

  it('the orphan prune removes rows of projects that no longer exist, keeping listed and name-only ones', () => {
    const listed = project('a');
    const nameOnly = createHomelessProjectOn(db, 'scratch').projectId;
    addPromptOn(db, listed, 'kept 1');
    addPromptOn(db, nameOnly, 'kept 2');
    addPromptOn(db, 'gone-project', 'left behind');
    // As an older build removes a project: its own row only, nothing of this table.
    const other = project('b');
    addPromptOn(db, other, 'also left behind');
    db.prepare('DELETE FROM agent_cockpit_projects WHERE id = ?').run(other);
    expect(pruneOrphanPromptHistoryOn(db)).toBe(2);
    expect(listPromptsOn(db, listed)).toEqual(['kept 1']);
    expect(listPromptsOn(db, nameOnly)).toEqual(['kept 2']);
    expect(listPromptsOn(db, other)).toEqual([]);
  });

  it('Clear history clears one project or all', () => {
    const a = project('a');
    const b = project('b');
    addPromptOn(db, a, 'of a');
    addPromptOn(db, b, 'of b');
    expect(deletePromptHistoryOfProjectOn(db, a)).toBe(1);
    expect(listPromptsOn(db, b)).toEqual(['of b']);
    expect(clearAllPromptHistoryOn(db)).toBe(1);
    expect(listPromptsOn(db, b)).toEqual([]);
  });
});

describe('Remember sent messages', () => {
  it('is on when nothing is stored, and follows what is stored', () => {
    expect(rememberSentMessagesOn(db)).toBe(true);
    setRememberSentMessagesOn(db, false);
    expect(rememberSentMessagesOn(db)).toBe(false);
    setRememberSentMessagesOn(db, true);
    expect(rememberSentMessagesOn(db)).toBe(true);
  });

  it('is kept in model_meta under its fixed key, never in the settings file', () => {
    setRememberSentMessagesOn(db, false);
    expect(db.prepare('SELECT value FROM agent_cockpit_model_meta WHERE key = ?').get(MODEL_META_KEYS.rememberSentMessages)).toEqual({ value: 'off' });
  });

  it('reads a value this build does not know as off', () => {
    setModelMetaOn(db, MODEL_META_KEYS.rememberSentMessages, 'ask-first');
    expect(rememberSentMessagesOn(db)).toBe(false);
  });
});

describe('the message box key set', () => {
  it('is Readline when nothing is stored, and follows what is stored', () => {
    expect(composerKeySetOn(db)).toBe('readline');
    setComposerKeySetOn(db, 'system');
    expect(composerKeySetOn(db)).toBe('system');
    setComposerKeySetOn(db, 'readline');
    expect(composerKeySetOn(db)).toBe('readline');
  });

  it("is kept in model_meta under its fixed key (an older build's settings save cannot drop it)", () => {
    setComposerKeySetOn(db, 'system');
    expect(db.prepare('SELECT value FROM agent_cockpit_model_meta WHERE key = ?').get(MODEL_META_KEYS.composerKeySet)).toEqual({ value: 'system' });
  });

  it('reads a value this build does not know as System (claims no key)', () => {
    setModelMetaOn(db, MODEL_META_KEYS.composerKeySet, 'vi');
    expect(composerKeySetOn(db)).toBe('system');
  });
});
