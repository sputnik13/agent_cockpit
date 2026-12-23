/**
 * Host records (step 3c) and the persisted-data rules they must keep: an existing
 * profile loads unchanged, nothing in `agent_cockpit_projects` is rewritten, and an
 * older build (the migrations before 0014, the same project store code) still
 * reads and writes the profile after the new build used it, with nothing lost when
 * the new build opens it again. Real migrations through the real runner over an
 * in-memory SQLite database.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteConnectionSpec } from '@shared/providers/types';

vi.mock('electron', () => ({ app: { getPath: () => '/nonexistent' } }));

import { migrations } from './migrations';
import { runMigrations } from './sqlite';
import { addProjectOn, listProjectsOn, removeProjectOn, reorderProjectsOn } from './projects';
import {
  addHostOn,
  applyHostEditOn,
  ensureHostRecordsOn,
  HostEditConflictError,
  HostRemoveRefusedError,
  hostUsesOn,
  listHostAddressesOn,
  listHostRecordsOn,
  removeHostOn,
  setHostLabelOn,
} from './hosts';
import { insertWindowOn, setWindowClosedOn } from './windows';
import { createHomelessProjectOn, setPanelLocationOn } from './projectMeta';
import { createNoteOn, deleteNoteOn } from './notes';
import { setNoteLocationOn } from './noteLocations';
import { locationKey } from '@shared/hostProject/keys';

type DB = Database.Database;

/** The migrations an older build (before first-class hosts) knows. */
const OLDER_BUILD = migrations.filter((m) => m.version < '0014');

const remote = (host: string, remotePath: string): RemoteConnectionSpec => ({
  kind: 'remote',
  host,
  user: 'dev',
  port: 22,
  remotePath,
});

function dbUsable(): boolean {
  try {
    new Database(':memory:').close();
    return true;
  } catch {
    return false;
  }
}

const describeDb = dbUsable() ? describe : describe.skip;

/** Every row of a table, in rowid order, as plain objects (a byte-level comparison of its content). */
function dump(db: DB, table: string): unknown[] {
  return db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all();
}

