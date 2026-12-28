/**
 * Projects as names (docs/ARCHITECTURE.md "Moving Windows Between Projects"): create a project with a name
 * only, delete a project with an explicit disposition for its windows, merge one project into another, and the
 * orphan notice (plan 2.2: windows whose project was deleted with `keep`, or removed in any build).
 *
 * Rules:
 * - A name-only project has no home (`agent_cockpit_project_meta.homeless`); its first window (moved in, or created)
 *   locates it at that window's host and directory (`promoteHomelessProjectOn`). An older build never lists it.
 * - A delete names what happens to the windows; there is no default. `move` moves every window first and deletes
 *   nothing while any remains (each is listed with its refusal, and the reply counts what did move). Terminal windows
 *   go first (an agent split in one moves with it); a window refused `first-tab` (its session's root, while a sibling
 *   was still there) is tried again once the others moved, so a project with several tabs empties in one delete.
 *   `close` closes each as a tab close does and deletes nothing while any remains. `keep` records the project's home
 *   mux windows (so the notice can list them; a window that cannot be recorded, or a project with no home location,
 *   refuses the delete) and leaves every record and every session as it is. No path removes a window record or ends
 *   a session it did not name. The Run panel's own terminal is no window of the project here:
 *   it is left to the project's removal, as `projects:remove` leaves it.
 * - A name-only project is deleted directly, but only while no window record names it.
 * - Merge is delete with `move` into the other project.
 * - An orphan is listed until the user acts: it moves with `windows:move` (an agent window), or is forgotten (its
 *   record leaves; nothing on the host is touched). The notice shows while an orphan was not acknowledged.
 */
import type {
  NameOnlyProjectInfo,
  OrphanAcknowledgeResult,
  OrphanForgetResult,
  OrphanWindowInfo,
  OrphanWindowsList,
  ProjectCreateResult,
  ProjectDeleteDisposition,
  ProjectRenameResult,
  ProjectDeleteResult,
  WindowMoveRequest,
  WindowMoveResult,
} from '@shared/windows';
import { HARNESS_IDS, type HarnessId } from '@shared/agent/types';
import type { WindowRecord } from '../store/windows';

/** A window of a project, as a delete enumerates it. */
export type ProjectWindow =
  | { kind: 'agent'; windowId: string; agentId: string }
  | { kind: 'terminal'; windowId: string; scopeId: string; paneKey: string };

export interface ProjectLifecycleDeps {
  /** Whether the project is listed (located). */
  isListed: (projectId: string) => boolean;
  isNameOnly: (projectId: string) => boolean;
  createNameOnly: (label: string) => NameOnlyProjectInfo;
  listNameOnly: () => NameOnlyProjectInfo[];
  /** Remove a name-only project (it has no windows). */
  removeNameOnly: (projectId: string) => void;
  /**
   * Change only a project's name (listed or name-only); false when there is no such project. Never closes or
   * reconnects anything: a name is not a connection.
   */
  rename: (projectId: string, label: string) => boolean;
  /** How many open window records name the project (any kind). */
  openRecordCount: (projectId: string) => number;
  /** Remove a listed project as `projects:remove` does (sessions closed in the app, records kept). */
  removeListed: (projectId: string) => Promise<void>;
  /**
   * The project's windows: its agent windows, its cockpit-mux terminal windows at its home (from the live topology,
   * connecting the home first) and its recorded terminal windows elsewhere. Throws when they cannot all be known (the
   * home cannot be listed under the mux): a delete then refuses.
   */
  windowsOf: (projectId: string) => Promise<ProjectWindow[]>;
  move: (req: WindowMoveRequest) => Promise<WindowMoveResult>;
  /** Close one window as its tab's close does; throws when it could not be closed. */
  close: (projectId: string, window: ProjectWindow) => Promise<void>;
  /**
   * `keep`: record the project's home mux windows, so they are listed as orphans once it is gone. Throws when they
   * cannot all be recorded or the project has no home location: the delete then refuses and nothing is removed.
   */
  recordHomeWindows: (projectId: string, windows: ProjectWindow[]) => void;
  /** Every window record whose project is gone (`orphanWindowsOn`), as stored. */
  orphanRecords: () => WindowRecord[];
  /**
   * Forget an orphan's record; for an agent window its tab memory entry first (so it no longer counts as held).
   * `memory-failed` when that memory could not be changed (the record is kept).
   */
  forgetRecord: (record: WindowRecord) => 'forgotten' | 'not-found' | 'memory-failed';
  /** The ids already acknowledged (`agent_cockpit_model_meta`). */
  acknowledged: () => Set<string>;
  setAcknowledged: (ids: Set<string>) => void;
  projectsChanged: () => void;
  warn?: (message: string) => void;
}

