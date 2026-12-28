/**
 * The live active project, restoring the persisted one on a cold boot (`projects:get-active`).
 *
 * The renderer must never see an active id without a backing session (every provider call would fail), so when
 * nothing is active the persisted active project is activated here. A failed restore (a remote that does not
 * answer) leaves nothing active, the UI showing a disconnected/no-active state rather than blocking boot. The
 * persisted id is what a later call restores again: whatever must not reconnect by itself (an address edit) clears
 * it (`setActiveProjectId(null)`), and `SessionManager.activate` refuses a session closed while it connected.
 *
 * A restored project is the active one exactly as after a user switch, so the hosts its windows are recorded on are
 * attached too (`attachWindowHosts`, the same derivation `nav:set` runs): the renderer sends no `nav:set` for a
 * project it finds active at start, and without this those hosts' tabs stay offline until a switch or a Reconnect.
 * That attach is started once per restore and never awaited: a host that is slow or down delays nothing here.
 */
import type { SessionManager } from './sessionManager';

export interface ActiveRestoreDeps {
  sessions: Pick<SessionManager, 'activeProjectId' | 'activate' | 'touch'>;
  /** The persisted active project id (`agent_cockpit_meta`). */
  persisted: () => string | null;
  /** Whether the project still exists. */
  exists: (projectId: string) => boolean;
  /**
   * Start, in the background, the attach of the hosts the restored project's windows are recorded on
   * (`attachRecordedHosts`). Must return without waiting for any host.
   */
  attachWindowHosts?: (projectId: string) => void;
  /** Told when `attachWindowHosts` threw (a record that could not be read): the restore stands. */
  warn?: (projectId: string, err: unknown) => void;
}

/**
 * The restores in flight per session manager, and the projects whose attach they already started. A second
 * `projects:get-active` that arrives while the first one's session still connects is answered early (`open()` hands
 * out the connecting session), so both would start the attach: it is started once per overlapping group, by the
 * first restore that made the project active.
 */
const rounds = new WeakMap<object, { calls: number; attached: Set<string> }>();

export async function activeOrRestore(deps: ActiveRestoreDeps): Promise<string | null> {
  const live = deps.sessions.activeProjectId();
  if (live) return live;
  const persisted = deps.persisted();
  if (!persisted || !deps.exists(persisted)) return null;
  const round = rounds.get(deps.sessions) ?? { calls: 0, attached: new Set<string>() };
  rounds.set(deps.sessions, round);
  round.calls += 1;
  try {
    await deps.sessions.activate(persisted);
    // Status forwarding is wired in SessionManager.setStatusListener.
    // Seed the idle clock on cold-boot restore (mirrors projectsActivate).
    deps.sessions.touch(persisted);
  } catch {
    return null;
  } finally {
    round.calls -= 1;
    if (round.calls === 0) rounds.delete(deps.sessions);
  }
  if (!round.attached.has(persisted)) {
    round.attached.add(persisted);
    try {
      deps.attachWindowHosts?.(persisted);
    } catch (err) {
      deps.warn?.(persisted, err);
    }
  }
  return persisted;
}
