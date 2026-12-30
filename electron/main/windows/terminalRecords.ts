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
 * - A record is DELETED by a confirmed user close of its window ({@link TerminalRecorder.closed}, after the daemon
 *   destroyed it), or when a terminal of it on another host EXITED on its own and a complete listing taken after the
 *   exit shows no window of it ({@link TerminalRecorder.exited}; its pane keys are then never recorded again, so a
 *   listing answered late cannot bring the tab back). A daemon crash or a lost connection is no exit. A pane that
 *   exited while nothing was attached to it reports no exit until something attaches, and its record stays.
 *   {@link TerminalRecorder.forget} only marks it `closed_at`, and only when the host is known
 *   to be unable to destroy the window (the attachment is not connected, or a complete listing since it connected no
 *   longer shows it); a closed-marked record is never recorded again or rewritten by a later listing that still shows
 *   the window, and is not offered as a tab.
 * - Home windows are NOT recorded from a listing: a project's home mux windows stay listed from the backend, exactly
 *   as before step 4 (their strip rule is unchanged). One exception: a window MOVED into a project at its home
 *   is recorded there by {@link TerminalRecorder.movedIn}, so `cockpit open` from its shells (whose callback socket is
 *   still the project they were started in) is attributed by pane key ({@link TerminalRecorder.ownerOfKey}); and a
 *   project deleted with "Keep windows" records its home windows the same way ({@link TerminalRecorder.keptAtHome}),
 *   so they are listed as orphans once it is gone. Such a record is never offered as a tab (the strip lists home
 *   windows from the backend) and leaves when the window is closed or moved again.
 * - A terminal's FOLDER is kept for every terminal. A window on another host keeps it in its record
 *   (`directory`). A window on the project folder's host has no record, so the folder each of its panes was
 *   created in is kept by pane key in `agent_cockpit_terminal_folders` ({@link TerminalRecorder.created}; a split
 *   takes its source pane's, {@link TerminalRecorder.split}); it leaves when the window is closed and follows a
 *   window moved to another project. No window record is written for it: an older build would list one as an orphan.
 * - A failed write is logged and never fails the listing, the close or the move that caused it; one window that cannot
 *   be written is skipped and the rest of the listing is still recorded. The one exception is a delete with "Keep
 *   windows" ({@link TerminalRecorder.keptAtHome}): it records all or nothing and throws, so the delete refuses.
 */
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { LOCAL_HOST_ID } from '@shared/hostProject/keys';
import { parseTerminalScopeId } from '@shared/hostProject/scope';
import type { ConnectionSpec, MuxTopologySnapshot } from '../providers/types';
import { deleteTerminalFoldersOn, setTerminalFolderOn, terminalFoldersOn } from '../store/folders';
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
  /** The host of a project's own folder, or null (no such project). Absent: no terminal folder is kept there. */
  homeHostOf?: (projectId: string) => string | null;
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
  return typeof p === 'string' && p.startsWith('/');
}

/** How many created-directory hints are kept (a hint is used by the first listing after the create). */
const DIRECTORY_HINTS_MAX = 256;
/** How many pane keys seen in a recorded window are remembered (beyond it the oldest is dropped). */
const PANE_ALIASES_MAX = 4096;

