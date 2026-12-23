/**
 * The live active project, restoring the persisted one on a cold boot (`projects:get-active`).
 *
 * The renderer must never see an active id without a backing session (every provider call would fail), so when
 * nothing is active the persisted active project is activated here. A failed restore (a remote that does not
 * answer) leaves nothing active, the UI showing a disconnected/no-active state rather than blocking boot. The
 * persisted id is what a later call restores again: whatever must not reconnect by itself (an address edit) clears
 * it (`setActiveProjectId(null)`), and `SessionManager.activate` refuses a session closed while it connected.
 */
import type { SessionManager } from './sessionManager';

export interface ActiveRestoreDeps {
  sessions: Pick<SessionManager, 'activeProjectId' | 'activate' | 'touch'>;
  /** The persisted active project id (`agent_cockpit_meta`). */
  persisted: () => string | null;
  /** Whether the project still exists. */
  exists: (projectId: string) => boolean;
}

export async function activeOrRestore(deps: ActiveRestoreDeps): Promise<string | null> {
  const live = deps.sessions.activeProjectId();
  if (live) return live;
  const persisted = deps.persisted();
  if (!persisted || !deps.exists(persisted)) return null;
  try {
    await deps.sessions.activate(persisted);
    // Status forwarding is wired in SessionManager.setStatusListener.
    // Seed the idle clock on cold-boot restore (mirrors projectsActivate).
    deps.sessions.touch(persisted);
    return persisted;
  } catch {
    return null;
  }
}
