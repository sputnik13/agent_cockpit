/**
 * Mux terminal windows on another host as records (docs/ARCHITECTURE.md "Windows on Other Hosts",
 * plan Q2): a terminal window of a project's ATTACHMENT to a host other than its home is recorded in
 * `agent_cockpit_windows` the first time a topology listing of that attachment shows it, with the daemon pane key of
 * its first terminal pane as its `backend_ref` (spike B: the pane key is the durable reference; a window id is reused
 * after a graceful daemon shutdown).
 *
 * Rules:
 * - A listing only ADDS records. An empty, failed or partial listing, a disconnected host or a daemon restart never
 *   removes one: the record is the app's memory of the tab, the host only holds the session (plan risk 5).
 * - A window is ONE record whatever its panes do: a listed window matches a record when ANY of its pane keys is the
 *   record's `backend_ref` or was seen in the same window by an earlier listing (the window's identity is all its
 *   pane keys, exactly what {@link TerminalRecorder.closed} matches). When the recorded pane is gone from a window
 *   that still matches (split, then the original pane closed), `backend_ref` moves to the window's current first
 *   terminal pane, so the next run, a later close and a later listing still find it.
 * - The pane keys seen together in a window are kept in MEMORY only (no column holds them). Within one run of the
 *   app the record follows its window through any split and close; across a restart only the stored `backend_ref`
 *   (the window's first terminal pane at the last listing) is known. So if, between the last listing of one run
 *   and the first of the next, the window's recorded pane closes, the window is recorded again as a new record and
 *   the old one stays as a tab whose window the host no longer lists (the user can forget it then).
 * - A record is DELETED only by a confirmed user close of its window ({@link TerminalRecorder.closed}, after the
 *   daemon destroyed it). {@link TerminalRecorder.forget} only marks it `closed_at`, and only when the host is known
 *   to be unable to destroy the window (the attachment is not connected, or a complete listing since it connected no
 *   longer shows it); a closed-marked record is never recorded again or rewritten by a later listing that still shows
 *   the window, and is not offered as a tab.
 * - Home windows are NOT recorded from a listing: a project's home mux windows stay listed from the backend, exactly
 *   as before step 4 (their strip rule is unchanged). One exception (P4.6): a window MOVED into a project at its home
 *   is recorded there by {@link TerminalRecorder.movedIn}, so `cockpit open` from its shells (whose callback socket is
 *   still the project they were started in) is attributed by pane key ({@link TerminalRecorder.ownerOfKey}). Such a
 *   record is never offered as a tab (the strip lists home windows from the backend) and leaves when the window is
 *   closed or moved again.
 * - A failed write is logged and never fails the listing or the close that caused it; one window that cannot be
 *   written is skipped and the rest of the listing is still recorded.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { LOCAL_HOST_ID } from '@shared/hostProject/keys';
import { parseTerminalScopeId } from '@shared/hostProject/scope';
import type { ConnectionSpec, MuxTopologySnapshot } from '../providers/types';
import {
  deleteWindowOn,
  insertWindowOn,
  listWindowsOn,
  setWindowClosedOn,
  updateWindowOn,
  type RemoteWindowAddress,
  type WindowRecord,
} from '../store/windows';

export interface TerminalRecorderDeps {
  db: () => Database.Database;
  /** The spec an attachment was made with (its typed address and directory); undefined when it is not attached. */
  specOf: (scopeId: string) => ConnectionSpec | undefined;
  /** A project's terminal records changed (`evt:windows-changed`). */
  changed: (projectId: string) => void;
  /** Whether the attachment `scopeId` is connected now (its host could destroy a window it lists). */
  scopeConnected: (scopeId: string) => boolean;
  /** The time a forgotten record is marked closed at (tests). */
  now?: () => Date;
  warn?: (message: string) => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The pane key a mux window is recorded by: its first terminal pane's (an agent-only window is not a terminal). */
export function terminalWindowRef(window: MuxTopologySnapshot['sessions'][number]['windows'][number]): string | null {
  return window.panes.find((p) => p.kind !== 'agent')?.key ?? null;
}

function addressOf(spec: ConnectionSpec): RemoteWindowAddress | null {
  if (spec.kind !== 'remote') return null;
  return {
    user: spec.user,
    host: spec.host,
    port: spec.port,
    ...(spec.identityPath !== undefined ? { identityPath: spec.identityPath } : {}),
  };
}

function isAbsolutePath(p: string): boolean {
  return typeof p === 'string' && (p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p));
}

/** How many created-directory hints are kept (a hint is used by the first listing after the create). */
const DIRECTORY_HINTS_MAX = 256;
/** How many pane keys seen in a recorded window are remembered (beyond it the oldest is dropped). */
const PANE_ALIASES_MAX = 4096;

/** Why a forget was refused, or that it marked the record closed. */
export type ForgetOutcome = 'closed' | 'host-can-destroy' | 'unknown' | 'not-found';

/** The non-home scope id of a record's project on its host (records are only made for attachments). */
const scopeKeyOf = (projectId: string, hostId: string): string => `${projectId}\0${hostId}`;

