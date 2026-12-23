/**
 * Registry of the mounted session terminal panel's cockpit-mux daemon transactions
 * (select window, new window, close window), keyed by project. The unified strip's
 * mux adapter calls them; the transactions themselves stay in `TerminalPanel`
 * because they own its refs (selection, issued/retired keys, topology commits).
 * Only the VISIBLE project's panel is mounted, so a background project has no entry.
 */
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import { logDiagnostic } from '../providerClient/logsStore';
import { projectLogScope } from '../providerClient/logScope';

export interface MuxTabActions {
  select(windowId: string): void;
  /**
   * `harness`: run that harness session in the new window; the promise rejects with why a harness window failed.
   * Resolves to the new window's pane key once the daemon created it (also when the project changed meanwhile, so
   * the caller can still end it), null when nothing was created.
   */
  create(directory?: string, harness?: HarnessTerminalSpec): Promise<string | null>;
  /** Resolves once the daemon destroyed the window; rejects when the destroy failed or the window is unknown. */
  close(windowId: string): Promise<void>;
}

/**
 * `close` of a window the daemon lists but the panel has not rendered yet: the panel committed the daemon's topology
 * and catches up on its next render, so the same close succeeds a moment later.
 */
export class MuxPanelCatchingUpError extends Error {
  constructor() {
    super('That terminal window was not in the panel yet; try again.');
    this.name = 'MuxPanelCatchingUpError';
  }
}

const byProject = new Map<string, MuxTabActions>();

export function registerMuxTabActions(projectId: string, actions: MuxTabActions): () => void {
  byProject.set(projectId, actions);
  return () => {
    if (byProject.get(projectId) === actions) byProject.delete(projectId);
  };
}

export const muxTabActionsFor = (projectId: string): MuxTabActions | undefined =>
  byProject.get(projectId);

/** `logged`: the failure is in the app log (so "Show in Logs" finds it); false for one nobody wrote there. */
type CreateFailureListener = (projectId: string, message: string, logged: boolean) => void;
const createFailureListeners = new Set<CreateFailureListener>();

/**
 * A mux terminal the user asked for could not be started (its open failed after the create was accepted). The panel
 * reports it here; the workspace shows it, or keeps it for the project until the user is back in it.
 */
export function reportMuxCreateFailure(projectId: string, message: string, logged: boolean): void {
  for (const listener of [...createFailureListeners]) listener(projectId, message, logged);
}

/**
 * A mux action the user asked for from the keyboard (⌘W) was refused or failed: shown the same way as a failed
 * create, so a refusal is never silent.
 */
export function reportMuxActionFailure(projectId: string, message: string): void {
  // Refused or failed in the renderer's transaction, so main has no entry for it: write one here.
  logDiagnostic('error', 'terminal', message, { event: 'terminal.action.failed', scope: projectLogScope(projectId) });
  reportMuxCreateFailure(projectId, message, true);
}

export function subscribeMuxCreateFailure(listener: CreateFailureListener): () => void {
  createFailureListeners.add(listener);
  return () => void createFailureListeners.delete(listener);
}
