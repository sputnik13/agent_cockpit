/**
 * The state behind `terminalWindowsStore.ts`: a project's recorded terminal windows on other hosts and the
 * attachments a create opened. Kept in a module that imports nothing but the store library, so the navigation value
 * (`workspace/navigationStore.ts`, which derives the location a terminal tab's panels follow to from these records)
 * can read it whatever module is loaded first: `terminalWindowsStore.ts` reaches the terminal registry, which reaches
 * the navigation value again. Everything else imports `terminalWindowsStore.ts`.
 */
import { create } from 'zustand';
import type { TerminalWindowInfo } from '@shared/windows';
import { withoutKey } from '../lib/recordOps';

/** An attachment a create opened (main answered with its scope) that main may not have a record for yet. */
export interface OpenedScope {
  scopeId: string;
  hostId: string;
  /** Where its first window opens. */
  directory: string;
}

export interface TerminalWindowsState {
  /** Per project: the recorded windows off its home, oldest first. Absent until first read. */
  byProject: Record<string, readonly TerminalWindowInfo[]>;
  /** Per project: attachments opened from this renderer, kept until the project leaves (they hold no data). */
  opened: Record<string, readonly OpenedScope[]>;
  set: (projectId: string, windows: readonly TerminalWindowInfo[]) => void;
  /** Main answered a create with this record: it is listed at once (the next read confirms it). */
  add: (projectId: string, window: TerminalWindowInfo) => void;
  open: (projectId: string, scope: OpenedScope) => void;
  evict: (projectId: string) => void;
}

const same = (a: readonly TerminalWindowInfo[] | undefined, b: readonly TerminalWindowInfo[]): boolean =>
  a !== undefined &&
  a.length === b.length &&
  a.every(
    (w, i) =>
      w.id === b[i]!.id &&
      w.scopeId === b[i]!.scopeId &&
      w.hostId === b[i]!.hostId &&
      w.backendRef === b[i]!.backendRef &&
      w.title === b[i]!.title &&
      w.directory === b[i]!.directory,
  );

export const useTerminalWindowsStore = create<TerminalWindowsState>((set) => ({
  byProject: {},
  opened: {},
  set: (projectId, windows) =>
    set((s) => (same(s.byProject[projectId], windows) ? s : { byProject: { ...s.byProject, [projectId]: windows } })),
  add: (projectId, window) =>
    set((s) => {
      const cur = s.byProject[projectId] ?? [];
      if (cur.some((w) => w.id === window.id)) return s;
      return { byProject: { ...s.byProject, [projectId]: [...cur, window] } };
    }),
  open: (projectId, scope) =>
    set((s) => {
      const cur = s.opened[projectId] ?? [];
      if (cur.some((o) => o.scopeId === scope.scopeId)) return s;
      return { opened: { ...s.opened, [projectId]: [...cur, scope] } };
    }),
  evict: (projectId) =>
    set((s) => {
      if (!(projectId in s.byProject) && !(projectId in s.opened)) return s;
      const byProject = withoutKey(s.byProject, projectId);
      const opened = withoutKey(s.opened, projectId);
      return { byProject, opened };
    }),
}));
