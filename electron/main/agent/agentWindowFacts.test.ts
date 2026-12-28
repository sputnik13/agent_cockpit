// @vitest-environment node
/**
 * The agent tab memory by host (plan section 2.4 as amended by spike A) over the real window registry
 * (`agent_cockpit_windows`, real migrations, in-memory SQLite): the one-time import from the older builds'
 * `agent-pane-resume.json` (left byte-identical), the mirror of home-host entries (never one on another host), the
 * reconcile after an older build wrote the file (an addition comes in, a removal never removes anything), and the
 * membership rule (a helper listing, empty, failed or absent, never removes a tab or its record). The "older build"
 * is the version-1 store (`fileResumeFacts`, the code every older build runs) plus the restore pass. Never a real
 * profile.
 */
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { runMigrations } from '../store/sqlite';
import { listWindowsOn } from '../store/windows';
import { agentWindowFacts, canonicalSection, mergeOlderFacts, type AgentHome } from './agentWindowFacts';
import { WindowRegistry } from './windowRegistry';
import { fileResumeFacts, type ResumeFactsStore } from './resumeFacts';
import { SessionRestorer } from './restore';
import type { ListedSession, PaneRef } from './brokerManager';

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
const OTHER = 'fedcba9876543210';
const BOX = { user: 'u', host: 'box', port: 22 };
/** The projects the app lists, and their homes. */
const HOMES: Record<string, AgentHome> = {
  'p-local': { hostId: 'local', conn: null },
  'p-box': { hostId: 'h-box', conn: BOX },
};

const sha = (file: string): string | null => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null);
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the tests walk arbitrary paths of the written JSON
const json = (file: string): Record<string, any> => JSON.parse(readFileSync(file, 'utf8')) as Record<string, any>;

/** The old file as an older build left it: tabs of two projects, a pane-only entry, an orphan and another profile. */
const OLD = {
  version: 1,
  profiles: {
    [PROFILE]: {
      'p-local': {
        'agent-a1': { harness: 'claude', cwd: '/w/app', sessionId: 'sess-0001-aaaa', conversed: true, tab: true, placed: true, title: 'Main' },
        'agent-a2': { harness: 'pi', cwd: '/w/app', sessionId: 'pi-sess-00000001', tab: true, title: 'Pi' },
        'agent-a6': { harness: 'codex', cwd: '/w/app', sessionId: 'thr-00000006' },
      },
      'p-box': {
        'agent-a3': { harness: 'codex', cwd: '/srv/app', sessionId: 'thr-00000003', tab: true, halted: 'start failed', tries: 2 },
        'agent-a4': { harness: 'claude', cwd: '/srv/app', sessionId: null, closed: true },
      },
      'p-ghost': { 'agent-a5': { harness: 'claude', cwd: '/gone', sessionId: 'sess-0005-eeee', tab: true, title: 'Ghost' } },
    },
    [OTHER]: { 'p-other': { 'agent-b1': { harness: 'claude', cwd: '/b', sessionId: 'sess-b001-bbbb', tab: true, future: 'kept' } } },
  },
};

let dir: string;
let db: DB;
let mark: string | null;
let warnings: string[];
let changed: string[];
const v2 = (): string => join(dir, 'agent-windows.json');
const v1 = (): string => join(dir, 'agent-pane-resume.json');

function registry(): WindowRegistry {
  const r = new WindowRegistry({ db: () => db, warn: (m) => warnings.push(m) });
  r.onChanged((p) => changed.push(p));
  return r;
}

function store(homes: Record<string, AgentHome> = HOMES, windows: WindowRegistry = registry()) {
  return agentWindowFacts({
    path: v2,
    legacyPath: v1,
    profileHash: () => PROFILE,
    homeOf: (projectId) => homes[projectId] ?? null,
    windows,
    mirrorMark: { get: () => mark, set: (h) => (mark = h) },
    warn: (m) => warnings.push(m),
  });
}

const records = (projectId?: string) =>
  listWindowsOn(db, projectId ? { projectId } : {}).records.map((r) => ({ id: r.id, projectId: r.projectId, hostId: r.hostId, closed: r.closedAt !== null }));

/** What an older build's restore pass starts from the old file (its listing empty: every broker is gone). */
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

