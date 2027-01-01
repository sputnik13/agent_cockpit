/**
 * Agent windows as records (docs/ARCHITECTURE.md "Unified Terminal and Agent Tabs"): the app's memory of
 * which agent tabs each project has, as rows of `agent_cockpit_windows` (`store/windows.ts`). An agent window's
 * record id IS its agent id (`agentWindowId`): the saved strip key, the tab label, the permission record and the mux
 * pane key are all keyed by it.
 *
 * The registry is the membership; the facts a resume needs (session id, `conversed`, `halted`, `tries`) stay in the
 * agent tab memory (`agentWindowFacts.ts`), which tells the registry every time a tab opens, is renamed, is closed
 * while its pane could not be destroyed, or leaves. Nothing else writes agent records.
 *
 * Rules (plan section 1 Q2):
 * - A record is removed only when its tab memory leaves: a user close, or the existing "nothing can resume it" rule
 *   of `restore.ts` (CLAUDE.md "A project's agent tabs are the app's memory"). A helper listing, an empty or failed
 *   listing, a disconnected host or a removed project never removes one.
 * - A record names the host the session runs on and, for a remote one, the typed address it was created under (the
 *   consent key stays that address, never the host id). Its host changes only when that same address resolves to
 *   another host record (`rehome`).
 * - A write that fails is logged and never fails the start, close or listing that caused it.
 * - Every change is announced per project (`evt:windows-changed`); the renderer re-reads `windows:list`.
 */
import { agentWindowId } from '@shared/hostProject/keys';
import type { AgentWindowInfo } from '@shared/windows';
import { HARNESS_IDS, type HarnessId } from '@shared/agent/types';
import {
  WindowRecordError,
  deleteWindowOn,
  getWindowOn,
  insertWindowOn,
  listWindowsOn,
  moveWindowOn,
  setWindowClosedOn,
  setWindowHostOn,
  updateWindowOn,
  type RemoteWindowAddress,
  type WindowRecord,
} from '../store/windows';
import type Database from 'better-sqlite3';
import { sameAddress } from './agentHome';

/** What a new agent window is recorded with. */
export interface AgentWindowOpen {
  agentId: string;
  projectId: string;
  hostId: string;
  /** The typed address a remote window runs under; null for a local one. */
  conn: RemoteWindowAddress | null;
  directory: string;
  harness: HarnessId;
  title: string | null;
}

/** The membership side of the agent tab memory (what `agentWindowFacts.ts` tells). */
export interface AgentWindowSink {
  /** The agent has a tab: record it (an existing record is left as is, except a closed mark is lifted). */
  opened(w: AgentWindowOpen): void;
  renamed(agentId: string, title: string | null): void;
  /** Its session moved to another directory (a `/cd`). Optional: a sink that keeps no directory ignores it. */
  moved?(agentId: string, directory: string): void;
  /** The user closed it while its pane could not be destroyed. */
  closed(agentId: string): void;
  /** Its tab memory left (a user close, or nothing can resume it). */
  removed(agentId: string): void;
  /** The typed address its record was created under (null: local); undefined when it has no readable record. */
  addressOf(agentId: string): RemoteWindowAddress | null | undefined;
  /**
   * Its address now resolves to `hostId` (an identity change): the record follows when it was created under that
   * same address; otherwise (or when it is already there) nothing changes.
   */
  rehome(agentId: string, hostId: string, conn: RemoteWindowAddress | null): void;
}

export interface WindowRegistryDeps {
  /** The app store (resolved on each call, so a test or a restart can hand another). */
  db: () => Database.Database;
  /** Called before a listing: the tab memory imports or reconciles first, so every remembered tab has its record. */
  ready?: () => void;
  warn?: (message: string) => void;
}

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A record as the renderer sees it (no address: the renderer never needs one). */
export function agentWindowInfo(r: WindowRecord): AgentWindowInfo {
  const harness = (HARNESS_IDS as readonly string[]).includes(r.harness ?? '') ? (r.harness as HarnessId) : null;
  return { id: r.id, projectId: r.projectId, kind: 'agent', hostId: r.hostId, directory: r.directory, harness, title: r.title };
}

export class WindowRegistry implements AgentWindowSink {
  private readonly listeners = new Set<(projectId: string) => void>();

  constructor(private readonly deps: WindowRegistryDeps) {}

