import { create } from 'zustand';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import { EMPTY_MUX_TOPOLOGY, reconcileMuxTopology } from './muxTopologyModel';

// Run owns its private `run` key through the same transport, but it is not a
// window in the user's interactive terminal workspace.
export const MUX_RUN_TERMINAL_KEY = 'run';

/** The user's interactive mux workspace: sessions holding only the Run pane are hidden. */
export function interactiveTopology(snapshot: MuxTopologySnapshot): MuxTopologySnapshot {
  const sessions = snapshot.sessions.filter((session) =>
    session.windows.some((window) =>
      window.panes.some((pane) => pane.key !== MUX_RUN_TERMINAL_KEY),
    ),
  );
  return {
    ...snapshot,
    activeSessionId: sessions.some((session) => session.sessionId === snapshot.activeSessionId)
      ? snapshot.activeSessionId
      : (sessions[0]?.sessionId ?? null),
    sessions,
  };
}

/**
 * Per-project cockpit-mux topology (the daemon catalog the mux tab strip is
 * derived from), moved out of `TerminalPanel` component state so every
 * project's mux tabs are readable from a store without a mounted panel
 * (docs/design/unified-tabs.md "Tab model and strip composition").
 *
 * `snapshot` is reactive. The bookkeeping that must survive a panel remount
 * but is never rendered (retired epochs, issued/retired/pending keys, the
 * root-create guard) lives in {@link muxBookkeeping}, mutated in place.
 */
export interface MuxTopologySlice {
  snapshot: MuxTopologySnapshot;
  /** True once a snapshot from the daemon was committed and the project has not
   *  disconnected since. Not authoritative while false. */
  loaded: boolean;
}

export interface MuxBookkeeping {
  /** Epochs this project's view has moved past; a late snapshot from one is rejected. */
  retiredEpochs: Set<string>;
  /** Stable mux keys identify durable daemon panes. Never reuse one during a
   *  renderer lifetime: a delayed view from a closed pane must not attach to
   *  (or create over) a new pane that inherited its tab key. */
  issuedKeys: Set<string>;
  /** Keys of panes this renderer closed or saw exit. */
  retiredKeys: Set<string>;
  /** Keys reserved for a create whose daemon pane has not been reported yet. */
  pendingKeys: Set<string>;
  /** A root pane create is in flight (guards duplicate default shells). */
  ensuringRoot: boolean;
}

interface MuxTopologyState {
  byProject: Record<string, MuxTopologySlice>;
  /** Why a project's topology has never been read (the mux backend could not start), by project. Cleared by the
   *  next committed snapshot. A refresh failure after a model was loaded is not recorded: the model stays. */
  loadError: Record<string, string>;
  /** A topology read failed: record why, unless the project already has a loaded model. */
  failLoad: (projectId: string, message: string) => void;
  /** Forget the recorded failure (a retry is reading again). */
  clearLoadError: (projectId: string) => void;
  /**
   * Reconcile a daemon snapshot into `projectId`'s slice (Run-only sessions
   * filtered). Returns false when the snapshot was stale or unchanged. Callers
   * that render only the visible project keep their own visibility guard.
   */
  commit: (projectId: string, snapshot: MuxTopologySnapshot) => boolean;
  /** The project disconnected: keep the last model (mounted views stay), mark it not authoritative. */
  clearForDisconnect: (projectId: string) => void;
  /** The project was removed: drop its slice and bookkeeping. */
  evict: (projectId: string) => void;
  /** The mux backend is not selected: every project's model and transient guards reset.
   *  Issued/retired keys survive (never reuse a key during a renderer lifetime). */
  resetAll: () => void;
}

const EMPTY_SLICE: MuxTopologySlice = Object.freeze({
  snapshot: EMPTY_MUX_TOPOLOGY,
  loaded: false,
});

export function muxSliceOf(
  s: Pick<MuxTopologyState, 'byProject'>,
  projectId: string | null | undefined,
): MuxTopologySlice {
  return (projectId && s.byProject[projectId]) || EMPTY_SLICE;
}

const bookkeeping = new Map<string, MuxBookkeeping>();

/** A project's mutable, non-rendered mux bookkeeping (created on first use). */
export function muxBookkeeping(projectId: string): MuxBookkeeping {
  let b = bookkeeping.get(projectId);
  if (!b) {
    b = {
      retiredEpochs: new Set(),
      issuedKeys: new Set(),
      retiredKeys: new Set(),
      pendingKeys: new Set(),
      ensuringRoot: false,
    };
    bookkeeping.set(projectId, b);
  }
  return b;
}

function withoutKey(record: Record<string, string>, key: string): Record<string, string> {
  const next = { ...record };
  delete next[key];
  return next;
}

export const useMuxTopologyStore = create<MuxTopologyState>((set, get) => ({
  byProject: {},
  loadError: {},

  failLoad: (projectId, message) => {
    if (muxSliceOf(get(), projectId).loaded || get().loadError[projectId] === message) return;
    set((s) => ({ loadError: { ...s.loadError, [projectId]: message } }));
  },

  clearLoadError: (projectId) => {
    if (!(projectId in get().loadError)) return;
    set((s) => ({ loadError: withoutKey(s.loadError, projectId) }));
  },

  commit: (projectId, snapshot) => {
    // Any snapshot proves the daemon answers: a recorded start failure is over.
    get().clearLoadError(projectId);
    const cur = muxSliceOf(get(), projectId);
    const book = muxBookkeeping(projectId);
    const next = reconcileMuxTopology(
      cur.snapshot,
      interactiveTopology(snapshot),
      book.retiredEpochs,
    );
    if (next === cur.snapshot) {
      // An unchanged read from the same daemon epoch re-proves the model after a disconnect.
      if (!cur.loaded && cur.snapshot.epoch && snapshot.epoch === cur.snapshot.epoch) {
        set((s) => ({
          byProject: { ...s.byProject, [projectId]: { snapshot: cur.snapshot, loaded: true } },
        }));
      }
      return false;
    }
    if (cur.snapshot.epoch && cur.snapshot.epoch !== next.epoch)
      book.retiredEpochs.add(cur.snapshot.epoch);
    set((s) => ({ byProject: { ...s.byProject, [projectId]: { snapshot: next, loaded: true } } }));
    return true;
  },

  clearForDisconnect: (projectId) => {
    const cur = get().byProject[projectId];
    if (!cur?.loaded) return;
    set((s) => ({ byProject: { ...s.byProject, [projectId]: { ...cur, loaded: false } } }));
  },

  evict: (projectId) => {
    bookkeeping.delete(projectId);
    get().clearLoadError(projectId);
    set((s) => {
      if (!(projectId in s.byProject)) return s;
      const byProject = { ...s.byProject };
      delete byProject[projectId];
      return { byProject };
    });
  },

  resetAll: () => {
    for (const book of bookkeeping.values()) {
      book.retiredEpochs.clear();
      book.pendingKeys.clear();
      book.ensuringRoot = false;
    }
    if (Object.keys(get().byProject).length > 0) set({ byProject: {} });
    if (Object.keys(get().loadError).length > 0) set({ loadError: {} });
  },
}));
