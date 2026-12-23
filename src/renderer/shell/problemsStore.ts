import { create } from 'zustand';
import type { LogEntry } from '@shared/logs';

/**
 * The status bar's problems count (docs/design/ui-ux-revamp.md, "Top bar, project tabs and status bar"): the
 * warnings and errors main's log stream carried since this window opened. Derived in the renderer from the
 * `evt:log` push (every entry main logs, a connection's failures and this window's own forwarded entries
 * included); held in memory only, so it starts at zero with each window.
 */
interface ProblemsState {
  warnings: number;
  errors: number;
  add: (entry: Pick<LogEntry, 'level'>) => void;
  reset: () => void;
}

export const useProblemsStore = create<ProblemsState>((set) => ({
  warnings: 0,
  errors: 0,
  add: (entry) => {
    if (entry.level === 'warn') set((s) => ({ warnings: s.warnings + 1 }));
    else if (entry.level === 'error') set((s) => ({ errors: s.errors + 1 }));
  },
  reset: () => set({ warnings: 0, errors: 0 }),
}));

/** Count the warnings and errors logged from now on; returns the unsubscribe. */
export function initProblemsSync(): () => void {
  const onLog = window.api?.events?.onLog;
  if (typeof onLog !== 'function') return () => {};
  return onLog((entry) => useProblemsStore.getState().add(entry));
}

/** "2 warnings and 1 error", "1 warning", "3 errors". */
export function problemsText(warnings: number, errors: number): string {
  const parts: string[] = [];
  if (warnings > 0) parts.push(`${warnings} ${warnings === 1 ? 'warning' : 'warnings'}`);
  if (errors > 0) parts.push(`${errors} ${errors === 1 ? 'error' : 'errors'}`);
  return parts.join(' and ');
}