export class TerminalRecorder {
  /** The directory each terminal of an attachment was created in, by `scopeId NUL paneKey`, until it is recorded. */
  private readonly directories = new Map<string, string>();
  /** Each pane key a listing showed in a recorded window, by `scopeId NUL paneKey`: the record's id. */
  private readonly aliases = new Map<string, string>();
  /** The records the latest listing of each scope showed (what its host can destroy now). */
  private readonly present = new Map<string, Set<string>>();

  constructor(private readonly deps: TerminalRecorderDeps) {}

  /**
   * A terminal of scope `scopeId` was created with key `paneKey` in `directory`: the record the next listing
   * writes names that directory (else the attachment's own). A home scope keeps no hint.
   */
  created(scopeId: string, paneKey: string, directory: string): void {
    const scope = parseTerminalScopeId(scopeId);
    if (!scope || scope.hostId === null) return;
    // A relative or empty cwd names no directory a record can keep: the attachment's own is used instead.
    if (!isAbsolutePath(directory)) return;
    if (this.directories.size >= DIRECTORY_HINTS_MAX) {
      const oldest = this.directories.keys().next().value;
      if (oldest !== undefined) this.directories.delete(oldest);
    }
    this.directories.set(`${scopeId}\0${paneKey}`, directory);
  }

  /** The terminal records of `projectId` on `hostId` (closed-marked included: they still name the window). */
  records(projectId: string, hostId?: string): WindowRecord[] {
    return listWindowsOn(this.deps.db(), { projectId, ...(hostId !== undefined ? { hostId } : {}) }).records.filter(
      (r) => r.kind === 'terminal',
    );
  }

  /**
   * A topology listing of scope `scopeId`: record each terminal window not recorded yet (an attachment to another
   * host only), matching a window by ANY of its pane keys. Never removes anything.
   */
  listed(scopeId: string, snapshot: MuxTopologySnapshot): void {
    const scope = parseTerminalScopeId(scopeId);
    if (!scope || scope.hostId === null) return; // a home scope: listed from the backend, never recorded here
    const spec = this.deps.specOf(scopeId);
    if (!spec) return;
    const { projectId, hostId } = scope;
    let changed = 0;
    const seen = new Set<string>();
    try {
      const db = this.deps.db();
      const records = this.records(projectId, hostId);
      const byRef = new Map(records.flatMap((r) => (r.backendRef !== null ? [[r.backendRef, r] as const] : [])));
      const byId = new Map(records.map((r) => [r.id, r]));
      const directory = spec.kind === 'local' ? spec.rootPath : spec.remotePath;
      const conn = hostId === LOCAL_HOST_ID ? null : addressOf(spec);
      for (const session of snapshot.sessions) {
        for (const window of session.windows) {
          const ref = terminalWindowRef(window);
          if (ref === null) continue;
          const keys = window.panes.map((p) => p.key);
          const match = this.matchOf(scopeId, keys, byRef, byId);
          // One window that cannot be written is skipped (and reported); the others are still recorded.
          try {
            if (match) {
              seen.add(match.id);
              this.alias(scopeId, keys, match.id);
              // The recorded pane left a window that is still this record (closed after a split): follow the
              // window. A record the user closed (`closed_at`) is left exactly as it was.
              if (match.closedAt === null && (match.backendRef === null || !keys.includes(match.backendRef))) {
                updateWindowOn(db, match.id, { backendRef: ref });
                if (match.backendRef !== null) byRef.delete(match.backendRef);
                const moved = { ...match, backendRef: ref };
                byRef.set(ref, moved);
                byId.set(match.id, moved);
                changed += 1;
              }
              continue;
            }
            const hint = `${scopeId}\0${ref}`;
            const record = insertWindowOn(db, {
              id: randomUUID(),
              projectId,
              kind: 'terminal',
              hostId,
              conn,
              directory: this.directories.get(hint) ?? directory,
              backendRef: ref,
            });
            this.directories.delete(hint);
            byRef.set(ref, record);
            byId.set(record.id, record);
            this.alias(scopeId, keys, record.id);
            seen.add(record.id);
            changed += 1;
          } catch (err) {
            this.deps.warn?.(`terminal window record not saved: ${errorText(err)}`);
          }
        }
      }
      // The listing was read to its end: it says what the host shows now (a window skipped above has no record).
      this.present.set(scopeId, seen);
    } catch (err) {
      this.deps.warn?.(`terminal window record not saved: ${errorText(err)}`);
    }
    if (changed > 0) this.deps.changed(projectId);
  }

  /** The record a window with pane `keys` is (by a recorded key, then by a key seen in it before), or undefined. */
  private matchOf(
    scopeId: string,
    keys: readonly string[],
    byRef: ReadonlyMap<string, WindowRecord>,
    byId: ReadonlyMap<string, WindowRecord>,
  ): WindowRecord | undefined {
    for (const key of keys) {
      const record = byRef.get(key);
      if (record) return record;
    }
    for (const key of keys) {
      const id = this.aliases.get(`${scopeId}\0${key}`);
      const record = id !== undefined ? byId.get(id) : undefined;
      if (record) return record;
    }
    return undefined;
  }