const MAX_LABEL = 200;
/** At most this many ids per acknowledgement (orphans are listed one per window record). */
const MAX_ACKNOWLEDGE = 10_000;
const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));
const text = (v: unknown, max = 1024): string | null =>
  typeof v === 'string' && v.length > 0 && v.length <= max && !v.includes('\0') ? v : null;

/** A C0 control character or DEL (a name is one line of text). */
const hasControl = (v: string): boolean => [...v].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);

export function createNameOnlyProject(deps: ProjectLifecycleDeps, raw: unknown): ProjectCreateResult {
  const label = projectName((raw as { label?: unknown } | null)?.label);
  if (!label) {
    return { ok: false, reason: 'invalid', message: 'A project needs a name (one line, at most 200 characters).' };
  }
  const project = deps.createNameOnly(label);
  deps.projectsChanged();
  return { ok: true, project };
}

/** The name a request asks for, trimmed; null when it is not one line of 1 to 200 characters. */
function projectName(v: unknown): string | null {
  if (typeof v !== 'string' || v.trim().length === 0 || v.length > MAX_LABEL || hasControl(v)) return null;
  return v.trim();
}

/** `projects:rename {projectId, label}`: a located or name-only project's name; nothing else changes. */
export function renameProject(deps: ProjectLifecycleDeps, raw: unknown): ProjectRenameResult {
  const r = (raw ?? {}) as Record<string, unknown>;
  const projectId = text(r['projectId']);
  const label = projectName(r['label']);
  if (!projectId) return { ok: false, reason: 'invalid', message: 'The rename names no project.' };
  if (!label) return { ok: false, reason: 'invalid', message: 'A project needs a name (one line, at most 200 characters).' };
  if (!deps.rename(projectId, label)) return { ok: false, reason: 'unknown-project', message: 'That project does not exist.' };
  deps.projectsChanged();
  return { ok: true, label };
}

function parseDisposition(v: unknown): ProjectDeleteDisposition | null {
  if (!v || typeof v !== 'object') return null;
  const d = v as Record<string, unknown>;
  if (d['kind'] === 'close') return { kind: 'close' };
  if (d['kind'] === 'keep') return { kind: 'keep' };
  if (d['kind'] === 'move') {
    const targetProjectId = text(d['targetProjectId']);
    return targetProjectId ? { kind: 'move', targetProjectId } : null;
  }
  return null;
}

const moveTarget = (w: ProjectWindow): WindowMoveRequest['window'] =>
  w.kind === 'agent' ? { kind: 'agent', agentId: w.agentId } : { kind: 'terminal', scopeId: w.scopeId, paneKey: w.paneKey };