describeDb('the agent tab memory by host', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-windows-'));
    db = new Database(':memory:');
    runMigrations(db);
    mark = null;
    warnings = [];
    changed = [];
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('holds every remembered, not closed session of this profile: every project and host, one with no home too', () => {
    writeFileSync(v1(), JSON.stringify(OLD, null, 2) + '\n');
    const s = store();
    s.open();
    // Imported: the memory alone answers (the older builds' file is counted too, but is not needed here).
    rmSync(v1());
    const held = s.heldSessions();
    expect([...new Set(held.map((h) => `${h.harness} ${h.sessionId}`))].sort()).toEqual([
      'claude sess-0001-aaaa',
      'claude sess-0005-eeee', // p-ghost: a project the app no longer lists
      'codex thr-00000003', // another host's project
      'codex thr-00000006', // an entry with no tab (a pane-only agent) still holds its session
      'pi pi-sess-00000001',
    ]);
  });

  describe('the import from the older builds\' file', () => {
    it('reads this profile once, leaves the old file byte-identical, keys entries by home host, holds the orphan and records every tab', () => {
      writeFileSync(v1(), JSON.stringify(OLD, null, 2) + '\n');
      const before = sha(v1());
      const s = store();
      expect(s.tabs('p-local').map((t) => t.agentId)).toEqual(['agent-a1', 'agent-a2']);
      expect(s.entry('p-box', 'agent-a3')).toMatchObject({ tab: true, halted: 'start failed', tries: 2 });
      expect(s.isClosed('p-box', 'agent-a4')).toBe(true);
      expect(s.get('p-local', 'agent-a6')).toEqual({ harness: 'codex', cwd: '/w/app', sessionId: 'thr-00000006' });
      expect(sha(v1())).toBe(before);
      const file = json(v2());
      expect(file.version).toBe(2);
      expect(Object.keys(file.profiles)).toEqual([PROFILE]); // another profile's section is not imported
      expect(file.profiles[PROFILE].local['agent-a1']).toMatchObject({ projectId: 'p-local', harness: 'claude', tab: true, title: 'Main' });
      expect(file.profiles[PROFILE]['h-box']['agent-a3']).toMatchObject({ projectId: 'p-box' });
      // A project the app does not list: held, never dropped, never read for behaviour.
      expect(file.unhomed[PROFILE]['p-ghost']['agent-a5']).toMatchObject({ title: 'Ghost' });
      expect(s.tabs('p-ghost')).toEqual([]);
      // One record per remembered tab (not the pane-only or the closed entry), on the home host with its address.
      expect(records().sort((a, b) => a.id.localeCompare(b.id))).toEqual([
        { id: 'agent-a1', projectId: 'p-local', hostId: 'local', closed: false },
        { id: 'agent-a2', projectId: 'p-local', hostId: 'local', closed: false },
        { id: 'agent-a3', projectId: 'p-box', hostId: 'h-box', closed: false },
      ]);
      expect(listWindowsOn(db, { projectId: 'p-box' }).records[0]).toMatchObject({ conn: BOX, directory: '/srv/app', harness: 'codex', kind: 'agent' });
      expect(mark).toBe(canonicalSection(OLD.profiles[PROFILE]));
    });

    it('is idempotent: a second start changes no byte of either file and no record', () => {
      writeFileSync(v1(), JSON.stringify(OLD, null, 2) + '\n');
      store().open();
      const files = [sha(v1()), sha(v2())];
      const rows = records();
      changed = [];
      store().open();
      expect([sha(v1()), sha(v2())]).toEqual(files);
      expect(records()).toEqual(rows);
      expect(changed).toEqual([]);
    });

    it('with no old file starts empty and writes the new file as its marker', () => {
      const s = store();
      expect(s.tabs('p-local')).toEqual([]);
      expect(json(v2())).toEqual({ version: 2, profiles: { [PROFILE]: {} } });
      expect(existsSync(v1())).toBe(false);
    });

    it('a new file that cannot be read is kept aside and the memory is rebuilt from the old file', () => {
      writeFileSync(v1(), JSON.stringify(OLD, null, 2) + '\n');
      writeFileSync(v2(), '{"version":2,"profiles":{'); // truncated
      const s = store();
      expect(s.tabs('p-local').map((t) => t.agentId)).toEqual(['agent-a1', 'agent-a2']);
      expect(readdirSync(dir).filter((n) => n.startsWith('agent-windows.json.corrupt-'))).toHaveLength(1);
    });

    it('caps tabs per (host, project), so another project on the host never pushes one out', () => {
      const s = store({ ...HOMES, 'p-box-2': { hostId: 'h-box', conn: BOX } });
      for (let i = 0; i < 200; i++) s.openTab('p-box', `agent-x${i}`, { harness: 'codex', cwd: '/srv/app', sessionId: `thr-0000${i}x` });
      s.openTab('p-box-2', 'agent-y0', { harness: 'codex', cwd: '/srv/b', sessionId: 'thr-0000y0' });
      expect(s.tabs('p-box')).toHaveLength(200);
      expect(s.tabs('p-box-2')).toHaveLength(1);
    });
  });

  describe('the mirror for older builds', () => {
    it('writes every change to a home-host entry in the version-1 shape, keeping other profiles and unknown fields', () => {
      writeFileSync(v1(), JSON.stringify(OLD, null, 2) + '\n');
      const s = store();
      s.openTab('p-local', 'agent-n1', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000n1', title: 'New' });
      const after = json(v1());
      expect(after.profiles[PROFILE]['p-local']['agent-n1']).toEqual({ harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000n1', tab: true, title: 'New' });
      expect(after.profiles[OTHER]).toEqual(OLD.profiles[OTHER]);
      // The older build lists the same tabs as the new one.
      const old = fileResumeFacts(v1, () => PROFILE);
      expect(old.tabs('p-local').map((t) => t.agentId)).toEqual(s.tabs('p-local').map((t) => t.agentId));
      expect(old.tabs('p-box').map((t) => t.agentId)).toEqual(s.tabs('p-box').map((t) => t.agentId));
      expect(mark).toBe(canonicalSection(after.profiles[PROFILE]));
      // A close where the pane could not be destroyed reaches it as closed (its reconcile destroys that pane).
      s.markClosed('p-local', 'agent-n1');
      expect(json(v1()).profiles[PROFILE]['p-local']['agent-n1']).toMatchObject({ closed: true });
      expect(json(v1()).profiles[PROFILE]['p-local']['agent-n1'].tab).toBeUndefined();
      // A tab that leaves leaves the old file too.
      s.forget('p-local', 'agent-n1');
      expect(json(v1()).profiles[PROFILE]['p-local']['agent-n1']).toBeUndefined();
    });

    (process.platform === 'win32' ? it.skip : it)('writes both files (the new one and the older builds\' mirror) private, mode 0600', () => {
      writeFileSync(v1(), JSON.stringify(OLD, null, 2) + '\n', { mode: 0o644 });
      const s = store();
      s.openTab('p-local', 'agent-n1', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000n1', title: 'New' });
      expect(statSync(v2()).mode & 0o777).toBe(0o600);
      expect(statSync(v1()).mode & 0o777).toBe(0o600);
    });

    it('never writes an entry held under another host: an older build never restores it on the home host', async () => {
      // A tab of p-local held on another machine (a window there), with no address this project's home has.
      writeFileSync(v1(), JSON.stringify({ version: 1, profiles: { [PROFILE]: { 'p-local': { 'agent-home': { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000ho', tab: true } } } } }, null, 2) + '\n');
      writeFileSync(
        v2(),
        JSON.stringify({
          version: 2,
          profiles: {
            [PROFILE]: {
              'h-build': { 'agent-off': { projectId: 'p-local', harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000of', tab: true } },
              local: { 'agent-home': { projectId: 'p-local', harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000ho', tab: true } },
            },
          },
        }),
      );
      const s = store();
      // Not this project's here: never restored on its home, and the user is told.
      expect(s.tabs('p-local').map((t) => t.agentId)).toEqual(['agent-home']);
      expect(warnings.join('\n')).toContain('stay on the host they ran on');
      s.mark('p-local', 'agent-home', { title: 'Home' });
      // The older build's restore starts the home tab only (never a harness for the tab held on the other host).
      expect(await olderBuildRestores('p-local')).toEqual(['agent-home']);
      expect(Object.keys(json(v1()).profiles[PROFILE]['p-local'])).toEqual(['agent-home']);
    });

    it('mirrors `placed` (the version-1 reader keeps it)', () => {
      const s = store();
      s.openTab('p-local', 'agent-p1', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000p1' });
      s.mark('p-local', 'agent-p1', { placed: true });
      expect(json(v1()).profiles[PROFILE]['p-local']['agent-p1']).toMatchObject({ placed: true, tab: true });
      expect(fileResumeFacts(v1, () => PROFILE).mayHavePane('p-local', 'agent-p1')).toBe(true);
    });

    it('leaves an entry of the old file it does not know (an older build added it since the last start)', () => {
      const s = store();
      s.openTab('p-local', 'agent-n1', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000n1' });
      const raw = json(v1());
      raw.profiles[PROFILE]['p-local']['agent-theirs'] = { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000th', tab: true };
      writeFileSync(v1(), JSON.stringify(raw));
      s.openTab('p-local', 'agent-n2', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000n2' });
      expect(Object.keys(json(v1()).profiles[PROFILE]['p-local']).sort()).toEqual(['agent-n1', 'agent-n2', 'agent-theirs']);
    });

    it('never replaces an old file it cannot read', () => {
      const s = store();
      writeFileSync(v1(), '{"version":1,"profiles":');
      s.openTab('p-local', 'agent-n1', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000n1' });
      expect(readFileSync(v1(), 'utf8')).toBe('{"version":1,"profiles":');
      expect(s.tabs('p-local')).toHaveLength(1);
    });
  });

  describe('after an older build wrote the file', () => {
    it('imports what it added; what it dropped or stripped removes nothing (no tab, no record)', () => {
      writeFileSync(v1(), JSON.stringify(OLD, null, 2) + '\n');
      store().open();
      // The older build: drops the Pi entry and strips tab fields (as builds before 4f5b9df / 3c33a65 do), closes
      // agent-a3 (its entry leaves), and adds a tab of its own.
      const raw = json(v1());
      const mine = raw.profiles[PROFILE];
      delete mine['p-local']['agent-a2'];
      mine['p-local']['agent-a1'] = { harness: 'claude', cwd: '/w/app', sessionId: 'sess-0001-aaaa', conversed: true };
      delete mine['p-box']['agent-a3'];
      mine['p-box']['agent-old'] = { harness: 'codex', cwd: '/srv/app', sessionId: 'thr-0000ol', tab: true, title: 'Old' };
      writeFileSync(v1(), JSON.stringify(raw));
      const oldBytes = sha(v1());
      const s = store();
      expect(s.tabs('p-local').map((t) => t.agentId)).toEqual(['agent-a1', 'agent-a2']);
      expect(s.entry('p-local', 'agent-a1')).toMatchObject({ tab: true, title: 'Main' });
      expect(s.tabs('p-box').map((t) => t.agentId).sort()).toEqual(['agent-a3', 'agent-old']);
      expect(records('p-box').map((r) => r.id).sort()).toEqual(['agent-a3', 'agent-old']);
      expect(records('p-local').map((r) => r.id).sort()).toEqual(['agent-a1', 'agent-a2']);
      // The reconcile reads only: the old file is as the older build left it, and the hash is its new base.
      expect(sha(v1())).toBe(oldBytes);
      expect(mark).toBe(canonicalSection(raw.profiles[PROFILE]));
    });

    it('with an unchanged hash imports nothing (an entry this build closed is not brought back)', () => {
      const s = store();
      s.openTab('p-local', 'agent-n1', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000n1' });
      s.forget('p-local', 'agent-n1');
      expect(store().tabs('p-local')).toEqual([]);
      expect(records()).toEqual([]);
    });

    it('when the recorded hash matches the old file, an entry in it this store does not know is not taken in', () => {
      store().open();
      // The old file holds a tab this store does not know, and the recorded hash says this build left it so.
      const section = { 'p-local': { 'agent-gone': { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000go', tab: true } } };
      writeFileSync(v1(), JSON.stringify({ version: 1, profiles: { [PROFILE]: section } }));
      mark = canonicalSection(section);
      expect(store().tabs('p-local')).toEqual([]);
      expect(records()).toEqual([]);
    });
  });

  describe('a new host id for the project (B1)', () => {
    const BOX2 = { user: 'u', host: 'box2', port: 22 };
    const atHost = (hostId: string, conn: typeof BOX | null): Record<string, AgentHome> => ({ ...HOMES, 'p-box': { hostId, conn } });

    function openedOnOldHost(): void {
      writeFileSync(v1(), JSON.stringify({ version: 1, profiles: {} }) + '\n');
      const s = store(atHost('h-old', BOX));
      s.openTab('p-box', 'agent-b', { harness: 'codex', cwd: '/srv/app', sessionId: 'thr-0000bb', title: 'B' });
      expect(listWindowsOn(db).records[0]).toMatchObject({ id: 'agent-b', hostId: 'h-old', conn: BOX });
      expect(json(v1()).profiles[PROFILE]['p-box']['agent-b']).toBeDefined();
    }

    it('an ssh-config change (same typed address, new host id) keeps every tab, moves its record, and keeps the old file', () => {
      openedOnOldHost();
      const oldBytes = sha(v1());
      warnings = [];
      const s = store(atHost('h-new', BOX));
      expect(s.tabs('p-box').map((t) => t.agentId)).toEqual(['agent-b']);
      expect(listWindowsOn(db).records[0]).toMatchObject({ id: 'agent-b', hostId: 'h-new', conn: BOX });
      expect(json(v2()).profiles[PROFILE]['h-new']['agent-b']).toMatchObject({ projectId: 'p-box' });
      expect(json(v2()).profiles[PROFILE]['h-old']).toBeUndefined();
      expect(warnings.join('\n')).not.toContain('stay on the host');
      expect(sha(v1())).toBe(oldBytes);
      s.mark('p-box', 'agent-b', { title: 'B2' });
      expect(json(v1()).profiles[PROFILE]['p-box']['agent-b']).toMatchObject({ title: 'B2', tab: true });
    });

    it('an entry of the same agent id already under the project folder’s host is never overwritten by the one that would follow: the copy is dropped', () => {
      openedOnOldHost();
      // As a build that listed one account through two host records left it: the agent under both, the session's
      // own entry (halted, tries, title) under the project folder's host.
      const raw = json(v2());
      raw.profiles[PROFILE]['h-new'] = { 'agent-b': { ...raw.profiles[PROFILE]['h-old']['agent-b'], title: 'Own', halted: 'kept', tries: 2 } };
      writeFileSync(v2(), JSON.stringify(raw));
      listWindowsOn(db).records.forEach((r) => expect(r.hostId).toBe('h-old'));
      warnings = [];
      const s = store(atHost('h-new', BOX));
      expect(s.tabs('p-box').map((t) => t.agentId)).toEqual(['agent-b']);
      expect(json(v2()).profiles[PROFILE]['h-new']['agent-b']).toMatchObject({ projectId: 'p-box', title: 'Own', halted: 'kept', tries: 2 });
      expect(json(v2()).profiles[PROFILE]['h-old']).toBeUndefined();
      expect(warnings.join('\n')).toContain('were dropped');
      // Its one record is where its entry is.
      expect(listWindowsOn(db).records.map((r) => [r.id, r.hostId])).toEqual([['agent-b', 'h-new']]);
    });

    it('with no recorded address in the file, the window record\'s address decides', () => {
      openedOnOldHost();
      const raw = json(v2());
      delete raw.addresses;
      writeFileSync(v2(), JSON.stringify(raw));
      expect(store(atHost('h-new', BOX)).tabs('p-box').map((t) => t.agentId)).toEqual(['agent-b']);
      expect(listWindowsOn(db).records[0]).toMatchObject({ hostId: 'h-new' });
    });

    it('a changed address leaves the tabs on their host with a warning, and the old file keeps them', () => {
      openedOnOldHost();
      warnings = [];
      const s = store(atHost('h-box2', BOX2));
      expect(s.tabs('p-box')).toEqual([]);
      expect(warnings.join('\n')).toContain('stay on the host they ran on');
      expect(listWindowsOn(db).records[0]).toMatchObject({ id: 'agent-b', hostId: 'h-old', conn: BOX });
      s.openTab('p-box', 'agent-c', { harness: 'codex', cwd: '/srv/app', sessionId: 'thr-0000cc' });
      expect(Object.keys(json(v1()).profiles[PROFILE]['p-box']).sort()).toEqual(['agent-b', 'agent-c']);
      expect(json(v2()).profiles[PROFILE]['h-old']['agent-b']).toBeDefined();
      // Back on the old address: the tab is there again.
      expect(store(atHost('h-old', BOX)).tabs('p-box').map((t) => t.agentId)).toEqual(['agent-b']);
    });

    it('a write that leaves an agent known on another host never removes its entry from the old file', () => {
      openedOnOldHost();
      const s = store(atHost('h-box2', BOX2));
      // The same agent id at the new home: written, then it leaves this home (it is still held on h-old).
      s.record('p-box', 'agent-b', { harness: 'codex', cwd: '/srv/app', sessionId: 'thr-0000b2' });
      s.forget('p-box', 'agent-b');
      expect(json(v1()).profiles[PROFILE]['p-box']['agent-b']).toBeDefined();
      expect(json(v2()).profiles[PROFILE]['h-old']['agent-b']).toBeDefined();
    });

    it('a store already in use on the host the entries leave keeps writing to the file (the emptied host is not detached)', () => {
      openedOnOldHost();
      // p-other runs on h-old too; p-box's address resolves to a new host id during the run.
      const homes = { ...atHost('h-old', BOX), 'p-other': { hostId: 'h-old', conn: BOX } };
      const s = store(homes);
      expect(s.tabs('p-other')).toEqual([]); // the store of h-old is in use
      homes['p-box'] = { hostId: 'h-new', conn: BOX };
      expect(s.tabs('p-box').map((t) => t.agentId)).toEqual(['agent-b']); // h-old is now empty
      s.openTab('p-other', 'agent-o', { harness: 'codex', cwd: '/srv/o', sessionId: 'thr-0000oo' });
      expect(json(v2()).profiles[PROFILE]['h-old']['agent-o']).toMatchObject({ projectId: 'p-other' });
      expect(json(v1()).profiles[PROFILE]['p-other']['agent-o']).toBeDefined();
      expect(store(homes).tabs('p-other').map((t) => t.agentId)).toEqual(['agent-o']);
    });

    it('under a newer file an identity change moves no record', () => {
      openedOnOldHost();
      const raw = json(v2());
      writeFileSync(v2(), JSON.stringify({ ...raw, version: 3 }));
      store(atHost('h-new', BOX)).tabs('p-box');
      expect(listWindowsOn(db).records[0]).toMatchObject({ id: 'agent-b', hostId: 'h-old' });
    });
  });

  describe('facts an older build learned about a tab this build knows (B2)', () => {
    async function restorePass(s: ResumeFactsStore, projectId: string) {
      const revived: Array<{ agentId: string; sessionId: string }> = [];
      const restorer = new SessionRestorer({
        store: s,
        sessions: async () => [],
        revive: async (ref, kept) => {
          revived.push({ agentId: ref.agentId, sessionId: kept.sessionId });
          return 'started';
        },
        attach: () => undefined,
        isConnected: () => true,
        warn: () => undefined,
      });
      await restorer.restore(projectId);
      return revived;
    }

    it('Claude: a first turn sent from an older build is kept, so the restore resumes the tab instead of forgetting it', async () => {
      store().openTab('p-local', 'agent-c', { harness: 'claude', cwd: '/w/app', sessionId: 'sess-c001-aaaa', title: 'C' });
      // The older build sends the first message.
      fileResumeFacts(v1, () => PROFILE).noteTurn('p-local', 'agent-c');
      const s = store();
      expect(s.entry('p-local', 'agent-c')).toMatchObject({ conversed: true, tab: true });
      expect(await restorePass(s, 'p-local')).toEqual([{ agentId: 'agent-c', sessionId: 'sess-c001-aaaa' }]);
      expect(s.tabs('p-local').map((t) => t.agentId)).toEqual(['agent-c']);
      expect(records('p-local').map((r) => r.id)).toEqual(['agent-c']);
      expect(json(v1()).profiles[PROFILE]['p-local']['agent-c']).toMatchObject({ conversed: true });
    });

    it('Codex: a thread id an older build learned is kept, and the restore resumes that thread', async () => {
      store().openTab('p-local', 'agent-x', { harness: 'codex', cwd: '/w/app', sessionId: null, title: 'X' });
      fileResumeFacts(v1, () => PROFILE).record('p-local', 'agent-x', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000xx' });
      const s = store();
      expect(s.get('p-local', 'agent-x')).toMatchObject({ sessionId: 'thr-0000xx' });
      expect(await restorePass(s, 'p-local')).toEqual([{ agentId: 'agent-x', sessionId: 'thr-0000xx' }]);
      expect(records('p-local').map((r) => r.id)).toEqual(['agent-x']);
    });

    it('a different session id is taken only when it is the one that can be resumed', () => {
      const claude = (sessionId: string, conversed?: boolean) => ({ harness: 'claude' as const, cwd: '/w', sessionId, ...(conversed ? { conversed: true as const } : {}), tab: true as const });
      const codex = (sessionId: string) => ({ harness: 'codex' as const, cwd: '/w', sessionId, tab: true as const });
      // Ours resumes (a Codex thread): kept.
      expect(mergeOlderFacts(codex('thr-0000aa'), codex('thr-0000bb'))).toBeNull();
      // Ours a Claude session with no turn, theirs had one: theirs.
      expect(mergeOlderFacts(claude('sess-a001-aaaa'), claude('sess-b001-bbbb', true))).toMatchObject({ sessionId: 'sess-b001-bbbb', conversed: true, tab: true });
      // Both had turns: ours.
      expect(mergeOlderFacts(claude('sess-a001-aaaa', true), claude('sess-b001-bbbb', true))).toBeNull();
      // Never a turn cleared, never another harness.
      expect(mergeOlderFacts(claude('sess-a001-aaaa', true), claude('sess-a001-aaaa'))).toBeNull();
      expect(mergeOlderFacts(claude('sess-a001-aaaa'), { ...codex('sess-a001-aaaa') })).toBeNull();
    });
  });

  describe('what this build does not know is kept', () => {
    it('a file of a newer version is read, never renamed, written or mirrored from', () => {
      writeFileSync(v1(), JSON.stringify(OLD, null, 2) + '\n');
      writeFileSync(
        v2(),
        JSON.stringify({
          version: 3,
          profiles: { [PROFILE]: { local: { 'agent-z': { projectId: 'p-local', harness: 'claude', cwd: '/w/app', sessionId: 'sess-z001-aaaa', conversed: true, tab: true } } } },
          future: { x: 1 },
        }),
      );
      const files = [sha(v1()), sha(v2())];
      const s = store();
      expect(s.tabs('p-local').map((t) => t.agentId)).toEqual(['agent-z']);
      s.openTab('p-local', 'agent-n', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000nn' });
      expect([sha(v1()), sha(v2())]).toEqual(files);
      expect(readdirSync(dir).filter((n) => n.includes('.corrupt-'))).toEqual([]);
      expect(warnings.join('\n')).toContain('newer build (version 3)');
    });

    it('a newer file whose other sections are not this shape is still never kept aside or rewritten', () => {
      writeFileSync(v1(), JSON.stringify(OLD, null, 2) + '\n');
      for (const content of [{ version: 3, addresses: [] }, { version: 3, profiles: 7, unhomed: 'x' }]) {
        writeFileSync(v2(), JSON.stringify(content));
        const files = [sha(v1()), sha(v2())];
        warnings = [];
        const s = store();
        expect(s.tabs('p-local')).toEqual([]);
        s.openTab('p-local', 'agent-n', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000nn' });
        expect([sha(v1()), sha(v2())]).toEqual(files);
        expect(readdirSync(dir).filter((n) => n.includes('.corrupt-'))).toEqual([]);
        expect(warnings.join('\n')).toContain('newer build (version 3)');
      }
    });

    it('a newer file larger than the bound is never kept aside', () => {
      writeFileSync(v2(), JSON.stringify({ version: 3, pad: 'x'.repeat(4 * 1024 * 1024 + 10) }));
      const before = sha(v2());
      store().tabs('p-local');
      expect(sha(v2())).toBe(before);
      expect(readdirSync(dir).filter((n) => n.includes('.corrupt-'))).toEqual([]);
    });

    it('under a newer file no window record is written: neither for its tabs nor for a tab opened in this run', () => {
      writeFileSync(
        v2(),
        JSON.stringify({
          version: 3,
          profiles: { [PROFILE]: { local: { 'agent-z': { projectId: 'p-local', harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000zz', tab: true } } } },
        }),
      );
      const s = store();
      s.open();
      expect(records()).toEqual([]);
      s.openTab('p-local', 'agent-n', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000nn' });
      s.mark('p-local', 'agent-z', { title: 'Z' });
      expect(records()).toEqual([]);
      expect(changed).toEqual([]);
    });

    it('a rewrite keeps unknown entry fields, an entry of an unknown harness, other profiles and top-level keys', () => {
      writeFileSync(
        v2(),
        JSON.stringify({
          version: 2,
          profiles: {
            [PROFILE]: {
              local: {
                'agent-k': { projectId: 'p-local', harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000kk', tab: true, futureField: { a: 1 } },
                'agent-g': { projectId: 'p-local', harness: 'gemini', cwd: '/w/app', sessionId: 'g-1', tab: true },
              },
            },
            [OTHER]: { local: { 'agent-o': { projectId: 'p-o', harness: 'claude', cwd: '/o', sessionId: null } } },
          },
          futureKey: [1, 2],
        }),
      );
      const s = store();
      s.openTab('p-local', 'agent-n', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000nn' });
      s.mark('p-local', 'agent-k', { title: 'K' });
      const after = json(v2());
      expect(after.futureKey).toEqual([1, 2]);
      expect(after.profiles[OTHER]).toEqual({ local: { 'agent-o': { projectId: 'p-o', harness: 'claude', cwd: '/o', sessionId: null } } });
      expect(after.profiles[PROFILE].local['agent-k']).toMatchObject({ futureField: { a: 1 }, title: 'K' });
      expect(after.profiles[PROFILE].local['agent-g']).toEqual({ projectId: 'p-local', harness: 'gemini', cwd: '/w/app', sessionId: 'g-1', tab: true });
      expect(after.profiles[PROFILE].local['agent-n']).toBeDefined();
    });

    it('a home that cannot be read stops the import: nothing marked imported, the old file stays whole; the next start imports', () => {
      writeFileSync(v1(), JSON.stringify(OLD, null, 2) + '\n');
      const throwing = agentWindowFacts({
        path: v2,
        legacyPath: v1,
        profileHash: () => PROFILE,
        homeOf: (projectId) => {
          if (projectId === 'p-box') throw new Error('host records not readable');
          return HOMES[projectId] ?? null;
        },
        windows: registry(),
        mirrorMark: { get: () => mark, set: (h) => (mark = h) },
        warn: (m) => warnings.push(m),
      });
      expect(throwing.tabs('p-local').map((t) => t.agentId)).toEqual(['agent-a1', 'agent-a2']);
      expect(existsSync(v2())).toBe(false);
      expect(mark).toBeNull();
      throwing.openTab('p-local', 'agent-n', { harness: 'codex', cwd: '/w/app', sessionId: 'thr-0000nn' });
      const section = json(v1()).profiles[PROFILE];
      expect(Object.keys(section['p-box']).sort()).toEqual(['agent-a3', 'agent-a4']);
      expect(section['p-ghost']).toBeDefined();
      expect(section['p-local']['agent-n']).toBeDefined();
      expect(existsSync(v2())).toBe(false);
      const s = store();
      expect(s.tabs('p-box').map((t) => t.agentId)).toEqual(['agent-a3']);
      expect(s.tabs('p-local').map((t) => t.agentId)).toEqual(['agent-a1', 'agent-a2', 'agent-n']);
      expect(existsSync(v2())).toBe(true);
    });
  });

  describe('membership: a listing never removes a tab or its record', () => {
    /** A connected project's restore pass over the new memory, with a helper that answers `listing`. */
    function pass(s: ResumeFactsStore, listing: () => Promise<ListedSession[]>, revive: () => Promise<'started'> = async () => 'started') {
      const revived: PaneRef[] = [];
      const restorer = new SessionRestorer({
        store: s,
        sessions: listing,
        revive: async (ref) => {
          revived.push(ref);
          return revive();
        },
        attach: () => undefined,
        isConnected: () => true,
        warn: () => undefined,
      });
      return { restorer, revived };
    }

    it('an empty listing, a failed listing and a failed start leave every remembered tab and its record', async () => {
      const s = store();
      s.openTab('p-box', 'agent-r1', { harness: 'codex', cwd: '/srv/app', sessionId: 'thr-0000r1', title: 'R1' });
      expect(records('p-box').map((r) => r.id)).toEqual(['agent-r1']);
      // The helper lists nothing (every broker gone): the tab is started again, never dropped.
      const empty = pass(s, async () => []);
      await empty.restorer.restore('p-box');
      expect(empty.revived.map((r) => r.agentId)).toEqual(['agent-r1']);
      expect(empty.restorer.tabs('p-box', []).map((h) => h.agentId)).toEqual(['agent-r1']);
      // A helper that cannot be asked.
      const failed = pass(s, async () => {
        throw new Error('the helper cannot be reached now');
      });
      await expect(failed.restorer.restore('p-box')).rejects.toThrow('cannot be reached');
      // A start that fails: the tab stays, not running, with the reason.
      const refused = pass(s, async () => [], async () => {
        throw new Error('no harness');
      });
      await refused.restorer.restore('p-box');
      expect(s.entry('p-box', 'agent-r1')).toMatchObject({ tab: true, halted: expect.stringContaining('no harness') });
      expect(records('p-box').map((r) => r.id)).toEqual(['agent-r1']);
      expect(s.tabs('p-box').map((t) => t.agentId)).toEqual(['agent-r1']);
    });

    it('a session the helper lists gets a tab and a record; its close removes both', () => {
      const s = store();
      s.openTab('p-local', 'agent-l1', { harness: 'claude', cwd: '/w/app', sessionId: 'sess-l001-aaaa', title: 'L' });
      expect(changed).toEqual(['p-local']);
      s.mark('p-local', 'agent-l1', { title: 'Renamed' });
      expect(listWindowsOn(db).records[0]!.title).toBe('Renamed');
      s.markClosed('p-local', 'agent-l1');
      expect(records()).toEqual([{ id: 'agent-l1', projectId: 'p-local', hostId: 'local', closed: true }]);
      s.forget('p-local', 'agent-l1');
      expect(records()).toEqual([]);
    });
  });
});

describeDb('the window registry', () => {
  beforeEach(() => {
    db = new Database(':memory:');
    runMigrations(db);
    warnings = [];
    changed = [];
  });
  afterEach(() => db.close());

  const w = { agentId: 'agent-1', projectId: 'p1', hostId: 'h-box', conn: BOX, directory: '/srv/app', harness: 'codex' as const, title: 'T' };

  it('records once, announces only a change, and names the owner on its own host only', () => {
    const r = registry();
    r.opened(w);
    r.opened(w);
    expect(changed).toEqual(['p1']);
    expect(r.list('p1').map((x) => x.id)).toEqual(['agent-1']);
    expect(r.owner('h-box', 'agent-1')).toBe('p1');
    expect(r.owner('local', 'agent-1')).toBeNull();
    expect(r.owner('h-box', 'agent-unknown')).toBeNull();
  });

  it('says when an agent’s record is on ANOTHER host (a closed one too), after the tab memory was reconciled; never for no record or an unreadable store', () => {
    const order: string[] = [];
    const r = new WindowRegistry({ db: () => db, ready: () => void order.push('ready'), warn: (m) => warnings.push(m) });
    r.opened(w);
    expect(r.elsewhere('local', 'agent-1')).toBe(true);
    expect(order).toEqual(['ready']);
    expect(r.elsewhere('h-box', 'agent-1')).toBe(false);
    expect(r.elsewhere('local', 'agent-unknown')).toBe(false);
    r.closed('agent-1');
    expect(r.elsewhere('local', 'agent-1')).toBe(true);
    const broken = new WindowRegistry({
      db: () => {
        throw new Error('store closed');
      },
      warn: (m) => warnings.push(m),
    });
    expect(broken.elsewhere('local', 'agent-1')).toBe(false);
    expect(warnings.join('\n')).toContain('store closed');
  });

  it('a closed mark hides the window from the listing and a reopen lifts it; a removal deletes it', () => {
    const r = registry();
    r.opened(w);
    r.closed('agent-1');
    expect(r.list('p1')).toEqual([]);
    r.opened(w);
    expect(r.list('p1')).toHaveLength(1);
    r.removed('agent-1');
    expect(listWindowsOn(db).records).toEqual([]);
  });

  it('a write that fails is logged and never thrown', () => {
    const r = new WindowRegistry({
      db: () => {
        throw new Error('store closed');
      },
      warn: (m) => warnings.push(m),
    });
    expect(() => r.opened(w)).not.toThrow();
    expect(r.owner('h-box', 'agent-1')).toBeNull();
    expect(warnings.join('\n')).toContain('store closed');
  });
});

describeDb('a /cd: the tab memory and the window record follow the directory', () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agent-windows-'));
    db = new Database(':memory:');
    runMigrations(db);
    mark = null;
    warnings = [];
    changed = [];
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const directoryOf = (agentId: string) => listWindowsOn(db).records.find((r) => r.id === agentId)?.directory;

  it("the restorer's move rewrites only the directory, and the record and the older builds' mirror follow", () => {
    const s = store();
    const sid = '5f0c1e2a-0000-4000-8000-0000000000a1';
    s.openTab('p-local', 'agent-m1', { harness: 'claude', cwd: '/w/app', sessionId: sid, title: 'Main' });
    changed.length = 0;
    const restorer = new SessionRestorer({ store: s, sessions: async () => [], revive: async () => 'started', attach: () => undefined, isConnected: () => true });
    restorer.moved({ projectId: 'p-local', agentId: 'agent-m1' }, '/w/lib');
    expect(s.entry('p-local', 'agent-m1')).toMatchObject({ harness: 'claude', cwd: '/w/lib', sessionId: sid, title: 'Main', tab: true });
    expect(directoryOf('agent-m1')).toBe('/w/lib');
    expect(changed).toEqual(['p-local']);
    expect(json(v1()).profiles[PROFILE]['p-local']['agent-m1']).toMatchObject({ cwd: '/w/lib', sessionId: sid });
    // The same directory again changes nothing; an agent with no entry gets none.
    restorer.moved({ projectId: 'p-local', agentId: 'agent-m1' }, '/w/lib');
    restorer.moved({ projectId: 'p-local', agentId: 'agent-none' }, '/w/lib');
    expect(changed).toEqual(['p-local']);
    expect(s.get('p-local', 'agent-none')).toBeNull();
  });

  it('a window record moved on its own keeps everything else, and a relative directory is refused (logged)', () => {
    const r = registry();
    r.opened({ agentId: 'agent-1', projectId: 'p1', hostId: 'h-box', conn: BOX, directory: '/srv/app', harness: 'codex', title: 'T' });
    changed.length = 0;
    r.moved('agent-1', '/srv/other');
    r.moved('agent-1', '/srv/other');
    expect(changed).toEqual(['p1']);
    expect(listWindowsOn(db).records[0]).toMatchObject({ id: 'agent-1', directory: '/srv/other', hostId: 'h-box', title: 'T', harness: 'codex' });
    r.moved('agent-1', 'relative');
    expect(directoryOf('agent-1')).toBe('/srv/other');
    expect(warnings.join('\n')).toMatch(/not absolute/);
  });
});
