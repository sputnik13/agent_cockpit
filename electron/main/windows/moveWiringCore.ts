/**
 * The decisions of the production wiring (`moveWiring.ts`), over injected seams so each is tested on its own:
 * which project a `cockpit open` from a moved window's shell belongs to, which windows a delete disposes of, how one of
 * them is closed, and how a delete with "Keep windows" records them.
 */
import type { Location } from '@shared/hostProject/keys';
import type { ConnectionSpec, MuxTopologySnapshot } from '../providers/types';
import type { WindowRecord } from '../store/windows';
import { MUX_RUN_KEY } from '../providers/remote/muxTerminal';
import type { ProjectWindow } from './projectLifecycle';
import type { TerminalRecorder } from './terminalRecords';

/**
 * The project a `cockpit open` from a mux pane is attributed to: the project whose terminal record now holds the
 * pane's key (`TerminalRecorder.ownerOfKey`), but only when that project is homed on the SAME host as the project the
 * shell's callback socket names. A window never changes host, so a record on another host is never this pane's
 * (keys are unique per daemon only): it is ignored, and the open stays with the socket's project. Null: no redirect.
 */
export function muxPaneOwner(deps: {
  homeHostOf: (projectId: string) => string | null;
  ownerOfKey: (hostId: string, paneKey: string) => string | null;
}): (projectId: string, paneKey: string) => string | null {
  return (projectId, paneKey) => {
    const hostId = deps.homeHostOf(projectId);
    if (hostId === null) return null;
    const owner = deps.ownerOfKey(hostId, paneKey);
    return owner !== null && owner !== projectId && deps.homeHostOf(owner) === hostId ? owner : null;
  };
}

/** A window holding the Run panel's own terminal: never a window of the project's workspace. */
const isRunWindow = (w: { panes: Array<{ key: string }> }): boolean => w.panes.some((p) => p.key === MUX_RUN_KEY);

/**
 * The windows a delete disposes of: the project's agent windows, then its cockpit-mux terminal windows at its home
 * (from the live topology) and its recorded terminal windows elsewhere. The Run panel's terminal is not one (it is
 * left to the project's removal, never moved, closed or kept as an orphan).
 */
export async function listProjectWindows(
  deps: {
    agentWindowIds: (projectId: string) => string[];
    /** The home's live topology (connecting it first); throws when it cannot be read. */
    homeTopology: (projectId: string) => Promise<MuxTopologySnapshot>;
    /** The project's recorded terminal windows off its home: record id, scope and pane key. */
    offHomeRecords: (projectId: string) => Array<{ id: string; scopeId: string; backendRef: string | null }>;
  },
  projectId: string,
): Promise<ProjectWindow[]> {
  const out: ProjectWindow[] = deps.agentWindowIds(projectId).map((id) => ({ kind: 'agent' as const, windowId: id, agentId: id }));
  const seen = new Set<string>();
  for (const session of (await deps.homeTopology(projectId)).sessions) {
    for (const w of session.windows) {
      if (isRunWindow(w)) continue;
      const key = w.panes.find((p) => p.kind !== 'agent')?.key;
      if (!key) continue;
      seen.add(key);
      out.push({ kind: 'terminal', windowId: w.windowId, scopeId: projectId, paneKey: key });
    }
  }
  for (const r of deps.offHomeRecords(projectId)) {
    if (r.backendRef && r.backendRef !== MUX_RUN_KEY && !seen.has(r.backendRef)) {
      out.push({ kind: 'terminal', windowId: r.id, scopeId: r.scopeId, paneKey: r.backendRef });
    }
  }
  return out;
}

export interface CloseWindowDeps<P> {
  closeAgent: (ref: { projectId: string; agentId: string }) => Promise<void>;
  provider: (scopeId: string) => P | undefined;
  /** Whether the scope is connected now (a provider can outlive its connection). */
  connected: (scopeId: string) => boolean;
  topology: (provider: P) => Promise<MuxTopologySnapshot>;
  /** Destroy one mux window as a tab close does; `destroyed` is told the keys of the panes that went. */
  destroyWindow: (provider: P, projectId: string, sessionId: string, windowId: string, destroyed: (keys: string[]) => void) => Promise<unknown>;
  recordClosed: (scopeId: string, keys: string[]) => void;
}

/** Close one of a deleted project's windows (`close` disposition); throws when it could not be closed. */
export function closeProjectWindow<P>(deps: CloseWindowDeps<P>): (projectId: string, w: ProjectWindow) => Promise<void> {
  return async (projectId, w) => {
    if (w.kind === 'agent') {
      await deps.closeAgent({ projectId, agentId: w.agentId });
      return;
    }
    const provider = deps.provider(w.scopeId);
    // A scope that is not connected cannot destroy anything: the window stays, and the delete with it.
    if (!provider || !deps.connected(w.scopeId)) throw new Error("the window's host is not connected");
    const found = (await deps.topology(provider)).sessions
      .flatMap((s) => s.windows.map((win) => ({ sessionId: s.sessionId, win })))
      .find(({ win }) => win.panes.some((p) => p.key === w.paneKey));
    if (!found) throw new Error('the window is no longer on its host');
    await deps.destroyWindow(provider, projectId, found.sessionId, found.win.windowId, (keys) => deps.recordClosed(w.scopeId, keys));
  };
}

/**
 * Forget an orphan window's record. An agent window's tab memory entry goes FIRST: a record forgotten while its entry
 * stays would keep its harness session held (the archive/delete gate) with no window left to close it from. When the
 * memory cannot be changed the record is kept (false), so the user can try again.
 */
export function forgetOrphanRecord(deps: {
  forgetTab: (projectId: string, agentId: string, hostId: string) => boolean;
  deleteRecord: (windowId: string) => boolean;
  warn: (message: string) => void;
}): (record: WindowRecord) => 'forgotten' | 'not-found' | 'memory-failed' {
  return (record) => {
    if (record.kind === 'agent') {
      try {
        deps.forgetTab(record.projectId, record.id, record.hostId);
      } catch (err) {
        deps.warn(`orphan agent tab memory not forgotten, so the window is kept: ${err instanceof Error ? err.message : String(err)}`);
        return 'memory-failed';
      }
    }
    return deps.deleteRecord(record.id) ? 'forgotten' : 'not-found';
  };
}

/**
 * A delete with "Keep windows": record the project's home mux terminal windows (those `windowsOf` listed at the home
 * scope) so they are listed as orphans once it is gone. THROWS, and so refuses the delete, when the project has no home
 * location or any window cannot be recorded (`TerminalRecorder.keptAtHome` writes all or nothing). Never through
 * `movedIn`, which only logs a failure: a delete that went ahead would leave shells running with no record of them.
 */
export function recordKeptHomeWindows(deps: {
  homeOf: (projectId: string) => Location | null;
  specOf: (projectId: string) => ConnectionSpec | null;
  recorder: Pick<TerminalRecorder, 'keptAtHome'>;
}): (projectId: string, windows: ProjectWindow[]) => void {
  return (projectId, windows) => {
    const home = deps.homeOf(projectId);
    if (!home) throw new Error('the project has no home location');
    const spec = deps.specOf(projectId);
    const directory = !spec ? home.root : spec.kind === 'local' ? spec.rootPath : spec.remotePath;
    const keys = windows.flatMap((w) => (w.kind === 'terminal' && w.scopeId === projectId ? [w.paneKey] : []));
    deps.recorder.keptAtHome(projectId, home.hostId, spec, directory, keys);
  };
}
