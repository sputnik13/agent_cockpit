/**
 * The folders the app remembers (./folders.ts): recent folders per host and the folder of a terminal pane on its
 * project folder's host. Real migrations through the real runner over an in-memory SQLite database, and the
 * persisted-data rules of the two tables: create-only, no foreign key, and nothing an older build reads is touched.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { migrations } from './migrations';
import { runMigrations } from './sqlite';
import {
  deleteTerminalFoldersOn,
  listRecentFoldersOn,
  listTerminalFolderPlacesOn,
  noteRecentFolderOn,
  RECENT_FOLDERS_PER_HOST,
  setTerminalFolderOn,
  TERMINAL_FOLDERS_PER_PROJECT,
  terminalFoldersOn,
} from './folders';

type DB = Database.Database;

let db: DB;
const at = (n: number): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, n));

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('foreign_keys = ON');
  runMigrations(db, migrations);
});
afterEach(() => db.close());

describe('the folder tables (persisted data)', () => {
  const FOLDER_TABLES = ['agent_cockpit_recent_folders', 'agent_cockpit_terminal_folders'];
  const folderMigrations = migrations.filter((m) => FOLDER_TABLES.some((t) => m.sql.includes(t)));

  it('are created by migrations that only CREATE ... IF NOT EXISTS', () => {
    expect(folderMigrations.map((m) => m.version)).toEqual(['0020_agent_cockpit_recent_folders', '0021_agent_cockpit_terminal_folders']);
    for (const m of folderMigrations) {
      const statements = m.sql
        .split('\n')
        .filter((line) => !line.trim().startsWith('--'))
        .join('\n')
        .split(';')
        .map((s) => s.trim())
        .filter(Boolean);
      expect(statements.length).toBeGreaterThan(0);
      for (const s of statements) expect(s).toMatch(/^CREATE (TABLE|INDEX|UNIQUE INDEX) IF NOT EXISTS /);
    }
  });

  it('have no foreign key (an older build removes a project or a host without knowing them)', () => {
    for (const table of FOLDER_TABLES) {
      expect(db.prepare(`PRAGMA foreign_key_list(${table})`).all()).toEqual([]);
    }
  });

  it('exist once, whatever number of times the migrations run', () => {
    runMigrations(db, migrations);
    noteRecentFolderOn(db, 'local', '/work/api', at(1));
    runMigrations(db, migrations);
    expect(listRecentFoldersOn(db, 'local').map((r) => r.directory)).toEqual(['/work/api']);
  });
});

describe('recent folders', () => {
  it('lists a host its own folders, the newest use first', () => {
    noteRecentFolderOn(db, 'local', '/work/api', at(1));
    noteRecentFolderOn(db, 'local', '/work/web', at(2));
    noteRecentFolderOn(db, 'host-1', '/srv/app', at(3));
    expect(listRecentFoldersOn(db, 'local')).toEqual([
      { hostId: 'local', directory: '/work/web', usedAt: at(2).toISOString() },
      { hostId: 'local', directory: '/work/api', usedAt: at(1).toISOString() },
    ]);
    expect(listRecentFoldersOn(db, 'host-1').map((r) => r.directory)).toEqual(['/srv/app']);
    expect(listRecentFoldersOn(db, 'host-2')).toEqual([]);
  });

  it('keeps one row for a folder used again, moved to the front (a trailing slash is the same folder)', () => {
    noteRecentFolderOn(db, 'local', '/work/api', at(1));
    noteRecentFolderOn(db, 'local', '/work/web', at(2));
    noteRecentFolderOn(db, 'local', '/work/api/', at(3));
    expect(listRecentFoldersOn(db, 'local').map((r) => r.directory)).toEqual(['/work/api', '/work/web']);
  });

  it('keeps at most the newest per host and never drops another host for it', () => {
    noteRecentFolderOn(db, 'host-1', '/srv/kept', at(0));
    for (let i = 0; i < RECENT_FOLDERS_PER_HOST + 5; i += 1) noteRecentFolderOn(db, 'local', `/work/p${i}`, at(i + 1));
    const kept = listRecentFoldersOn(db, 'local').map((r) => r.directory);
    expect(kept).toHaveLength(RECENT_FOLDERS_PER_HOST);
    expect(kept[0]).toBe(`/work/p${RECENT_FOLDERS_PER_HOST + 4}`);
    expect(kept).not.toContain('/work/p0');
    expect(db.prepare('SELECT count(*) AS n FROM agent_cockpit_recent_folders WHERE host_id = ?').get('local')).toEqual({
      n: RECENT_FOLDERS_PER_HOST,
    });
    expect(listRecentFoldersOn(db, 'host-1').map((r) => r.directory)).toEqual(['/srv/kept']);
  });

  it.each([
    ['', '/work/api'],
    ['local', 'work/api'],
    ['local', ''],
    ['local', '/work/a\nb'],
    ['lo\0cal', '/work/api'],
    ['local', `/${'a'.repeat(5000)}`],
  ])('refuses to write host %j folder %j', (hostId, directory) => {
    expect(() => noteRecentFolderOn(db, hostId, directory)).toThrow(/recent folder/);
    expect(db.prepare('SELECT count(*) AS n FROM agent_cockpit_recent_folders').get()).toEqual({ n: 0 });
  });

  it('skips a stored row this build cannot use and leaves it as it is', () => {
    db.prepare('INSERT INTO agent_cockpit_recent_folders (host_id, directory, used_at) VALUES (?, ?, ?)').run('local', 'relative/path', at(9).toISOString());
    noteRecentFolderOn(db, 'local', '/work/api', at(1));
    expect(listRecentFoldersOn(db, 'local').map((r) => r.directory)).toEqual(['/work/api']);
    expect(db.prepare('SELECT count(*) AS n FROM agent_cockpit_recent_folders').get()).toEqual({ n: 2 });
  });
});

describe('terminal folders', () => {
  const key = (paneKey: string, projectId = 'p1', hostId = 'local') => ({ projectId, hostId, paneKey });

  it('keeps the folder of each pane by project, host and pane key', () => {
    setTerminalFolderOn(db, key('t1'), '/work/api', at(1));
    setTerminalFolderOn(db, key('t2'), '/work/web/', at(2));
    setTerminalFolderOn(db, key('t1', 'p2'), '/other', at(3));
    setTerminalFolderOn(db, key('t1', 'p1', 'host-1'), '/srv', at(4));
    expect(terminalFoldersOn(db, 'p1', 'local')).toEqual({ t1: '/work/api', t2: '/work/web' });
    expect(terminalFoldersOn(db, 'p2', 'local')).toEqual({ t1: '/other' });
    expect(terminalFoldersOn(db, 'p1', 'host-1')).toEqual({ t1: '/srv' });
  });

  it('lists every distinct (project, host, folder) once, and skips a row this build cannot use', () => {
    setTerminalFolderOn(db, key('t1'), '/work/api', at(1));
    setTerminalFolderOn(db, key('t2'), '/work/api', at(2)); // a second pane in the same folder
    setTerminalFolderOn(db, key('t3'), '/work/web', at(3));
    setTerminalFolderOn(db, key('t1', 'p2'), '/work/api', at(4));
    setTerminalFolderOn(db, key('t1', 'p1', 'host-1'), '/srv', at(5));
    db.prepare(
      `INSERT INTO agent_cockpit_terminal_folders (project_id, host_id, pane_key, directory, created_at) VALUES ('p9', 'local', 't', 'relative', 'x')`,
    ).run();
    expect(listTerminalFolderPlacesOn(db)).toEqual([
      { projectId: 'p1', hostId: 'host-1', directory: '/srv' },
      { projectId: 'p1', hostId: 'local', directory: '/work/api' },
      { projectId: 'p1', hostId: 'local', directory: '/work/web' },
      { projectId: 'p2', hostId: 'local', directory: '/work/api' },
    ]);
    // Read only: the row it skipped is still there.
    expect(db.prepare('SELECT count(*) AS n FROM agent_cockpit_terminal_folders').get()).toEqual({ n: 6 });
  });

  it('a key written again takes the new folder', () => {
    setTerminalFolderOn(db, key('t1'), '/work/api', at(1));
    setTerminalFolderOn(db, key('t1'), '/work/web', at(2));
    expect(terminalFoldersOn(db, 'p1', 'local')).toEqual({ t1: '/work/web' });
  });

  it('forgets only the named panes of that project and host', () => {
    setTerminalFolderOn(db, key('t1'), '/a', at(1));
    setTerminalFolderOn(db, key('t2'), '/b', at(2));
    setTerminalFolderOn(db, key('t1', 'p2'), '/c', at(3));
    expect(deleteTerminalFoldersOn(db, 'p1', 'local', ['t1', 'gone'])).toBe(1);
    expect(terminalFoldersOn(db, 'p1', 'local')).toEqual({ t2: '/b' });
    expect(terminalFoldersOn(db, 'p2', 'local')).toEqual({ t1: '/c' });
  });

  it('keeps at most the newest per project and host', () => {
    setTerminalFolderOn(db, key('t-other', 'p2'), '/kept', at(0));
    db.transaction(() => {
      for (let i = 0; i < TERMINAL_FOLDERS_PER_PROJECT + 3; i += 1) setTerminalFolderOn(db, key(`t${i}`), '/work', at(i + 1));
    })();
    const kept = terminalFoldersOn(db, 'p1', 'local');
    expect(Object.keys(kept)).toHaveLength(TERMINAL_FOLDERS_PER_PROJECT);
    expect(kept['t0']).toBeUndefined();
    expect(kept[`t${TERMINAL_FOLDERS_PER_PROJECT + 2}`]).toBe('/work');
    expect(terminalFoldersOn(db, 'p2', 'local')).toEqual({ 't-other': '/kept' });
  });

  it.each([
    [{ projectId: '', hostId: 'local', paneKey: 't1' }, '/a'],
    [{ projectId: 'p1', hostId: '', paneKey: 't1' }, '/a'],
    [{ projectId: 'p1', hostId: 'local', paneKey: '' }, '/a'],
    [{ projectId: 'p1', hostId: 'local', paneKey: 't1' }, 'a'],
    [{ projectId: 'p1', hostId: 'local', paneKey: 't1' }, '/a\u0000b'],
  ])('refuses to write %j in %j', (where, directory) => {
    expect(() => setTerminalFolderOn(db, where, directory)).toThrow(/terminal folder/);
    expect(db.prepare('SELECT count(*) AS n FROM agent_cockpit_terminal_folders').get()).toEqual({ n: 0 });
  });
});
