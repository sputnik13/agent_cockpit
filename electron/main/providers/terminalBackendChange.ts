/**
 * What main does when the terminal backend changes through the app's own switch
 * (Preferences "Change backend…": `settings:set` with a new `terminalBackend`,
 * after the renderer closed this project's terminals and ended the local cockpit
 * tmux sessions). See docs/ARCHITECTURE.md "Terminal backend switch".
 *
 * Leaving tmux control mode, every live project's control manager is closed and
 * its IPC wiring (notification forwarder, cached manager) evicted, local and
 * remote: nothing keeps a `-CC` client attached, and a remote manager can never
 * reattach (its reattach would run `start-server` + `new-session -A` on the host).
 * Switching to Cockpit mux also ends each connected remote project's own control
 * session on its host, which the renderer's local clean slate cannot reach.
 *
 * Ending the other backend for a WHOLE host (the tmux server or the mux daemon,
 * every project's panes) is unchanged: it happens at that host's next connect,
 * after the per-host `confirmBackendSwitch` (envLauncher). Switching to tmux control
 * mode closes nothing here.
 */
import type { TerminalBackend } from '@shared/settings';

/** A live remote project that may hold a tmux control manager. */
export interface RemoteControlOwner {
  closeTmuxControl(opts: { kill: boolean }): Promise<void>;
}

export interface TerminalBackendChangeDeps {
  /** Every live session's project id (connected or not). */
  liveProjects(): string[];
  /** The project's remote provider, or null for a local one. */
  remoteOf(projectId: string): RemoteControlOwner | null;
  /** Close the project's cached control manager in main's IPC layer and drop its notification forwarder. */
  evictControl(projectId: string): void;
  log(level: 'info' | 'warn', message: string): void;
}

export async function applyTerminalBackendChange(
  previous: TerminalBackend,
  next: TerminalBackend,
  deps: TerminalBackendChangeDeps,
): Promise<void> {
  if (previous === next || next === 'control-mode') return;
  const kill = next === 'cockpit-mux';
  const projects = deps.liveProjects();
  deps.log(
    'info',
    `terminal backend ${previous} -> ${next}: closing tmux control in ${projects.length} live project(s)` +
      (kill ? ' and ending each remote project\'s control session' : ''),
  );
  // Each project on its own: the setting is already written, so one project's
  // failure must neither stop the others nor fail the save.
  await Promise.all(projects.map((projectId) => closeProject(projectId, kill, deps)));
}

async function closeProject(projectId: string, kill: boolean, deps: TerminalBackendChangeDeps): Promise<void> {
  try {
    deps.evictControl(projectId);
  } catch (e) {
    deps.log('warn', `could not close the tmux control wiring of ${projectId}: ${String(e)}`);
  }
  try {
    await deps.remoteOf(projectId)?.closeTmuxControl({ kill });
  } catch (e) {
    deps.log('warn', `could not close the remote tmux control of ${projectId}: ${String(e)}`);
  }
}
