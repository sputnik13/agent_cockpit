// @vitest-environment node
/**
 * Moving an agent tab between projects in the tab memory, over the real window registry and real
 * migrations (in-memory SQLite): the entry moves under the host, the window record moves with `WindowRegistry.move`,
 * and the older builds' file keeps listing the tab under its ORIGIN (the project its broker stores) with its current
 * facts. The "older build" is the version-1 store (`fileResumeFacts`) plus its restore pass. Never a real profile.
 */
import Database from 'better-sqlite3';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { runMigrations } from '../store/sqlite';
import { listWindowsOn } from '../store/windows';
import { agentWindowFacts, type AgentHome } from './agentWindowFacts';
import { WindowRegistry } from './windowRegistry';
import { fileResumeFacts, MAX_AGENTS_PER_PROJECT } from './resumeFacts';
import { SessionRestorer } from './restore';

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

const PROFILE = '0123456789abcdef';
const BOX = { user: 'u', host: 'box', port: 22 };
const HOMES: Record<string, AgentHome> = {
  'p-a': { hostId: 'local', conn: null },
  'p-b': { hostId: 'local', conn: null },
  'p-c': { hostId: 'local', conn: null },
  'p-box': { hostId: 'h-box', conn: BOX },
};
const OLD = {
  version: 1,
  profiles: {
    [PROFILE]: {
      'p-a': {
        'agent-1': { harness: 'claude', cwd: '/w/a', sessionId: 'sess-0001-aaaa', conversed: true, tab: true, title: 'Main' },
        'agent-2': { harness: 'codex', cwd: '/w/a', sessionId: 'thr-00000002', tab: true, title: 'Two' },
      },
      'p-ghost': { 'agent-5': { harness: 'claude', cwd: '/w/a', sessionId: 'sess-0005-eeee', tab: true, title: 'Ghost' } },
    },
  },
};

let dir: string;
let db: DB;
let mark: string | null;
let warnings: string[];
let changed: string[];
const v2 = (): string => join(dir, 'agent-windows.json');
const v1 = (): string => join(dir, 'agent-pane-resume.json');
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tests walk arbitrary paths of the written JSON
const json = (file: string): Record<string, any> => JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>;

function registry(): WindowRegistry {
  const r = new WindowRegistry({ db: () => db, warn: (m) => warnings.push(m) });
  r.onChanged((p) => changed.push(p));
  return r;
}

/** With `presences`, every project can be placed on `local` and on `h-box` (its presence there). */
function store(windows: WindowRegistry = registry(), presences = false) {
  return agentWindowFacts({
    path: v2,
    legacyPath: v1,
    profileHash: () => PROFILE,
    homeOf: (projectId) => HOMES[projectId] ?? null,
    ...(presences
      ? { presenceOf: (_p: string, hostId: string) => (hostId === 'local' ? { hostId: 'local', conn: null } : hostId === 'h-box' ? { hostId: 'h-box', conn: BOX } : null) }
      : {}),
    windows,
    mirrorMark: { get: () => mark, set: (h) => (mark = h) },
    warn: (m) => warnings.push(m),
  });
}

async function olderBuildRestores(projectId: string): Promise<string[]> {
  const old = fileResumeFacts(v1, () => PROFILE, { projects: () => Object.keys(HOMES) });
  const revived: string[] = [];
  const restorer = new SessionRestorer({
    store: old,
    sessions: async () => [],
    revive: async (ref) => {
      revived.push(ref.agentId);
      return 'started';
    },
    attach: () => undefined,
    isConnected: () => true,
  });
  await restorer.restore(projectId);
  return revived.sort();
}

const oldSection = (projectId: string): Record<string, unknown> | undefined => json(v1()).profiles[PROFILE][projectId];

