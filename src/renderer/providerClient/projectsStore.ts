import type { PanelLocation } from '@shared/hostProject/panelLocation';
import { create } from 'zustand';
import type { ProjectInfo } from '@shared/ipc/channels';
import type { ConnectionSpec } from '@shared/providers/types';

/**
 * Renderer projects/active-session store. Mirrors the SQLite project list and
 * the single active project; switching goes through the provider IPC. Panels
 * select narrow slices so background changes don't re-render the active view.
 */
interface ProjectsState {
  projects: ProjectInfo[];
  activeId: string | null;
  loading: boolean;
  /** True once the list has been read from main at least once (an empty list then means "no projects"). */
  loaded: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  add: (input: { label: string; connection: ConnectionSpec }) => Promise<ProjectInfo>;
  remove: (id: string) => Promise<void>;
  /** Update a project's label and/or connection spec. Kind is immutable. */
  update: (id: string, patch: { label?: string; connection?: ConnectionSpec }) => Promise<ProjectInfo>;
  activate: (id: string) => Promise<void>;
  /**
   * Show project `id` at once and connect it in the background (step 4, P4.5, `nav:set`): `activeId` changes before
   * main connects, so a project whose host is slow or down is shown with its own connecting or offline state rather
   * than blocking the switch. Connection outcomes arrive on `evt:status` like any other. Rejects (restoring the
   * previous `activeId`) only when main refused the navigation itself. A bridge without `nav` falls back to
   * {@link activate}.
   */
  navigate: (id: string) => Promise<void>;
  /** Persist a new left-to-right order (full ordered id list); optimistic. */
  reorder: (orderedIds: string[]) => Promise<void>;
  /** Set (or clear) a project's Run-panel command, then refresh the list. */
  setRunCommand: (id: string, command: string | null) => Promise<void>;
  /** Set where a project's panels look (step 4, P4.3): follow the active window, or pin to the home or a location
   *  of the project's. The project's `panel` changes in one `set`, so the panels and the chip move together. */
  setPanelLocation: (id: string, panel: PanelLocation) => Promise<void>;
  /** Disconnect a remote project's provider, keeping it selected (state=disconnected). */
  disconnect: (id: string) => Promise<void>;
  /** Evict cached provider and reconnect from scratch (re-provisions helper). */
  reconnect: (id: string) => Promise<void>;
}

export const useProjectsStore = create<ProjectsState>((set, get) => ({
  projects: [],
  activeId: null,
  loading: false,
  loaded: false,
  error: null,

  refresh: async () => {
    set({ loading: true });
    try {
      const [projects, activeId] = await Promise.all([
        window.api.projects.list(),
        window.api.projects.getActive(),
      ]);
      set({ projects, activeId, loading: false, loaded: true, error: null });
    } catch (e) {
      set({ loading: false, error: String(e) });
    }
  },

  add: async (input) => {
    const project = await window.api.projects.add(input);
    await get().refresh();
    return project;
  },

  remove: async (id) => {
    await window.api.projects.remove(id);
    await get().refresh();
  },

  update: async (id, patch) => {
    const project = await window.api.projects.update(id, patch);
    await get().refresh();
    return project;
  },

  activate: async (id) => {
    // On error, the set({activeId}) and refresh() below are skipped (exception
    // propagates). activeId stays unchanged — no phantom project switch on failure.
    // The connection state (failed + detail) propagates via evtStatus so the UI
    // reflects the failure. Re-throwing lets call sites suppress or observe.
    await window.api.projects.activate(id);
    set({ activeId: id });
    await get().refresh();
  },

  navigate: async (id) => {
    const nav = (window as { api?: { nav?: { set?: unknown } } }).api?.nav;
    if (typeof nav?.set !== 'function') return get().activate(id);
    const before = get().activeId;
    set({ activeId: id });
    try {
      await window.api.nav.set({ projectId: id });
    } catch (err) {
      // Only a navigation main refused lands here (never a failed connect): put the previous project back unless
      // the user has moved on meanwhile.
      if (get().activeId === id) set({ activeId: before });
      throw err;
    }
    await get().refresh();
  },

  reorder: async (orderedIds) => {
    // Optimistically apply the new order so the tab strip reflects the drag
    // immediately; the IPC persist + change event reconcile the canonical list.
    const byId = new Map(get().projects.map((p) => [p.id, p]));
    const reordered = orderedIds.map((id) => byId.get(id)).filter((p): p is ProjectInfo => !!p);
    set({ projects: reordered });
    await window.api.projects.reorder(orderedIds);
  },

  setRunCommand: async (id, command) => {
    await window.api.projects.setRunCommand(id, command);
    await get().refresh();
  },

  setPanelLocation: async (id, panel) => {
    const stored = await window.api.projects.setPanelLocation(id, panel);
    set((s) => ({ projects: s.projects.map((p) => (p.id === id ? { ...p, panel: stored } : p)) }));
  },

  disconnect: async (id) => {
    await window.api.projects.disconnect(id);
    // Status update arrives via evtStatus; no store refresh needed.
  },

  reconnect: async (id) => {
    await window.api.projects.reconnect(id);
    // Status updates arrive via evtStatus during the reconnect sequence.
  },
}));

/**
 * Wire live refresh on project changes. Call once at app start; returns an
 * unsubscribe. Kept out of the store so the store stays a pure state container.
 */
export function initProjectsSync(): () => void {
  void useProjectsStore.getState().refresh();
  return window.api.events.onProjectsChanged(() => {
    void useProjectsStore.getState().refresh();
  });
}

export const selectActiveProject = (s: ProjectsState): ProjectInfo | null =>
  s.projects.find((p) => p.id === s.activeId) ?? null;