export async function deleteProject(deps: ProjectLifecycleDeps, raw: unknown): Promise<ProjectDeleteResult> {
  const r = (raw ?? {}) as Record<string, unknown>;
  const projectId = text(r['projectId']);
  const disposition = parseDisposition(r['disposition']);
  if (!projectId || !disposition) {
    return { ok: false, reason: 'invalid', message: 'A delete names the project and what happens to its windows.' };
  }
  if (deps.isNameOnly(projectId)) {
    // No home, so no window, unless one was recorded against it: then it is not deleted (the window would be lost).
    const records = deps.openRecordCount(projectId);
    if (records > 0) {
      return {
        ok: false,
        reason: 'windows-remain',
        message: `${records} window(s) are recorded in this project; the project was not deleted.`,
        moved: 0,
        closed: 0,
      };
    }
    deps.removeNameOnly(projectId);
    deps.projectsChanged();
    return { ok: true, moved: 0, closed: 0, kept: 0 };
  }
  if (!deps.isListed(projectId)) return { ok: false, reason: 'unknown-project', message: 'That project does not exist.' };
  if (disposition.kind === 'move') {
    if (disposition.targetProjectId === projectId) {
      return { ok: false, reason: 'same-project', message: 'A project cannot be merged into itself.' };
    }
    if (!deps.isListed(disposition.targetProjectId) && !deps.isNameOnly(disposition.targetProjectId)) {
      return { ok: false, reason: 'unknown-target', message: 'The target project does not exist.' };
    }
  }
  let windows: ProjectWindow[];
  try {
    windows = await deps.windowsOf(projectId);
  } catch (err) {
    return {
      ok: false,
      reason: 'host-not-connected',
      message: `The project's windows could not all be read, so nothing was deleted: ${errorText(err)}`,
    };
  }
  const remaining: NonNullable<Extract<ProjectDeleteResult, { ok: false }>['remaining']> = [];
  let moved = 0;
  let closed = 0;
  if (disposition.kind === 'move') {
    const target = disposition.targetProjectId;
    const moveOne = (w: ProjectWindow): Promise<WindowMoveResult> =>
      deps.move({ projectId, window: moveTarget(w), targetProjectId: target });
    // Terminal windows first: an agent split in one moves with it, and is then no longer the project's. Passes repeat
    // while one moved something: a session's root window is refused (`first-tab`) until its siblings are gone.
    let pending: ProjectWindow[] = windows.filter((w) => w.kind === 'terminal');
    for (;;) {
      const retry: Array<{ w: ProjectWindow; result: Extract<WindowMoveResult, { ok: false }> }> = [];
      for (const w of pending) {
        const result = await moveOne(w);
        if (result.ok) moved += 1;
        else if (result.reason === 'first-tab') retry.push({ w, result });
        else remaining.push({ windowId: w.windowId, reason: result.reason, message: result.message });
      }
      if (retry.length === 0) break;
      if (retry.length === pending.length) {
        for (const { w, result } of retry) remaining.push({ windowId: w.windowId, reason: result.reason, message: result.message });
        break;
      }
      pending = retry.map((r) => r.w);
    }
    for (const w of windows.filter((x) => x.kind === 'agent')) {
      const result = await moveOne(w);
      if (result.ok) moved += 1;
      // An agent no longer in this project (it moved as a split of a terminal window, or closed meanwhile) is not a
      // window left behind.
      else if (result.reason !== 'unknown-window') {
        remaining.push({ windowId: w.windowId, reason: result.reason, message: result.message });
      }
    }
  } else if (disposition.kind === 'close') {
    for (const w of windows) {
      try {
        await deps.close(projectId, w);
        closed += 1;
      } catch (err) {
        remaining.push({ windowId: w.windowId, reason: 'failed', message: errorText(err) });
      }
    }
  } else {
    try {
      deps.recordHomeWindows(projectId, windows);
    } catch (err) {
      return { ok: false, reason: 'failed', message: `The project's windows could not be recorded, so nothing was deleted: ${errorText(err)}` };
    }
  }
  if (remaining.length > 0) {
    return {
      ok: false,
      reason: 'windows-remain',
      message: `${remaining.length} window(s) could not be ${disposition.kind === 'move' ? 'moved' : 'closed'}; the project was not deleted.`,
      remaining,
      moved,
      closed,
    };
  }
  try {
    await deps.removeListed(projectId);
  } catch (err) {
    return { ok: false, reason: 'failed', message: `The project was not deleted: ${errorText(err)}` };
  }
  deps.projectsChanged();
  return { ok: true, moved, closed, kept: disposition.kind === 'keep' ? windows.length : 0 };
}

export function mergeProjects(deps: ProjectLifecycleDeps, raw: unknown): Promise<ProjectDeleteResult> {
  const r = (raw ?? {}) as Record<string, unknown>;
  return deleteProject(deps, { projectId: r['from'], disposition: { kind: 'move', targetProjectId: r['into'] } });
}

function orphanInfo(r: WindowRecord): OrphanWindowInfo {
  const harness = (HARNESS_IDS as readonly string[]).includes(r.harness ?? '') ? (r.harness as HarnessId) : null;
  return { id: r.id, kind: r.kind, formerProjectId: r.projectId, hostId: r.hostId, directory: r.directory, harness, title: r.title };
}

export function listOrphans(deps: ProjectLifecycleDeps): OrphanWindowsList {
  const windows = deps.orphanRecords().filter((r) => r.closedAt === null).map(orphanInfo);
  const acknowledged = deps.acknowledged();
  return { windows, notice: windows.some((w) => !acknowledged.has(w.id)) };
}

export function acknowledgeOrphans(deps: ProjectLifecycleDeps, raw: unknown): OrphanAcknowledgeResult {
  const ids = (raw as { ids?: unknown } | null)?.ids;
  if (!Array.isArray(ids) || ids.length > MAX_ACKNOWLEDGE) return { ok: false, reason: 'invalid' };
  const known = new Set(deps.orphanRecords().map((r) => r.id));
  // Only orphans that still exist are kept, so the stored set stays bounded by the records.
  const next = new Set([...deps.acknowledged()].filter((id) => known.has(id)));
  for (const id of ids) if (typeof id === 'string' && known.has(id)) next.add(id);
  deps.setAcknowledged(next);
  return { ok: true };
}

export function forgetOrphan(deps: ProjectLifecycleDeps, raw: unknown): OrphanForgetResult {
  const windowId = text((raw as { windowId?: unknown } | null)?.windowId);
  // Only an orphan's record: a window of a project that exists is closed from its tab.
  const record = windowId ? deps.orphanRecords().find((r) => r.id === windowId) : undefined;
  if (!record) return { ok: false, reason: 'not-found' };
  const outcome = deps.forgetRecord(record);
  return outcome === 'forgotten' ? { ok: true } : { ok: false, reason: outcome };
}
