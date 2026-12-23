/**
 * App-local host records (docs/DESIGN.md "Hosts (persisted data)"; Add host
 * and address edits).
 *
 * A host is derived from the projects that use it; a row of `agent_cockpit_hosts`
 * keeps only what the projects cannot hold: a stable `id` per host identity and the
 * user's name for the host. Rows are created on demand for identities the projects
 * name and are never deleted (a host whose projects are all removed keeps its id and
 * name, so adding a project on it again finds them).
 *
 * `agent_cockpit_host_addresses` (0019) holds the typed address of a host added in the
 * Hosts dialog, so it is listed before any project uses it. Removing such a host (one
 * added by mistake, with nothing using it) deletes only its row there and clears its
 * name (`removeHostOn`); its `agent_cockpit_hosts` row stays.
 *
 * `agent_cockpit_projects` is written here in exactly one place: an address edit the
 * user confirmed (`applyHostEditOn`), which sets the user, host and port of each
 * project of the host in the same transaction as the host's own rows, and only when
 * every project still has the connection the preview showed. An older build reads
 * those projects exactly as if each had been edited in Manage projects.
 *
 * As in ./projects.ts, each public function wraps a `*On(db, ...)` core that takes
 * an explicit database, so tests drive an in-memory one.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { HostAddress, HostUses } from '@shared/hosts';
import { LOCATION_KEY_SEPARATOR } from '@shared/hostProject/keys';
import type { RemoteConnectionSpec } from '@shared/providers/types';
import { getDb } from './sqlite';

type DB = Database.Database;

/** A stored host record. */
export interface HostRecord {
  id: string;
  /** The host identity (the SSH pool key, `hostLinkKey`). */
  identityKey: string;
  /** The user's name for the host; null means the default name. */
  label: string | null;
  createdAt: string;
}

interface HostRow {
  id: string;
  identity_key: string;
  label: string | null;
  created_at: string;
}

interface AddressRow {
  host_id: string;
  user_name: string;
  host_name: string;
  port: number;
  identity_path: string | null;
}

function rowToRecord(row: HostRow): HostRecord {
  return { id: row.id, identityKey: row.identity_key, label: row.label, createdAt: row.created_at };
}

/** Every stored host, oldest first (the order hues are assigned in). */
export function listHostRecordsOn(db: DB): HostRecord[] {
  return db
    .prepare<[], HostRow>(
      'SELECT id, identity_key, label, created_at FROM agent_cockpit_hosts ORDER BY created_at ASC, rowid ASC',
    )
    .all()
    .map(rowToRecord);
}

/**
 * The records of `identityKeys`, creating one (a new id, no name) for each key
 * that has none. Existing records are never changed. Returns every stored record,
 * oldest first. One transaction.
 */
export function ensureHostRecordsOn(db: DB, identityKeys: readonly string[]): HostRecord[] {
  const insert = db.prepare(
    `INSERT INTO agent_cockpit_hosts (id, identity_key, label, created_at)
       VALUES (?, ?, NULL, ?)
       ON CONFLICT(identity_key) DO NOTHING`,
  );
  db.transaction(() => {
    const known = new Set(listHostRecordsOn(db).map((r) => r.identityKey));
    // Records made in one batch may share a time: the listing breaks ties by rowid (insertion order).
    for (const key of identityKeys) {
      if (known.has(key)) continue;
      known.add(key);
      insert.run(randomUUID(), key, new Date().toISOString());
    }
  })();
  return listHostRecordsOn(db);
}

/** Set (or clear, with null) a host's name. Returns false when no host has that id. */
export function setHostLabelOn(db: DB, id: string, label: string | null): boolean {
  return db.prepare('UPDATE agent_cockpit_hosts SET label = ? WHERE id = ?').run(label, id).changes > 0;
}

/** The stored addresses of hosts added in the Hosts dialog, by host id. */
export function listHostAddressesOn(db: DB): Map<string, HostAddress> {
  const rows = db
    .prepare<[], AddressRow>(
      'SELECT host_id, user_name, host_name, port, identity_path FROM agent_cockpit_host_addresses',
    )
    .all();
  return new Map(
    rows.map((r) => [
      r.host_id,
      {
        user: r.user_name,
        host: r.host_name,
        port: r.port,
        ...(r.identity_path !== null ? { identityPath: r.identity_path } : {}),
      },
    ]),
  );
}

function putAddress(db: DB, hostId: string, address: HostAddress): void {
  db.prepare(
    `INSERT INTO agent_cockpit_host_addresses (host_id, user_name, host_name, port, identity_path, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(host_id) DO UPDATE SET
         user_name = excluded.user_name, host_name = excluded.host_name, port = excluded.port,
         identity_path = excluded.identity_path, updated_at = excluded.updated_at`,
  ).run(hostId, address.user, address.host, address.port, address.identityPath ?? null, new Date().toISOString());
}

