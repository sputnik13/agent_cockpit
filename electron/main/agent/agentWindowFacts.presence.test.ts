// @vitest-environment node
/**
 * The agent tab memory of a project's presence on a host OTHER than its own folder's (docs/ARCHITECTURE.md "Agents
 * on Any Host"), over the real window registry (`agent_cockpit_windows`, real migrations, in-memory SQLite): an
 * entry there is kept under that host in the version-2 file and has a window record on that host, and the older
 * builds' `agent-pane-resume.json` NEVER gains it (an older build would start it on the project folder's host). The
 * "older build" is the version-1 store (`fileResumeFacts`, the code every older build runs) plus its restore pass.
 * Never a real profile.
 */
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { runMigrations } from '../store/sqlite';
import { listWindowsOn } from '../store/windows';
import { agentWindowFacts, type AgentHome } from './agentWindowFacts';
import { WindowRegistry } from './windowRegistry';
import { fileResumeFacts } from './resumeFacts';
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
const HOST_B = { user: 'u', host: 'host-b', port: 22 };
/** One project whose folder is on this computer; it also has a presence on `h-b`. */
const HOMES: Record<string, AgentHome> = { p: { hostId: 'local', conn: null } };
const PRESENCES: Record<string, AgentHome> = { 'h-b': { hostId: 'h-b', conn: HOST_B } };
const OLD = {
  version: 1,
  profiles: { [PROFILE]: { p: { 'agent-home': { harness: 'claude', cwd: '/w/p', sessionId: 'sess-0001-aaaa', conversed: true, tab: true, title: 'Home' } } } },
};

let dir: string;
let db: DB;
let mark: string | null;
let warnings: string[];
const v2 = (): string => join(dir, 'agent-windows.json');
const v1 = (): string => join(dir, 'agent-pane-resume.json');
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tests walk arbitrary paths of the written JSON
const json = (file: string): Record<string, any> => JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>;

function store(presences: Record<string, AgentHome> | null = PRESENCES) {
  return agentWindowFacts({
    path: v2,
    legacyPath: v1,
    profileHash: () => PROFILE,
    homeOf: (projectId) => HOMES[projectId] ?? null,
    ...(presences ? { presenceOf: (projectId: string, hostId: string) => (projectId in HOMES ? (presences[hostId] ?? null) : null) } : {}),
    windows: new WindowRegistry({ db: () => db, warn: (m) => warnings.push(m) }),
    mirrorMark: { get: () => mark, set: (h) => (mark = h) },
    warn: (m) => warnings.push(m),
  });
}

const records = () => listWindowsOn(db, { projectId: 'p' }).records.map((r) => [r.id, r.hostId, r.closedAt !== null]);

/** What an older build's restore pass starts from the old file (its listing empty: every broker is gone). */
async function olderBuildRestores(): Promise<string[]> {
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
  await restorer.restore('p');
  return revived.sort();
}

describeDb('agent tab memory on a host other than the project folder’s', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-presence-'));
    db = new Database(':memory:');
    runMigrations(db);
    mark = null;
    warnings = [];
    writeFileSync(v1(), JSON.stringify(OLD));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the entry under its host with a record on that host; the project folder’s listing never holds it', () => {
    const s = store();
    s.open();
    s.on('h-b').openTab('p', 'agent-away', { harness: 'codex', cwd: '/srv/p', sessionId: 'thr-0000000b', title: 'Away' }, 'new');
    expect(json(v2()).profiles[PROFILE]['h-b']['agent-away']).toMatchObject({ projectId: 'p', harness: 'codex', cwd: '/srv/p', tab: true });
    expect(json(v2()).profiles[PROFILE].local['agent-away']).toBeUndefined();
    expect(records()).toEqual(expect.arrayContaining([['agent-away', 'h-b', false], ['agent-home', 'local', false]]));
    // Each presence lists its own.
    expect(s.on('h-b').tabs('p').map((t) => t.agentId)).toEqual(['agent-away']);
    expect(s.tabs('p').map((t) => t.agentId)).toEqual(['agent-home']);
    expect(s.get('p', 'agent-away')).toBeNull();
    expect(s.on('h-b').get('p', 'agent-away')).toMatchObject({ sessionId: 'thr-0000000b' });
    // What it holds counts for the whole profile (a session held on another host is still held).
    expect(s.heldSessions().some((h) => h.sessionId === 'thr-0000000b')).toBe(true);
  });

  it('never writes it to the older builds’ file: the file is byte-identical through every write, and an older build starts nothing for it', async () => {
    const s = store();
    s.open();
    // The import mirrored nothing new; from here every byte of the old file is what the home entries need.
    const before = readFileSync(v1());
    const away = s.on('h-b');
    away.openTab('p', 'agent-away', { harness: 'codex', cwd: '/srv/p', sessionId: 'thr-0000000b', title: 'Away' }, 'new');
    away.noteTurn('p', 'agent-away');
    away.record('p', 'agent-away', { harness: 'codex', cwd: '/srv/p2', sessionId: 'thr-0000000b' });
    away.mark('p', 'agent-away', { title: 'Renamed' });
    expect(readFileSync(v1()).equals(before)).toBe(true);
    expect(json(v1()).profiles[PROFILE].p['agent-away']).toBeUndefined();
    // An older build opens the profile: it restores the home tab only.
    expect(await olderBuildRestores()).toEqual(['agent-home']);
    // A home write still mirrors, and still leaves the other host's entry out.
    s.noteTurn('p', 'agent-home');
    expect(json(v1()).profiles[PROFILE].p['agent-away']).toBeUndefined();
    expect(Object.keys(json(v1()).profiles[PROFILE].p)).toEqual(['agent-home']);
    // A fresh store (the next start) reads it back on its host.
    const again = store();
    expect(again.on('h-b').get('p', 'agent-away')).toMatchObject({ cwd: '/srv/p2', conversed: true });
    expect(again.tabs('p').map((t) => t.agentId)).toEqual(['agent-home']);
  });

  it('a close on that host removes the entry and its record, and nothing of the project folder’s', () => {
    const s = store();
    s.open();
    s.on('h-b').openTab('p', 'agent-away', { harness: 'codex', cwd: '/srv/p', sessionId: 'thr-0000000b' }, 'new');
    const before = readFileSync(v1());
    s.on('h-b').forget('p', 'agent-away');
    expect(json(v2()).profiles[PROFILE]['h-b']?.['agent-away']).toBeUndefined();
    expect(records()).toEqual([['agent-home', 'local', false]]);
    expect(s.tabs('p').map((t) => t.agentId)).toEqual(['agent-home']);
    expect(readFileSync(v1()).equals(before)).toBe(true);
  });

  it('a host main does not know places nothing: no entry, no record, nothing written', () => {
    const s = store();
    s.open();
    const v2Before = readFileSync(v2());
    s.on('h-unknown').openTab('p', 'agent-x', { harness: 'codex', cwd: '/srv/p', sessionId: 'thr-0000000c' }, 'new');
    expect(readFileSync(v2()).equals(v2Before)).toBe(true);
    expect(records()).toEqual([['agent-home', 'local', false]]);
    expect(s.on('h-unknown').tabs('p')).toEqual([]);
    // And a store with no presences at all (a build before this one's wiring) places nothing off the home.
    const none = store(null);
    none.on('h-b').openTab('p', 'agent-y', { harness: 'codex', cwd: '/srv/p', sessionId: 'thr-0000000d' }, 'new');
    expect(none.on('h-b').tabs('p')).toEqual([]);
  });
});