/** How many pane keys of exited windows are remembered so a late listing does not record them again. */
const EXITED_KEYS_MAX = 1024;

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
  /** The pane keys of windows that ended on their own, by `scopeId NUL paneKey`: never recorded again. */
  private readonly ended = new Set<string>();
  /** The folder of each pane a move just took out of its project, by `hostId NUL paneKey`, until it is moved in. */
  private readonly movedFolders = new Map<string, string>();

  constructor(private readonly deps: TerminalRecorderDeps) {}

  /**
   * A terminal of scope `scopeId` was created with key `paneKey` in `directory`. An attachment to another host:
   * the record the next listing writes names that directory (else the attachment's own). The project folder's
   * host: the folder is stored by pane key (no window record is written there).
   */
  created(scopeId: string, paneKey: string, directory: string): void {
    const scope = parseTerminalScopeId(scopeId);
    if (!scope) return;
    // A relative or empty cwd names no directory a record can keep: the attachment's own is used instead.
    if (!isAbsolutePath(directory)) return;
    if (scope.hostId === null) {
      this.keepHomeFolder(scope.projectId, paneKey, directory);
      return;
    }
    if (this.directories.size >= DIRECTORY_HINTS_MAX) {
      const oldest = this.directories.keys().next().value;
      if (oldest !== undefined) this.directories.delete(oldest);
    }
    this.directories.set(`${scopeId}\0${paneKey}`, directory);
  }

  /**
   * Pane `newKey` was split off pane `sourceKey` in scope `scopeId`: on the project folder's host it takes its
   * source's stored folder (its window's record covers it on another host).
   */
  split(scopeId: string, sourceKey: string, newKey: string): void {
    const scope = parseTerminalScopeId(scopeId);
    if (!scope || scope.hostId !== null) return;
    const directory = this.folders(scope.projectId)[sourceKey];
    if (directory) this.keepHomeFolder(scope.projectId, newKey, directory);
  }

  /** The stored folder of each terminal pane of `projectId` on its project folder's host, by pane key. */
  folders(projectId: string): Record<string, string> {
    const hostId = this.deps.homeHostOf?.(projectId) ?? null;
    if (hostId === null) return {};
    try {
      return terminalFoldersOn(this.deps.db(), projectId, hostId);
    } catch (err) {
      this.deps.warn?.(`terminal folders not read: ${errorText(err)}`);
      return {};
    }
  }

  private keepHomeFolder(projectId: string, paneKey: string, directory: string): void {
    const hostId = this.deps.homeHostOf?.(projectId) ?? null;
    if (hostId === null) return;
    try {
      setTerminalFolderOn(this.deps.db(), { projectId, hostId, paneKey }, directory, this.deps.now?.());
    } catch (err) {
      this.deps.warn?.(`terminal folder not saved: ${errorText(err)}`);
      return;
    }
    this.deps.changed(projectId);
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
          // A listing answered before the exit that removed this window's record but read after it.
          if (keys.some((k) => this.ended.has(`${scopeId}\0${k}`))) continue;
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
   * The terminal with pane key `paneKey` of scope `scopeId` exited on its own (not a daemon crash, not a lost
   * connection), and `snapshot` is a complete listing of that scope taken after it. The record of its window leaves
   * when the listing shows no window matching it by `backendRef` or by any pane key seen in it: a split window with a
   * live pane keeps its record (which follows the window, as on any listing). A closed-marked record is left as it
   * is, and a home scope has nothing to remove. Harmless to repeat, and beside a user close of the same window.
   */
  exited(scopeId: string, paneKey: string, snapshot: MuxTopologySnapshot): void {
    const scope = parseTerminalScopeId(scopeId);
    if (!scope || scope.hostId === null) return;
    this.listed(scopeId, snapshot);
    try {
      const recordId = this.aliases.get(`${scopeId}\0${paneKey}`);
      const record = this.records(scope.projectId, scope.hostId).find((r) => r.backendRef === paneKey || r.id === recordId);
      if (!record || record.closedAt !== null) return;
      const prefix = `${scopeId}\0`;
      const keys = new Set([paneKey, ...(record.backendRef !== null ? [record.backendRef] : [])]);
      for (const [at, id] of this.aliases) if (id === record.id) keys.add(at.slice(prefix.length));
      const shown = snapshot.sessions.some((s) => s.windows.some((w) => w.panes.some((p) => keys.has(p.key))));
      if (shown || !deleteWindowOn(this.deps.db(), record.id)) return;
      this.present.get(scopeId)?.delete(record.id);
      for (const key of keys) {
        this.aliases.delete(`${prefix}${key}`);
        if (this.ended.size >= EXITED_KEYS_MAX) {
          const oldest = this.ended.values().next().value;
          if (oldest !== undefined) this.ended.delete(oldest);
        }
        this.ended.add(`${prefix}${key}`);
      }
    } catch (err) {
      this.deps.warn?.(`exited terminal window record not removed: ${errorText(err)}`);
      return;
    }
    this.deps.changed(scope.projectId);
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
   *: its record leaves. At a home scope only a record a move wrote ({@link movedIn}) can match.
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
      // The stored folders of a window on the project folder's host leave with it.
      const homeHost = scope.hostId === null ? (this.deps.homeHostOf?.(scope.projectId) ?? null) : null;
      if (homeHost !== null) removed += deleteTerminalFoldersOn(db, scope.projectId, homeHost, paneKeys);
    } catch (err) {
      this.deps.warn?.(`terminal window record not removed: ${errorText(err)}`);
    }
    if (removed > 0) this.deps.changed(scope.projectId);
  }

  /**
   * A window of scope `scopeId` moved to another project: its record and stored folders leave ({@link closed}), and
   * the folder of each of its panes is held until {@link movedIn} writes it under the project it moved to.
   */
  movedOut(scopeId: string, paneKeys: readonly string[]): void {
    const scope = parseTerminalScopeId(scopeId);
    const homeHost = scope && scope.hostId === null ? (this.deps.homeHostOf?.(scope.projectId) ?? null) : null;
    if (scope && homeHost !== null) {
      const folders = this.folders(scope.projectId);
      for (const key of paneKeys) {
        const directory = folders[key];
        if (!directory) continue;
        if (this.movedFolders.size >= DIRECTORY_HINTS_MAX) {
          const oldest = this.movedFolders.keys().next().value;
          if (oldest !== undefined) this.movedFolders.delete(oldest);
        }
        this.movedFolders.set(`${homeHost}\0${key}`, directory);
      }
    }
    this.closed(scopeId, paneKeys);
  }

  /**
   * A mux window moved into `projectId` on `hostId`: record it under the project by `paneKey`, its first
   * terminal pane's key (the window id is only a hint), with the typed address of `spec`. A record of that key in the
   * project already is kept. A failure is logged, never thrown: the move itself is done, and only the attribution of
   * `cockpit open` from its shells is lost. A keep-delete records through {@link keptAtHome}, which throws.
   */
  movedIn(projectId: string, hostId: string, spec: ConnectionSpec | null, directory: string, paneKey: string): void {
    // The folder the window was created in follows it, when it arrives on its new project's own folder's host.
    const held = this.movedFolders.get(`${hostId}\0${paneKey}`);
    this.movedFolders.delete(`${hostId}\0${paneKey}`);
    if (held !== undefined && this.deps.homeHostOf?.(projectId) === hostId) this.keepHomeFolder(projectId, paneKey, held);
    let written: boolean;
    try {
      written = this.recordAtHome(projectId, hostId, spec, directory, paneKey);
    } catch (err) {
      this.deps.warn?.(`moved terminal window not recorded: ${errorText(err)}`);
      return;
    }
    if (written) this.deps.changed(projectId);
  }

  /**
   * A delete with "Keep windows": record each home mux window of `projectId` on `hostId` by its first terminal
   * pane's key, exactly as {@link movedIn} does, so it is listed as an orphan once the project is gone. All or nothing,
   * in ONE transaction: any failure (a store error, a directory that is not absolute) writes nothing and THROWS, so the
   * delete refuses instead of removing a project whose windows nothing records. Returns how many records were written.
   */
  keptAtHome(projectId: string, hostId: string, spec: ConnectionSpec | null, directory: string, paneKeys: readonly string[]): number {
    let written = 0;
    try {
      this.deps.db().transaction(() => {
        for (const key of paneKeys) if (this.recordAtHome(projectId, hostId, spec, directory, key)) written += 1;
      })();
    } catch (err) {
      this.deps.warn?.(`kept terminal windows not recorded: ${errorText(err)}`);
      throw err;
    }
    if (written > 0) this.deps.changed(projectId);
    return written;
  }

  /** Insert the home record of `paneKey` unless the project has one; true when it wrote one. Throws on failure. */
  private recordAtHome(projectId: string, hostId: string, spec: ConnectionSpec | null, directory: string, paneKey: string): boolean {
    if (this.records(projectId, hostId).some((r) => r.backendRef === paneKey)) return false;
    insertWindowOn(this.deps.db(), {
      id: randomUUID(),
      projectId,
      kind: 'terminal',
      hostId,
      conn: hostId === LOCAL_HOST_ID || !spec ? null : addressOf(spec),
      directory,
      backendRef: paneKey,
    });
    return true;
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
