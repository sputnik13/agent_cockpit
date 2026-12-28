/**
 * The folder each terminal pane on the project folder's host was started in, by pane key: main's memory
 * (`windows:terminal-folders`, read again whenever the project's window records change). Membership and order are
 * not here: this only says where a terminal the daemon lists was started, for its tab's hint and tooltip and for
 * "a new terminal here". A pane with no entry was started before folders were kept (or by an older build): the
 * project's own folder stands for it. A read that fails leaves the slice as it was.
 */
import { create } from 'zustand';
import type { TerminalFolders } from '@shared/folders';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import { withoutKey } from '../lib/recordOps';

interface TerminalFoldersState {
  byProject: Record<string, TerminalFolders>;
  set: (projectId: string, folders: TerminalFolders) => void;
  evict: (projectId: string) => void;
}

const same = (a: TerminalFolders | undefined, b: TerminalFolders): boolean => {
  if (!a) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => a[k] === b[k]);
};

export const useTerminalFoldersStore = create<TerminalFoldersState>((set) => ({
  byProject: {},
  set: (projectId, folders) =>
    set((s) => (same(s.byProject[projectId], folders) ? s : { byProject: { ...s.byProject, [projectId]: folders } })),
  evict: (projectId) => set((s) => (projectId in s.byProject ? { byProject: withoutKey(s.byProject, projectId) } : s)),
}));

const NONE: TerminalFolders = Object.freeze({});

export const selectTerminalFolders =
  (projectId: string) =>
  (s: Pick<TerminalFoldersState, 'byProject'>): TerminalFolders =>
    s.byProject[projectId] ?? NONE;

/**
 * The folder of each terminal WINDOW of a project folder's daemon, by window id: the folder its first terminal pane
 * with a kept folder was started in (an agent pane has none). The one rule for the tab's hint and tooltip, "a new
 * terminal here" and the location the panels follow to.
 */
export function startedInByWindow(snapshot: MuxTopologySnapshot, folders: TerminalFolders): Map<string, string> {
  const out = new Map<string, string>();
  for (const session of snapshot.sessions) {
    for (const window of session.windows) {
      const kept = window.panes.find((p) => p.kind !== 'agent' && folders[p.key] !== undefined);
      if (kept) out.set(window.windowId, folders[kept.key]!);
    }
  }
  return out;
}

/** Read the project's terminal folders now; null when they could not be read (a bridge without the call included). */
export async function refreshTerminalFolders(projectId: string): Promise<TerminalFolders | null> {
  const api = (window as { api?: { windows?: unknown } }).api?.windows as
    | { terminalFolders?: (p: string) => Promise<TerminalFolders> }
    | undefined;
  if (typeof api?.terminalFolders !== 'function') return null;
  let folders: TerminalFolders;
  try {
    folders = await api.terminalFolders(projectId);
  } catch {
    return null;
  }
  if (!folders || typeof folders !== 'object') return null;
  useTerminalFoldersStore.getState().set(projectId, folders);
  return folders;
}