  /** Hear that a project's records changed. */
  onChanged(listener: (projectId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The project's open agent windows (closed-marked ones excluded), oldest first. A failed read throws. */
  list(projectId: string): WindowRecord[] {
    this.deps.ready?.();
    return listWindowsOn(this.deps.db(), { projectId }).records.filter((r) => r.kind === 'agent' && r.closedAt === null);
  }

  /** The agent window of `agentId`, or null (none, unreadable, or a terminal window). */
  get(agentId: string): WindowRecord | null {
    const r = getWindowOn(this.deps.db(), agentWindowId(agentId));
    return r && r.kind === 'agent' ? r : null;
  }

  /**
   * The project an agent session on `hostId` belongs to, by its record; null when it has none there (then its
   * broker's stored project, the origin label, is all that is known). A failed read is null too.
   */
  owner(hostId: string, agentId: string): string | null {
    try {
      const r = this.get(agentId);
      return r && r.hostId === hostId ? r.projectId : null;
    } catch (err) {
      this.deps.warn?.(`agent window record not read: ${errorText(err)}`);
      return null;
    }
  }

  /**
   * Whether an agent session has its record on ANOTHER host than `hostId`: a broker a helper on `hostId` lists under
   * that id is then that other host's session, reached through a second host record of the same account, and not
   * `hostId`'s. The tab memory is reconciled first (a record whose address moved to a new host id follows it before
   * this answers). A failed read is false: nothing is known, as for no record.
   */
  elsewhere(hostId: string, agentId: string): boolean {
    try {
      this.deps.ready?.();
      const r = this.get(agentId);
      return r !== null && r.hostId !== hostId;
    } catch (err) {
      this.deps.warn?.(`agent window record not read: ${errorText(err)}`);
      return false;
    }
  }

  opened(w: AgentWindowOpen): void {
    this.write(w.projectId, () => {
      const db = this.deps.db();
      const cur = getWindowOn(db, agentWindowId(w.agentId));
      if (cur) {
        // Its project and host never change here (only a move does).
        let changed = false;
        if (cur.closedAt !== null) {
          setWindowClosedOn(db, cur.id, null);
          changed = true;
        }
        if (w.title !== null && cur.title !== w.title) {
          updateWindowOn(db, cur.id, { title: w.title });
          changed = true;
        }
        return changed;
      }
      try {
        insertWindowOn(db, {
          id: agentWindowId(w.agentId),
          projectId: w.projectId,
          kind: 'agent',
          hostId: w.hostId,
          conn: w.conn,
          directory: w.directory,
          harness: w.harness,
          title: w.title,
        });
      } catch (err) {
        // Recorded meanwhile (or a row this build cannot read): never replaced.
        if (err instanceof WindowRecordError && err.code === 'exists') return false;
        throw err;
      }
      return true;
    });
  }

  renamed(agentId: string, title: string | null): void {
    const cur = this.read(agentId);
    if (!cur || cur.title === title) return;
    this.write(cur.projectId, () => {
      updateWindowOn(this.deps.db(), cur.id, { title });
      return true;
    });
  }

  moved(agentId: string, directory: string): void {
    const cur = this.read(agentId);
    if (!cur || cur.directory === directory) return;
    this.write(cur.projectId, () => {
      updateWindowOn(this.deps.db(), cur.id, { directory });
      return true;
    });
  }

  closed(agentId: string): void {
    const cur = this.read(agentId);
    if (!cur || cur.closedAt !== null) return;
    this.write(cur.projectId, () => {
      setWindowClosedOn(this.deps.db(), cur.id, new Date().toISOString());
      return true;
    });
  }

  removed(agentId: string): void {
    const cur = this.read(agentId);
    if (!cur) return;
    this.write(cur.projectId, () => deleteWindowOn(this.deps.db(), cur.id));
  }

  addressOf(agentId: string): RemoteWindowAddress | null | undefined {
    const cur = this.read(agentId);
    return cur ? cur.conn : undefined;
  }

  rehome(agentId: string, hostId: string, conn: RemoteWindowAddress | null): void {
    const cur = this.read(agentId);
    if (!cur || cur.hostId === hostId || !sameAddress(cur.conn, conn)) return;
    this.write(cur.projectId, () => {
      setWindowHostOn(this.deps.db(), cur.id, hostId);
      return true;
    });
  }

  /**
   * Move the agent's record to another project (step 4; the only way its project changes). Unlike the sink's
   * writes this throws, so a move that could not be recorded is refused; both projects are announced.
   */
  move(agentId: string, toProjectId: string): void {
    const cur = this.get(agentId);
    if (!cur) throw new WindowRecordError('not-found', `no agent window ${agentId}`);
    if (cur.projectId === toProjectId) return;
    moveWindowOn(this.deps.db(), cur.id, toProjectId);
    this.announce(cur.projectId);
    this.announce(toProjectId);
  }

  /** Current-build window membership changed, including a change in the named-window table. */
  announce(projectId: string): void {
    for (const listener of this.listeners) {
      try {
        listener(projectId);
      } catch (err) {
        this.deps.warn?.(`agent window change not announced: ${errorText(err)}`);
      }
    }
  }

  private read(agentId: string): WindowRecord | null {
    try {
      return this.get(agentId);
    } catch (err) {
      this.deps.warn?.(`agent window record not read: ${errorText(err)}`);
      return null;
    }
  }

  /** Run a write; announce the project when it changed something. A failure is logged, never thrown. */
  private write(projectId: string, change: () => boolean): void {
    let changed = false;
    try {
      changed = change();
    } catch (err) {
      this.deps.warn?.(`agent window record not saved: ${errorText(err)}`);
      return;
    }
    if (!changed) return;
    for (const listener of this.listeners) {
      try {
        listener(projectId);
      } catch (err) {
        this.deps.warn?.(`agent window change not announced: ${errorText(err)}`);
      }
    }
  }
}
