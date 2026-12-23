/**
 * Projects as names and the windows of deleted projects, as the renderer reads them (docs/ARCHITECTURE.md
 * "Moving Windows Between Projects"). Main owns all of it: a
 * name-only project (`projects:create`, never in `projects:list`) and the orphan records (`windows:list-orphans`)
 * live in `store.db`; the renderer only reads them and asks for changes. Nothing here is persisted.
 *
 * - {@link useNameOnlyProjectsStore}: the projects that have a name and no window yet. Re-read on
 *   `evt:projects-changed` (a create, a delete, a promotion by a first window all send it).
 * - {@link useOrphansStore}: the windows whose project was deleted with `keep`, and whether the one-time notice is
 *   still to be shown. Re-read on `evt:projects-changed` and `evt:windows-changed` (a move of an orphan sends it).
 *
 * A bridge without these methods (an older preload, a test double) leaves both empty and `loaded`, so nothing waits.
 */
import { create } from 'zustand';
import type {
  NameOnlyProjectInfo,
  OrphanAcknowledgeResult,
  OrphanForgetResult,
  OrphanWindowInfo,
  OrphanWindowsList,
  ProjectCreateResult,
} from '@shared/windows';

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

interface WindowsBridge {
  listNameOnlyProjects?: () => Promise<NameOnlyProjectInfo[]>;
  createProject?: (label: string) => Promise<ProjectCreateResult>;
  listOrphans?: () => Promise<OrphanWindowsList>;
  acknowledgeOrphans?: (ids: string[]) => Promise<OrphanAcknowledgeResult>;
  forgetOrphan?: (windowId: string) => Promise<OrphanForgetResult>;
  onChanged?: (h: (e: { projectId: string }) => void) => () => void;
}

/** The windows group of the bridge, read on each call (tests swap `window.api`). */
function bridge(): WindowsBridge {
  return ((window as { api?: { windows?: unknown } }).api?.windows ?? {}) as WindowsBridge;
}

function onProjectsChanged(h: () => void): () => void {
  const events = (window as { api?: { events?: { onProjectsChanged?: (h: () => void) => () => void } } }).api?.events;
  return typeof events?.onProjectsChanged === 'function' ? events.onProjectsChanged(h) : () => {};
}

// ---------------------------------------------------------------------------------------------------------------
// Name-only projects

interface NameOnlyState {
  projects: NameOnlyProjectInfo[];
  /** Read at least once (an empty list then means none). */
  loaded: boolean;
  /** Why the last read failed; the list kept is the last one read. */
  error: string | null;
  refresh: () => Promise<void>;
  /** `projects:create {label}`; the list is read again on success. */
  create: (label: string) => Promise<ProjectCreateResult>;
}

export const useNameOnlyProjectsStore = create<NameOnlyState>((set, get) => ({
  projects: [],
  loaded: false,
  error: null,
  refresh: async () => {
    const list = bridge().listNameOnlyProjects;
    if (typeof list !== 'function') {
      set({ loaded: true, error: null });
      return;
    }
    try {
      const projects = await list();
      set({ projects: [...projects].sort((a, b) => a.sortOrder - b.sortOrder), loaded: true, error: null });
    } catch (e) {
      set({ loaded: true, error: msg(e) });
    }
  },
  create: async (label) => {
    const create = bridge().createProject;
    if (typeof create !== 'function') {
      return { ok: false, reason: 'invalid', message: 'This version of the app cannot create a project with a name only.' };
    }
    const result = await create(label);
    if (result.ok) {
      // Shown at once; the read that follows (and `evt:projects-changed`) confirms it.
      set((s) => (s.projects.some((p) => p.id === result.project.id) ? s : { projects: [...s.projects, result.project] }));
      await get().refresh();
    }
    return result;
  },
}));

// ---------------------------------------------------------------------------------------------------------------
// Orphan windows

interface OrphansState {
  windows: OrphanWindowInfo[];
  /** True while an orphan has not been acknowledged (main's flag). */
  notice: boolean;
  loaded: boolean;
  error: string | null;
  /** The orphans dialog is open (opened from the notice or Manage projects). */
  dialogOpen: boolean;
  setDialogOpen: (open: boolean) => void;
  refresh: () => Promise<void>;
  /**
   * The user saw these orphans (the notice's Dismiss, or opening the list). Main's answer is returned: on `invalid`
   * nothing was stored, so the notice comes back with the list read again (main's flag is the truth).
   */
  acknowledge: (ids: string[]) => Promise<OrphanAcknowledgeResult>;
  /** Forget one orphan's record (nothing on its host is touched); the list is read again. */
  forget: (windowId: string) => Promise<OrphanForgetResult>;
}

export const useOrphansStore = create<OrphansState>((set, get) => ({
  windows: [],
  notice: false,
  loaded: false,
  error: null,
  dialogOpen: false,
  setDialogOpen: (dialogOpen) => set({ dialogOpen }),
  refresh: async () => {
    const list = bridge().listOrphans;
    if (typeof list !== 'function') {
      set({ loaded: true, error: null });
      return;
    }
    try {
      const r = await list();
      set({ windows: r.windows, notice: r.notice, loaded: true, error: null });
    } catch (e) {
      set({ loaded: true, error: msg(e) });
    }
  },
  acknowledge: async (ids) => {
    const ack = bridge().acknowledgeOrphans;
    if (ids.length === 0 || typeof ack !== 'function') return { ok: true };
    // The notice goes at once; main's flag (read again) is the truth.
    set({ notice: false });
    try {
      // On `invalid` nothing was stored: the read below brings main's flag (the notice) back.
      return await ack(ids);
    } finally {
      await get().refresh();
    }
  },
  forget: async (windowId) => {
    const forget = bridge().forgetOrphan;
    if (typeof forget !== 'function') return { ok: false, reason: 'not-found' };
    const result = await forget(windowId);
    await get().refresh();
    return result;
  },
}));

/**
 * Keep both lists current for the app shell: read now, again on `evt:projects-changed`, and the orphans also on
 * `evt:windows-changed`. Returns the unsubscribe.
 */
export function initProjectsAsNamesSync(): () => void {
  const readAll = (): void => {
    void useNameOnlyProjectsStore.getState().refresh();
    void useOrphansStore.getState().refresh();
  };
  readAll();
  const offProjects = onProjectsChanged(readAll);
  const onWindows = bridge().onChanged;
  const offWindows = typeof onWindows === 'function' ? onWindows(() => void useOrphansStore.getState().refresh()) : () => {};
  return () => {
    offProjects();
    offWindows();
  };
}
