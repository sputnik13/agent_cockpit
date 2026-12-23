/**
 * Re-acquire signal for a project's session-per-tab / mux terminals after a disconnect.
 *
 * Main closes a project's terminals on disconnect (and swaps its mux manager), so the registry's entries for
 * the project are retired when the status edge arrives (`retire`), and the first `connected` edge after that
 * (`reconnected`) bumps the project's epoch. Mounted `XtermView`s take the epoch as an effect dependency, so
 * they acquire fresh entries (which open/attach in main again) instead of holding ones main no longer knows.
 * Bumping at the connected edge, not the disconnected one, keeps a re-acquire from racing a project that
 * cannot open anything yet. A project that was never retired is never bumped.
 */
import { create } from 'zustand';
import { disposeProject } from './terminalRegistry';

interface TerminalEpochState {
  epochs: Record<string, number>;
  retired: Record<string, true>;
  /** The project's terminals ended with its connection: drop the renderer side. */
  retire: (projectId: string) => void;
  /** The project is connected again: re-acquire its mounted terminals if they were retired. */
  reconnected: (projectId: string) => void;
  /** The project (or an attachment of one, P4.5) is gone: drop its renderer terminals and its entries here. */
  evict: (projectId: string) => void;
}

export const useTerminalEpochStore = create<TerminalEpochState>((set, get) => ({
  epochs: {},
  retired: {},
  retire: (projectId) => {
    disposeProject(projectId);
    set((s) => (s.retired[projectId] ? s : { retired: { ...s.retired, [projectId]: true } }));
  },
  reconnected: (projectId) => {
    if (!get().retired[projectId]) return;
    // A view mounted while the project was retired (a switch to a still-disconnected project) acquired an entry
    // whose open failed: drop it too, or the re-acquire at the new epoch would find that dead entry again.
    disposeProject(projectId);
    set((s) => {
      const retired = { ...s.retired };
      delete retired[projectId];
      return { retired, epochs: { ...s.epochs, [projectId]: (s.epochs[projectId] ?? 0) + 1 } };
    });
  },
  evict: (projectId) => {
    disposeProject(projectId);
    set((s) => {
      if (!(projectId in s.retired) && !(projectId in s.epochs)) return s;
      const retired = { ...s.retired };
      delete retired[projectId];
      const epochs = { ...s.epochs };
      delete epochs[projectId];
      return { retired, epochs };
    });
  },
}));

export const selectTerminalEpoch =
  (projectId: string) =>
  (s: Pick<TerminalEpochState, 'epochs'>): number =>
    s.epochs[projectId] ?? 0;