/**
 * Add a host without a project: the record of `identityKey` (created when there is none; an existing one keeps its
 * id, so a host remembered from removed projects comes back), its stored address, and, when `label` is given, its
 * name. One transaction. Returns the record.
 */
export function addHostOn(db: DB, input: { identityKey: string; label: string | null; address: HostAddress }): HostRecord {
  return db.transaction(() => {
    ensureHostRecordsOn(db, [input.identityKey]);
    const record = listHostRecordsOn(db).find((r) => r.identityKey === input.identityKey)!;
    if (input.label !== null) setHostLabelOn(db, record.id, input.label);
    putAddress(db, record.id, input.address);
    return listHostRecordsOn(db).find((r) => r.id === record.id)!;
  })();
}

/** A confirmed address edit, as one write. */
export interface HostEditWrite {
  /** Each project of the host: the connection the preview showed (compared) and the one to store. */
  projects: Array<{ id: string; expect: RemoteConnectionSpec; connection: RemoteConnectionSpec }>;
  /** The host takes a new identity (same id, name and creation time, so the same hue). */
  rekey?: { hostId: string; identityKey: string };
  /** The host's stored address (a host added in the dialog) follows the edit. */
  address?: { hostId: string; address: HostAddress };
}

/** A project's stored connection no longer matches what the user confirmed: nothing was written. */
export class HostEditConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostEditConflictError';
  }
}

function sameSpec(a: unknown, b: unknown): boolean {
  const canon = (v: unknown): string =>
    JSON.stringify(v, (_k, x: unknown) =>
      x && typeof x === 'object' && !Array.isArray(x)
        ? Object.fromEntries(
            Object.entries(x as Record<string, unknown>)
              .filter(([, y]) => y !== undefined)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          )
        : x,
    );
  return canon(a) === canon(b);
}

/**
 * Apply a confirmed address edit in one transaction: every project's connection (only if it is still the one the
 * user saw, else `HostEditConflictError` and nothing is written), the host's identity key, and its stored address.
 * Only the user, host and port of each project change (the caller builds `connection` that way); its id, label,
 * order, run command and identity file are kept.
 */
export function applyHostEditOn(db: DB, write: HostEditWrite): void {
  const read = db.prepare<[string], { kind: string; connection_json: string }>(
    'SELECT kind, connection_json FROM agent_cockpit_projects WHERE id = ?',
  );
  const update = db.prepare('UPDATE agent_cockpit_projects SET connection_json = ? WHERE id = ?');
  db.transaction(() => {
    for (const p of write.projects) {
      const row = read.get(p.id);
      if (!row) throw new HostEditConflictError(`project not found: ${p.id}`);
      if (row.kind !== 'remote' || p.connection.kind !== 'remote' || !sameSpec(JSON.parse(row.connection_json), p.expect)) {
        throw new HostEditConflictError(`project ${p.id} changed since the edit was reviewed`);
      }
      update.run(JSON.stringify(p.connection), p.id);
    }
    if (write.rekey) {
      const changed = db
        .prepare('UPDATE agent_cockpit_hosts SET identity_key = ? WHERE id = ?')
        .run(write.rekey.identityKey, write.rekey.hostId).changes;
      if (changed === 0) throw new HostEditConflictError(`unknown host: ${write.rekey.hostId}`);
    }
    if (write.address) putAddress(db, write.address.hostId, write.address.address);
  })();
}

/**
 * What names each host by id besides its projects, by host id: window records (every row except a terminal record
 * the user closed, `closed_at` set: it is never a tab or recorded again, so it remembers nothing; an agent record
 * marked closed still counts, since reopening its agent clears the mark), split
 * into those of a project that exists and those whose project was removed (`orphanWindowsOn`'s rule: in neither
 * `agent_cockpit_projects` nor a homeless project), panel pins (every `pin_host_id`) and the location of every review
 * note that still exists. Read-only.
 */
export function hostUsesOn(db: DB): Map<string, HostUses> {
  const uses = new Map<string, HostUses>();
  const of = (hostId: string): HostUses => {
    let u = uses.get(hostId);
    if (!u) uses.set(hostId, (u = { windows: 0, orphanWindows: 0, pins: 0, notes: 0 }));
    return u;
  };
  for (const r of db
    .prepare<[], { host_id: string; orphan: number; n: number }>(
      `SELECT w.host_id AS host_id,
              (w.project_id NOT IN (SELECT id FROM agent_cockpit_projects)
                AND w.project_id NOT IN (SELECT project_id FROM agent_cockpit_project_meta WHERE homeless = 1)) AS orphan,
              COUNT(*) AS n
         FROM agent_cockpit_windows w
        WHERE NOT (w.kind = 'terminal' AND w.closed_at IS NOT NULL)
        GROUP BY 1, 2`,
    )
    .all()) {
    if (r.orphan) of(r.host_id).orphanWindows += r.n;
    else of(r.host_id).windows += r.n;
  }
  for (const r of db
    .prepare<[], { host_id: string; n: number }>(
      `SELECT pin_host_id AS host_id, COUNT(*) AS n FROM agent_cockpit_project_meta
        WHERE pin_host_id IS NOT NULL GROUP BY pin_host_id`,
    )
    .all())
    of(r.host_id).pins = r.n;
  // A location key is `hostId NUL root`; split in JS (SQLite's text functions stop at a NUL). A side row whose note an
  // older build deleted is an orphan every read ignores (store/noteLocations.ts), so only notes that exist count.
  for (const r of db
    .prepare<[], { location_key: string }>(
      `SELECT l.location_key AS location_key FROM agent_cockpit_note_locations l
         JOIN agent_cockpit_notes n ON n.id = l.note_id`,
    )
    .all()) {
    const at = r.location_key.indexOf(LOCATION_KEY_SEPARATOR);
    if (at > 0) of(r.location_key.slice(0, at)).notes += 1;
  }
  return uses;
}