describeDb('moving an agent tab between projects', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-move-'));
    db = new Database(':memory:');
    runMigrations(db);
    mark = null;
    warnings = [];
    changed = [];
    writeFileSync(v1(), JSON.stringify(OLD, null, 2) + '\n');
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('moves the entry and the record; the older builds keep listing the tab under its origin, nothing deleted', async () => {
    const reg = registry();
    const s = store(reg);
    s.open();
    reg.move('agent-1', 'p-b');
    expect(s.moveTab('p-a', 'p-b', 'agent-1', 'local')).toBe(true);
    expect(s.tabs('p-b').map((t) => t.agentId)).toEqual(['agent-1']);
    expect(s.tabs('p-a').map((t) => t.agentId)).toEqual(['agent-2']);
    expect(s.get('p-b', 'agent-1')).toMatchObject({ sessionId: 'sess-0001-aaaa', conversed: true });
    expect(listWindowsOn(db, { projectId: 'p-b' }).records.map((r) => r.id)).toEqual(['agent-1']);
    expect(changed).toEqual(expect.arrayContaining(['p-a', 'p-b']));
    // The new file: under the host, the target's, with its origin kept as an extra field.
    expect(json(v2()).profiles[PROFILE].local['agent-1']).toMatchObject({ projectId: 'p-b', originProjectId: 'p-a' });
    // The older builds' file: still under the origin, the target lists nothing; nothing was removed.
    expect(oldSection('p-a')).toMatchObject({ 'agent-1': { sessionId: 'sess-0001-aaaa', tab: true }, 'agent-2': { tab: true } });
    expect(oldSection('p-b')).toBeUndefined();
    expect(await olderBuildRestores('p-a')).toEqual(['agent-1', 'agent-2']);
    expect(await olderBuildRestores('p-b')).toEqual([]);
    // A restart keeps the move: the record and the entry agree.
    const again = store();
    expect(again.tabs('p-b').map((t) => t.agentId)).toEqual(['agent-1']);
    expect(again.tabs('p-a').map((t) => t.agentId)).toEqual(['agent-2']);
  });

  it("mirrors a moved tab's later facts under its origin, and its close removes it from there", () => {
    const s = store();
    s.open();
    s.moveTab('p-a', 'p-b', 'agent-2', 'local');
    s.record('p-b', 'agent-2', { harness: 'codex', cwd: '/w/a', sessionId: 'thr-0000new2' });
    expect(oldSection('p-a')?.['agent-2']).toMatchObject({ sessionId: 'thr-0000new2' });
    expect(oldSection('p-b')).toBeUndefined();
    s.forget('p-b', 'agent-2');
    expect(oldSection('p-a')?.['agent-2']).toBeUndefined();
    expect(oldSection('p-a')?.['agent-1']).toBeDefined();
  });

  it('a second move keeps the first origin; a move back to it drops the origin field', () => {
    const s = store();
    s.open();
    s.moveTab('p-a', 'p-b', 'agent-1', 'local');
    s.moveTab('p-b', 'p-c', 'agent-1', 'local');
    expect(json(v2()).profiles[PROFILE].local['agent-1']).toMatchObject({ projectId: 'p-c', originProjectId: 'p-a' });
    expect(oldSection('p-a')?.['agent-1']).toBeDefined();
    expect(oldSection('p-b')).toBeUndefined();
    expect(oldSection('p-c')).toBeUndefined();
    s.moveTab('p-c', 'p-a', 'agent-1', 'local');
    expect(json(v2()).profiles[PROFILE].local['agent-1'].originProjectId).toBeUndefined();
    expect(s.tabs('p-a').map((t) => t.agentId).sort()).toEqual(['agent-1', 'agent-2']);
  });

  it('what an older build learned about a moved tab (in its origin section) comes in at the next start', () => {
    const s = store();
    s.open();
    s.moveTab('p-a', 'p-b', 'agent-2', 'local');
    // An older build sees the tab under p-a and records a turn there.
    const old = fileResumeFacts(v1, () => PROFILE, { projects: () => Object.keys(HOMES) });
    old.noteTurn('p-a', 'agent-2');
    const again = store();
    expect(again.get('p-b', 'agent-2')).toMatchObject({ conversed: true });
    // Not taken in again as a second entry under the origin.
    expect(again.tabs('p-a').map((t) => t.agentId)).toEqual(['agent-1']);
  });

  it('refuses, changing nothing: another host, a full target, a newer file; an unknown agent is false', () => {
    const s = store();
    s.open();
    const before = readFileSync(v2(), 'utf8');
    // A target that cannot be placed on the window's host (no presence of it is known there).
    expect(() => s.moveTab('p-a', 'p-box', 'agent-1', 'local')).toThrow(/cannot be placed on the window's host/);
    expect(s.moveTab('p-a', 'p-b', 'agent-nope', 'local')).toBe(false);
    for (let i = 0; i < MAX_AGENTS_PER_PROJECT; i++) {
      s.openTab('p-c', `agent-f${i}`, { harness: 'codex', cwd: '/w/c', sessionId: `thr-${String(i).padStart(8, '0')}` });
    }
    expect(() => s.moveTab('p-a', 'p-c', 'agent-1', 'local')).toThrow(/most agent tabs/);
    expect(s.tabs('p-a').map((t) => t.agentId)).toEqual(['agent-1', 'agent-2']);
    void before;
    const newer = json(v2());
    newer.version = 3;
    writeFileSync(v2(), JSON.stringify(newer));
    const n = store();
    expect(() => n.moveTab('p-a', 'p-b', 'agent-1', 'local')).toThrow(/newer build/);
  });

  it('a tab moves into a project homed on another host: it stays on its own host, and the old file never lists it under the target', async () => {
    const windows = registry();
    const s = store(windows, true);
    s.open();
    windows.move('agent-1', 'p-box');
    expect(s.moveTab('p-a', 'p-box', 'agent-1', 'local')).toBe(true);
    // The entry keeps its host (`local`) and names the new project; its origin stays the project its broker stores.
    expect(json(v2()).profiles[PROFILE].local['agent-1']).toMatchObject({ projectId: 'p-box', originProjectId: 'p-a', cwd: '/w/a' });
    expect(json(v2()).profiles[PROFILE]['h-box']?.['agent-1']).toBeUndefined();
    // The window record moved with it and kept its host.
    expect(listWindowsOn(db, { projectId: 'p-box' }).records.map((w) => [w.id, w.hostId])).toEqual([['agent-1', 'local']]);
    // The target reads it on that host, never on its own folder's host.
    expect(s.on('local').tabs('p-box').map((t) => t.agentId)).toEqual(['agent-1']);
    expect(s.tabs('p-box')).toEqual([]);
    // Older builds: the tab stays under its origin (where its broker is), and the target gains no section, so an
    // older build that opens the target starts nothing for it.
    expect(oldSection('p-a')?.['agent-1']).toBeDefined();
    expect(oldSection('p-box')).toBeUndefined();
    expect(await olderBuildRestores('p-box')).toEqual([]);
    // And back: a move to a project whose home is the window's host is the move it always was.
    windows.move('agent-1', 'p-b');
    expect(s.moveTab('p-box', 'p-b', 'agent-1', 'local')).toBe(true);
    expect(s.tabs('p-b').map((t) => t.agentId)).toEqual(['agent-1']);
  });

  it('an orphan held in `unhomed` (its project removed in an older build) moves into a project', () => {
    const s = store();
    s.open();
    expect(json(v2()).unhomed[PROFILE]['p-ghost']['agent-5']).toBeDefined();
    expect(s.moveTab('p-ghost', 'p-b', 'agent-5', 'local')).toBe(true);
    expect(s.tabs('p-b').map((t) => t.agentId)).toEqual(['agent-5']);
    expect(json(v2()).unhomed?.[PROFILE]?.['p-ghost']).toBeUndefined();
    // The older builds' file keeps it where it was.
    expect(oldSection('p-ghost')?.['agent-5']).toBeDefined();
  });

  it('a move whose save fails changes nothing in memory (the entry stays in the source)', () => {
    const s = store();
    s.open();
    chmodSync(dir, 0o500);
    try {
      expect(() => s.moveTab('p-a', 'p-b', 'agent-1', 'local')).toThrow();
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(s.tabs('p-a').map((t) => t.agentId)).toEqual(['agent-1', 'agent-2']);
    expect(s.tabs('p-b')).toEqual([]);
    expect(s.get('p-a', 'agent-1')).toMatchObject({ sessionId: 'sess-0001-aaaa' });
  });

  it('forgetting an orphan tab held in `unhomed` drops it from both files, so its session is no longer held', () => {
    const s = store();
    s.open();
    expect(s.heldSessions().map((h) => h.sessionId)).toContain('sess-0005-eeee');
    expect(s.forgetOrphanTab('p-ghost', 'agent-5', 'local')).toBe(true);
    expect(s.heldSessions().map((h) => h.sessionId)).not.toContain('sess-0005-eeee');
    expect(json(v2()).unhomed?.[PROFILE]?.['p-ghost']).toBeUndefined();
    expect(oldSection('p-ghost')).toBeUndefined();
    expect(s.forgetOrphanTab('p-ghost', 'agent-5', 'local')).toBe(false);
  });

  it('forgetting a moved tab whose project is gone removes it from its origin in the older builds\' file too', () => {
    const s = store();
    s.open();
    s.moveTab('p-a', 'p-b', 'agent-1', 'local');
    const home = HOMES['p-b']!;
    delete HOMES['p-b'];
    try {
      expect(s.forgetOrphanTab('p-b', 'agent-1', 'local')).toBe(true);
    } finally {
      HOMES['p-b'] = home;
    }
    expect(s.heldSessions().map((h) => h.sessionId)).not.toContain('sess-0001-aaaa');
    expect(oldSection('p-a')?.['agent-1']).toBeUndefined();
    expect(oldSection('p-a')?.['agent-2']).toBeDefined();
    expect(JSON.stringify(json(v2()).profiles[PROFILE].local ?? {})).not.toContain('agent-1');
  });

  it('refuses to forget the tab of a project that still exists (close it instead)', () => {
    const s = store();
    s.open();
    expect(() => s.forgetOrphanTab('p-a', 'agent-1', 'local')).toThrow(/still exists/);
    expect(s.tabs('p-a').map((t) => t.agentId)).toEqual(['agent-1', 'agent-2']);
  });
});