  private alias(scopeId: string, keys: readonly string[], recordId: string): void {
    for (const key of keys) {
      const at = `${scopeId}\0${key}`;
      this.aliases.delete(at); // re-inserted as the newest
      if (this.aliases.size >= PANE_ALIASES_MAX) {
        const oldest = this.aliases.keys().next().value;
        if (oldest !== undefined) this.aliases.delete(oldest);
      }
      this.aliases.set(at, recordId);
    }
  }

  /**
   * Forget the terminal record `windowId` of `projectId`: the user closed a tab whose host CANNOT destroy its window.
   * That is known only when the attachment is not connected, or when a COMPLETE listing of the attachment since it
   * connected no longer shows the window. The record is only marked `closed_at` (never deleted here; a confirmed
   * destroy deletes it), and a later listing that shows the window again does not record it again.
   *
   * Refused: a window the connected host still lists (`host-can-destroy`: close it), and a connected attachment not
   * listed since it connected (`unknown`: the host may still be able to destroy it). Forgetting a record already
   * marked is `closed` again and tells nobody. A store failure throws (it is not "not found").
   */
  forget(projectId: string, windowId: string): ForgetOutcome {
    let record: WindowRecord | undefined;
    try {
      record = this.records(projectId).find((r) => r.id === windowId);
      if (!record) return 'not-found';
      const scopeId = scopeKeyOf(projectId, record.hostId);
      if (this.deps.scopeConnected(scopeId)) {
        const listing = this.present.get(scopeId);
        if (listing === undefined) return 'unknown';
        if (listing.has(record.id)) return 'host-can-destroy';
      }
      if (record.closedAt !== null) return 'closed';
      setWindowClosedOn(this.deps.db(), record.id, (this.deps.now?.() ?? new Date()).toISOString());
    } catch (err) {
      this.deps.warn?.(`terminal window record not marked closed: ${errorText(err)}`);
      throw err;
    }
    this.deps.changed(projectId);
    return 'closed';
  }

  /**
   * The attachment `scopeId`'s provider ended (eviction: closed, rebuilt, a failed connect). What its listings said
   * is forgotten: until it is listed again, nothing is known about what its host shows.
   */
  scopeEnded(scopeId: string): void {
    this.present.delete(scopeId);
  }

  /**
   * The user closed a window of scope `scopeId` and the daemon destroyed it, or it moved to another project
   * (P4.6): its record leaves. At a home scope only a record a move wrote ({@link movedIn}) can match.
   */
  closed(scopeId: string, paneKeys: readonly string[]): void {
    const scope = parseTerminalScopeId(scopeId);
    if (!scope || paneKeys.length === 0) return;
    let removed = 0;
    try {
      const db = this.deps.db();
      const aliased = new Set(paneKeys.flatMap((k) => this.aliases.get(`${scopeId}\0${k}`) ?? []));
      for (const r of this.records(scope.projectId, scope.hostId ?? undefined)) {
        const same = (r.backendRef !== null && paneKeys.includes(r.backendRef)) || aliased.has(r.id);
        if (same && deleteWindowOn(db, r.id)) {
          removed += 1;
          this.present.get(scopeId)?.delete(r.id);
        }
      }
      for (const k of paneKeys) this.aliases.delete(`${scopeId}\0${k}`);
    } catch (err) {
      this.deps.warn?.(`terminal window record not removed: ${errorText(err)}`);
    }
    if (removed > 0) this.deps.changed(scope.projectId);
  }

  /**
   * A mux window moved into `projectId` on `hostId` (P4.6): record it under the project by `paneKey`, its first
   * terminal pane's key (the window id is only a hint), with the typed address of `spec`. A record of that key in the
   * project already is kept. A failure is logged, never thrown (the move itself is done).
   */
  movedIn(projectId: string, hostId: string, spec: ConnectionSpec | null, directory: string, paneKey: string): void {
    try {
      if (this.records(projectId, hostId).some((r) => r.backendRef === paneKey)) return;
      insertWindowOn(this.deps.db(), {
        id: randomUUID(),
        projectId,
        kind: 'terminal',
        hostId,
        conn: hostId === LOCAL_HOST_ID || !spec ? null : addressOf(spec),
        directory,
        backendRef: paneKey,
      });
    } catch (err) {
      this.deps.warn?.(`moved terminal window not recorded: ${errorText(err)}`);
      return;
    }
    this.deps.changed(projectId);
  }

  /**
   * The project whose record on `hostId` names the mux pane `paneKey` (its window moved there), or null when none
   * (or the read failed). Only an open (not closed-marked) record counts.
   */
  ownerOfKey(hostId: string, paneKey: string): string | null {
    try {
      const r = listWindowsOn(this.deps.db(), { hostId }).records.find(
        (w) => w.kind === 'terminal' && w.backendRef === paneKey && w.closedAt === null,
      );
      return r?.projectId ?? null;
    } catch (err) {
      this.deps.warn?.(`terminal window record not read: ${errorText(err)}`);
      return null;
    }
  }
}