describeDb('host records', () => {
  let db: DB;

  beforeEach(() => {
    db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
  });

  afterEach(() => {
    db.close();
  });

  it('0014 follows the older list, and it only creates a table (no ALTER, UPDATE or DROP of an existing one)', () => {
    const at = migrations.findIndex((m) => m.version === '0014_agent_cockpit_hosts');
    expect(OLDER_BUILD.length).toBe(at);
    const sql = migrations[at]!.sql.replace(/--.*$/gm, '');
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS agent_cockpit_hosts/);
    expect(sql).not.toMatch(/\b(ALTER|UPDATE|DROP|DELETE|INSERT)\b/i);
  });

  it('an existing profile loads unchanged: projects, order and active pointer are byte-identical after the upgrade', () => {
    runMigrations(db, OLDER_BUILD);
    const a = addProjectOn(db, { label: 'alpha', connection: { kind: 'local', rootPath: '/repos/alpha' } });
    const b = addProjectOn(db, { label: 'beta', connection: remote('box', '/srv/beta') });
    reorderProjectsOn(db, [b.id, a.id]);
    db.prepare('INSERT INTO agent_cockpit_active_project (singleton, id) VALUES (0, ?)').run(b.id);
    const before = { projects: dump(db, 'agent_cockpit_projects'), active: dump(db, 'agent_cockpit_active_project') };
    const listed = listProjectsOn(db);

    runMigrations(db); // the new build opens the profile
    ensureHostRecordsOn(db, ['k-box']); // and uses hosts

    expect(dump(db, 'agent_cockpit_projects')).toEqual(before.projects);
    expect(dump(db, 'agent_cockpit_active_project')).toEqual(before.active);
    expect(listProjectsOn(db)).toEqual(listed);
  });

  it('an older build reads and writes the profile after the new build, and the new build then keeps its host data', () => {
    runMigrations(db); // new build
    const a = addProjectOn(db, { label: 'a', connection: remote('box', '/srv/a') });
    const [record] = ensureHostRecordsOn(db, ['k-box']);
    setHostLabelOn(db, record!.id, 'Build box');

    // The older build: its runner skips every version it knows and ignores 0014 it does not.
    expect(() => runMigrations(db, OLDER_BUILD)).not.toThrow();
    expect(listProjectsOn(db).map((p) => p.id)).toEqual([a.id]);
    const c = addProjectOn(db, { label: 'c', connection: remote('other', '/srv/c') });
    removeProjectOn(db, a.id);
    expect(listProjectsOn(db).map((p) => p.id)).toEqual([c.id]);

    // The new build again: nothing re-applied, the old host keeps its id and name, the new one is added.
    runMigrations(db);
    const records = ensureHostRecordsOn(db, ['k-other']);
    expect(records.map((r) => [r.id === record!.id, r.identityKey, r.label])).toEqual([
      [true, 'k-box', 'Build box'],
      [false, 'k-other', null],
    ]);
    expect(dump(db, 'migrations').map((r) => (r as { version: string }).version)).toEqual(
      migrations.map((m) => m.version),
    );
  });

  it('ensure creates one record per new identity, keeps existing ids and names, and is idempotent', () => {
    runMigrations(db);
    const first = ensureHostRecordsOn(db, ['k1', 'k2', 'k1']);
    expect(first.map((r) => r.identityKey)).toEqual(['k1', 'k2']);
    expect(first.every((r) => r.label === null)).toBe(true);
    setHostLabelOn(db, first[0]!.id, 'one');
    const again = ensureHostRecordsOn(db, ['k2', 'k3', 'k1']);
    expect(again.map((r) => [r.identityKey, r.label])).toEqual([
      ['k1', 'one'],
      ['k2', null],
      ['k3', null],
    ]);
    expect(again[0]!.id).toBe(first[0]!.id);
    expect(again[1]!.id).toBe(first[1]!.id);
    expect(listHostRecordsOn(db)).toEqual(again);
  });

  it('a name can be set and cleared; an unknown id changes nothing', () => {
    runMigrations(db);
    const [r] = ensureHostRecordsOn(db, ['k1']);
    expect(setHostLabelOn(db, r!.id, 'named')).toBe(true);
    expect(listHostRecordsOn(db)[0]!.label).toBe('named');
    expect(setHostLabelOn(db, r!.id, null)).toBe(true);
    expect(listHostRecordsOn(db)[0]!.label).toBeNull();
    expect(setHostLabelOn(db, 'nope', 'x')).toBe(false);
  });

  it('0019 only creates the host-address table; a profile at the build before it keeps every row and the hosts table', () => {
    const at = migrations.findIndex((m) => m.version === '0019_agent_cockpit_host_addresses');
    expect(at).toBeGreaterThan(migrations.findIndex((m) => m.version === '0018_agent_cockpit_model_meta'));
    const sql = migrations[at]!.sql.replace(/--.*$/gm, '');
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS agent_cockpit_host_addresses/);
    expect(sql).not.toMatch(/\b(ALTER|UPDATE|DROP|DELETE|INSERT|REFERENCES)\b/i);

    const before0019 = migrations.slice(0, at);
    runMigrations(db, before0019);
    addProjectOn(db, { label: 'a', connection: remote('box', '/srv/a') });
    const [record] = ensureHostRecordsOn(db, ['k-box']);
    setHostLabelOn(db, record!.id, 'Build box');
    const hostsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'agent_cockpit_hosts'").get() as { sql: string }).sql;
    const rows = { projects: dump(db, 'agent_cockpit_projects'), hosts: dump(db, 'agent_cockpit_hosts') };
    runMigrations(db);
    expect(dump(db, 'agent_cockpit_projects')).toEqual(rows.projects);
    expect(dump(db, 'agent_cockpit_hosts')).toEqual(rows.hosts);
    expect((db.prepare("SELECT sql FROM sqlite_master WHERE name = 'agent_cockpit_hosts'").get() as { sql: string }).sql).toBe(hostsSql);
    // The build before reads the profile after a host was added: its runner ignores 0019, its records are intact.
    addHostOn(db, { identityKey: 'k-new', label: null, address: { user: 'dev', host: 'new', port: 22 } });
    expect(() => runMigrations(db, before0019)).not.toThrow();
    expect(listHostRecordsOn(db).map((r) => r.identityKey)).toEqual(['k-box', 'k-new']);
  });

  it('Add host stores the address with a new record, or brings back a remembered one with its id', () => {
    runMigrations(db);
    const [old] = ensureHostRecordsOn(db, ['k-old']);
    const added = addHostOn(db, {
      identityKey: 'k-new',
      label: 'New',
      address: { user: 'dev', host: 'new', port: 2222, identityPath: '/k/id' },
    });
    expect(added).toMatchObject({ identityKey: 'k-new', label: 'New' });
    const back = addHostOn(db, { identityKey: 'k-old', label: null, address: { user: 'dev', host: 'old', port: 22 } });
    expect(back.id).toBe(old!.id);
    expect(back.label).toBeNull();
    expect(Object.fromEntries(listHostAddressesOn(db))).toEqual({
      [added.id]: { user: 'dev', host: 'new', port: 2222, identityPath: '/k/id' },
      [old!.id]: { user: 'dev', host: 'old', port: 22 },
    });
  });

  it('an edit of a host added without a project stores its new address, re-keyed or not, under the same id', () => {
    runMigrations(db);
    const added = addHostOn(db, {
      identityKey: 'k-lone',
      label: 'Lone',
      address: { user: 'dev', host: 'lone', port: 22, identityPath: '/k/id' },
    });
    // To another identity: the record is re-keyed and the listed address is the new one, with nothing else.
    applyHostEditOn(db, {
      projects: [],
      rekey: { hostId: added.id, identityKey: 'k-lone2' },
      address: { hostId: added.id, address: { user: 'ops', host: 'lone2', port: 2200, identityPath: '/k/id' } },
    });
    expect(listHostRecordsOn(db)).toEqual([{ ...added, identityKey: 'k-lone2' }]);
    expect(Object.fromEntries(listHostAddressesOn(db))).toEqual({
      [added.id]: { user: 'ops', host: 'lone2', port: 2200, identityPath: '/k/id' },
    });
    // Same identity (an alias of the same machine): only the address changes.
    applyHostEditOn(db, {
      projects: [],
      address: { hostId: added.id, address: { user: 'ops', host: 'alias-lone2', port: 2200, identityPath: '/k/id' } },
    });
    expect(listHostRecordsOn(db)).toEqual([{ ...added, identityKey: 'k-lone2' }]);
    expect(listHostAddressesOn(db).get(added.id)).toEqual({ user: 'ops', host: 'alias-lone2', port: 2200, identityPath: '/k/id' });
  });

  it('a confirmed edit rewrites only user, host and port of each project, re-keys the host and keeps its id', () => {
    runMigrations(db);
    const a = addProjectOn(db, { label: 'a', connection: { ...remote('box', '/srv/a'), identityPath: '/k/a' } });
    const local = addProjectOn(db, { label: 'l', connection: { kind: 'local', rootPath: '/l' } });
    const [r] = ensureHostRecordsOn(db, ['k-box']);
    setHostLabelOn(db, r!.id, 'Build');
    const before = dump(db, 'agent_cockpit_projects') as Array<Record<string, unknown>>;
    const expectA = listProjectsOn(db).find((p) => p.id === a.id)!.connection as RemoteConnectionSpec;
    applyHostEditOn(db, {
      projects: [{ id: a.id, expect: expectA, connection: { ...expectA, user: 'ops', host: 'box2', port: 2200 } }],
      rekey: { hostId: r!.id, identityKey: 'k-box2' },
    });
    const after = dump(db, 'agent_cockpit_projects') as Array<Record<string, unknown>>;
    expect(listProjectsOn(db).find((p) => p.id === a.id)!.connection).toEqual({
      kind: 'remote',
      host: 'box2',
      user: 'ops',
      port: 2200,
      remotePath: '/srv/a',
      identityPath: '/k/a',
    });
    // Every other column and row is as it was.
    expect(after.map(({ connection_json: _c, ...rest }) => rest)).toEqual(before.map(({ connection_json: _c, ...rest }) => rest));
    expect(after.find((x) => x.id === local.id)).toEqual(before.find((x) => x.id === local.id));
    expect(listHostRecordsOn(db)).toEqual([{ ...r!, identityKey: 'k-box2', label: 'Build' }]);
  });

  it('a project that changed since the preview fails the whole edit and writes nothing', () => {
    runMigrations(db);
    const a = addProjectOn(db, { label: 'a', connection: remote('box', '/srv/a') });
    const b = addProjectOn(db, { label: 'b', connection: remote('box', '/srv/b') });
    const [r] = ensureHostRecordsOn(db, ['k-box']);
    const snapshot = { projects: dump(db, 'agent_cockpit_projects'), hosts: dump(db, 'agent_cockpit_hosts') };
    const next = (s: RemoteConnectionSpec): RemoteConnectionSpec => ({ ...s, host: 'box2' });
    expect(() =>
      applyHostEditOn(db, {
        projects: [
          { id: a.id, expect: remote('box', '/srv/a'), connection: next(remote('box', '/srv/a')) },
          { id: b.id, expect: remote('box', '/srv/OTHER'), connection: next(remote('box', '/srv/b')) },
        ],
        rekey: { hostId: r!.id, identityKey: 'k-box2' },
        address: { hostId: r!.id, address: { user: 'dev', host: 'box2', port: 22 } },
      }),
    ).toThrow(HostEditConflictError);
    expect(dump(db, 'agent_cockpit_projects')).toEqual(snapshot.projects);
    expect(dump(db, 'agent_cockpit_hosts')).toEqual(snapshot.hosts);
    expect(listHostAddressesOn(db).size).toBe(0);
  });

  describe('removing a host added by mistake', () => {
    /** The identity of a connection, as main's `identify` keys it (here: the typed host). */
    const keyOf = (spec: RemoteConnectionSpec): string => `k-${spec.host}`;
    const lone = { user: 'dev', host: 'lone', port: 22 };
    const setupLone = (): string => {
      runMigrations(db);
      return addHostOn(db, { identityKey: 'k-lone', label: 'Lone', address: lone }).id;
    };
    const snapshot = (): unknown => ({
      hosts: dump(db, 'agent_cockpit_hosts'),
      addresses: dump(db, 'agent_cockpit_host_addresses'),
      projects: dump(db, 'agent_cockpit_projects'),
    });

    it('deletes only its address row and clears its name; the record stays, so Add of the same address gets its id back', () => {
      const id = setupLone();
      const other = addProjectOn(db, { label: 'x', connection: remote('box', '/srv/x') });
      const projects = dump(db, 'agent_cockpit_projects');
      removeHostOn(db, { hostId: id, expect: lone, keyOf });
      expect(listHostAddressesOn(db).size).toBe(0);
      expect(listHostRecordsOn(db)).toEqual([expect.objectContaining({ id, identityKey: 'k-lone', label: null })]);
      expect(dump(db, 'agent_cockpit_projects')).toEqual(projects); // never touched
      expect(other.id).toBeDefined();
      const again = addHostOn(db, { identityKey: 'k-lone', label: null, address: lone });
      expect(again).toMatchObject({ id, label: null });
      expect(Object.fromEntries(listHostAddressesOn(db))).toEqual({ [id]: lone });
    });

    it('refuses, writing nothing, when a project has its identity (checked inside the transaction)', () => {
      const id = setupLone();
      addProjectOn(db, { label: 'p', connection: remote('lone', '/srv/p') });
      const before = snapshot();
      expect(() => removeHostOn(db, { hostId: id, expect: lone, keyOf })).toThrow(HostRemoveRefusedError);
      expect(snapshot()).toEqual(before);
    });

    it('refuses when a remote project connection cannot be read (it might be on the host)', () => {
      const id = setupLone();
      const p = addProjectOn(db, { label: 'p', connection: remote('box', '/srv/p') });
      db.prepare('UPDATE agent_cockpit_projects SET connection_json = ? WHERE id = ?').run('{not json', p.id);
      const before = snapshot();
      expect(() => removeHostOn(db, { hostId: id, expect: lone, keyOf })).toThrow(/cannot be read/);
      expect(snapshot()).toEqual(before);
    });

    it.each([
      [
        'a window record',
        (db: DB, id: string) =>
          insertWindowOn(db, { id: 'w1', projectId: 'gone', kind: 'terminal', hostId: id, conn: lone, directory: '/srv' }),
      ],
      ['a panel pin', (db: DB, id: string) => setPanelLocationOn(db, 'p1', { mode: 'pinned', hostId: id, root: '/srv' })],
      [
        'a note location',
        (db: DB, id: string) => {
          const note = createNoteOn(db, { projectId: 'p1', targetKind: 'project', targetId: 'p1', body: 'n' });
          setNoteLocationOn(db, note.id, locationKey(id, '/srv'));
        },
      ],
    ])('refuses, writing nothing, while %s names the host', (_what, use) => {
      const id = setupLone();
      use(db, id);
      const before = snapshot();
      expect(() => removeHostOn(db, { hostId: id, expect: lone, keyOf })).toThrow(HostRemoveRefusedError);
      expect(snapshot()).toEqual(before);
    });

    it('removes a host whose only window record is a terminal the user closed', () => {
      const id = setupLone();
      insertWindowOn(db, { id: 'w1', projectId: 'p1', kind: 'terminal', hostId: id, conn: lone, directory: '/srv' });
      setWindowClosedOn(db, 'w1', '2026-12-22T10:00:00Z');
      removeHostOn(db, { hostId: id, expect: lone, keyOf });
      expect(listHostAddressesOn(db).has(id)).toBe(false);
    });

    it('counts what names each host; records of removed projects apart; a note location whose note is gone counts for nothing', () => {
      const id = setupLone();
      const live = addProjectOn(db, { label: 'live', connection: remote('box', '/srv/live') });
      const homeless = createHomelessProjectOn(db, 'no window yet');
      insertWindowOn(db, { id: 'w1', projectId: live.id, kind: 'terminal', hostId: id, conn: lone, directory: '/srv' });
      insertWindowOn(db, { id: 'w3', projectId: homeless.projectId, kind: 'terminal', hostId: id, conn: lone, directory: '/srv' });
      insertWindowOn(db, { id: 'w4', projectId: 'removed', kind: 'terminal', hostId: id, conn: lone, directory: '/srv' });
      insertWindowOn(db, { id: 'w2', projectId: 'removed', kind: 'terminal', hostId: 'local', directory: '/a' });
      setPanelLocationOn(db, 'p1', { mode: 'pinned', hostId: id, root: '/srv' });
      setPanelLocationOn(db, 'p2', { mode: 'follow' });
      const kept = createNoteOn(db, { projectId: 'p1', targetKind: 'project', targetId: 'p1', body: 'a' });
      const gone = createNoteOn(db, { projectId: 'p1', targetKind: 'project', targetId: 'p1', body: 'b' });
      setNoteLocationOn(db, kept.id, locationKey(id, '/srv'));
      setNoteLocationOn(db, gone.id, locationKey(id, '/srv/b'));
      deleteNoteOn(db, gone.id);
      expect(Object.fromEntries(hostUsesOn(db))).toEqual({
        [id]: { windows: 2, orphanWindows: 1, pins: 1, notes: 1 },
        local: { windows: 0, orphanWindows: 1, pins: 0, notes: 0 },
      });
      // A terminal record the user closed (forgotten while its host could not destroy it) remembers nothing; an
      // agent record marked closed still does (reopening its agent clears the mark).
      insertWindowOn(db, { id: 'w5', projectId: live.id, kind: 'terminal', hostId: id, conn: lone, directory: '/srv' });
      setWindowClosedOn(db, 'w5', '2026-12-22T10:00:00Z');
      insertWindowOn(db, { id: 'w6', projectId: live.id, kind: 'agent', hostId: 'local', directory: '/a', harness: 'claude' });
      setWindowClosedOn(db, 'w6', '2026-12-22T10:00:00Z');
      expect(Object.fromEntries(hostUsesOn(db))).toEqual({
        [id]: { windows: 2, orphanWindows: 1, pins: 1, notes: 1 },
        local: { windows: 1, orphanWindows: 1, pins: 0, notes: 0 },
      });
      db.prepare('DELETE FROM agent_cockpit_windows WHERE id IN (?, ?)').run('w5', 'w6');
      // A record of a removed project still refuses the removal (nothing can clear it yet).
      db.prepare('DELETE FROM agent_cockpit_windows WHERE id IN (?, ?)').run('w1', 'w3');
      db.prepare('DELETE FROM agent_cockpit_project_meta').run();
      db.prepare('DELETE FROM agent_cockpit_note_locations').run();
      expect(() => removeHostOn(db, { hostId: id, expect: lone, keyOf })).toThrow(HostRemoveRefusedError);
      expect(listHostAddressesOn(db).has(id)).toBe(true);
    });

    it('refuses a host listed only through its projects (no stored address), an unknown id, and a changed address', () => {
      runMigrations(db);
      const [r] = ensureHostRecordsOn(db, ['k-box']);
      expect(() => removeHostOn(db, { hostId: r!.id, expect: lone, keyOf })).toThrow(/added in the Hosts dialog/);
      expect(() => removeHostOn(db, { hostId: 'nope', expect: lone, keyOf })).toThrow(/unknown host/);
      const id = addHostOn(db, { identityKey: 'k-lone', label: null, address: lone }).id;
      const before = snapshot();
      expect(() => removeHostOn(db, { hostId: id, expect: { ...lone, port: 2222 }, keyOf })).toThrow(/changed since/);
      expect(snapshot()).toEqual(before);
    });

    it('an older build (before 0019) still opens the profile after a removal and lists its projects', () => {
      const id = setupLone();
      const p = addProjectOn(db, { label: 'p', connection: remote('box', '/srv/p') });
      removeHostOn(db, { hostId: id, expect: lone, keyOf });
      expect(() => runMigrations(db, migrations.filter((m) => m.version < '0019'))).not.toThrow();
      expect(listProjectsOn(db).map((x) => x.id)).toEqual([p.id]);
    });
  });
});