/** A host removal was refused (it is in use, or changed since it was shown): nothing was written. */
export class HostRemoveRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HostRemoveRefusedError';
  }
}

/** A removal the user confirmed: the host, the stored address they saw, and how to key a project's connection. */
export interface HostRemoveWrite {
  hostId: string;
  /** The stored address as listed when the user confirmed (compared). */
  expect: HostAddress;
  /** The host identity of a project's connection (`hostLinkKey`; main's `identify`). */
  keyOf: (spec: RemoteConnectionSpec) => string;
}

/**
 * Remove a host added in the Hosts dialog, in one transaction, only when nothing uses it: its stored address is still
 * the one the user saw, no project's connection has its identity (an unreadable remote connection refuses too), and no
 * window record, panel pin or note location names it; else `HostRemoveRefusedError` and nothing is written. It
 * deletes the host's `agent_cockpit_host_addresses` row (so the host is no longer listed) and clears its name; the
 * `agent_cockpit_hosts` row stays (rows there are never deleted), so a later Add of the same address gets the same id
 * and hue back, with no name unless one is given. `agent_cockpit_projects` and consent are never touched.
 */
export function removeHostOn(db: DB, write: HostRemoveWrite): void {
  db.transaction(() => {
    const record = db
      .prepare<[string], HostRow>('SELECT id, identity_key, label, created_at FROM agent_cockpit_hosts WHERE id = ?')
      .get(write.hostId);
    if (!record) throw new HostRemoveRefusedError(`unknown host: ${write.hostId}`);
    const stored = listHostAddressesOn(db).get(write.hostId);
    if (!stored) throw new HostRemoveRefusedError('only a host added in the Hosts dialog can be removed');
    if (!sameSpec(stored, write.expect)) {
      throw new HostRemoveRefusedError('the host changed since you chose to remove it: review it again');
    }
    const projects = db
      .prepare<[], { id: string; kind: string; connection_json: string }>(
        'SELECT id, kind, connection_json FROM agent_cockpit_projects',
      )
      .all();
    for (const p of projects) {
      if (p.kind === 'local') continue;
      let key: string;
      try {
        const spec = JSON.parse(p.connection_json) as RemoteConnectionSpec;
        if (spec === null || typeof spec !== 'object' || spec.kind !== 'remote') throw new Error('not remote');
        key = write.keyOf(spec);
      } catch {
        throw new HostRemoveRefusedError(`the connection of project ${p.id} cannot be read: the host was not removed`);
      }
      if (key === record.identity_key) throw new HostRemoveRefusedError('a project uses this host: it was not removed');
    }
    const uses = hostUsesOn(db).get(write.hostId);
    if (uses && (uses.windows > 0 || uses.orphanWindows > 0 || uses.pins > 0 || uses.notes > 0)) {
      throw new HostRemoveRefusedError(
        `windows, pins or notes name this host (${uses.windows + uses.orphanWindows} windows, ${uses.pins} pins, ` +
          `${uses.notes} notes): it was not removed`,
      );
    }
    db.prepare('DELETE FROM agent_cockpit_host_addresses WHERE host_id = ?').run(write.hostId);
    setHostLabelOn(db, write.hostId, null);
  })();
}

// ---- Public API (shared db) ------------------------------------------------

export function listHostRecords(): HostRecord[] {
  return listHostRecordsOn(getDb());
}

export function ensureHostRecords(identityKeys: readonly string[]): HostRecord[] {
  return ensureHostRecordsOn(getDb(), identityKeys);
}

export function setHostLabel(id: string, label: string | null): boolean {
  return setHostLabelOn(getDb(), id, label);
}

export function listHostAddresses(): Map<string, HostAddress> {
  return listHostAddressesOn(getDb());
}

export function addHost(input: { identityKey: string; label: string | null; address: HostAddress }): HostRecord {
  return addHostOn(getDb(), input);
}

export function applyHostEdit(write: HostEditWrite): void {
  applyHostEditOn(getDb(), write);
}

export function hostUses(): Map<string, HostUses> {
  return hostUsesOn(getDb());
}

export function removeHost(write: HostRemoveWrite): void {
  removeHostOn(getDb(), write);
}
