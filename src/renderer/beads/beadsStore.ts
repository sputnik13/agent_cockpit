import { create } from 'zustand';
import type { BeadsComment, BeadsCreateInput, BeadsTaskGraph } from '@shared/ipc/channels';
import { logDiagnostic, projectLogScope } from '../providerClient';
import { locationReads, type ReadTarget } from '@renderer/locations/reads';
import { memoryProjectOf, readTargetOf, useActiveKey } from '@renderer/workspace/navigationStore';
import { readFocus, writeFocus } from '@renderer/workspace/focusMemory';
import { selectionBase } from '@renderer/worktree/worktreeStore';

/** Strip Electron's IPC wrapper noise from a thrown error so the inline message
 *  shows br's own text (FA-6 / D-2: error message string inline). */
function writeError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg
    .replace(/^Error invoking remote method '[^']*':\s*/, '')
    .replace(/^(Error:\s*)+/, '')
    .trim();
}

/** Structural equality of two task graphs for refresh dedupe. Compares issue
 *  count + each issue's mutable fields and the dependency edge set; cheap enough
 *  to run on every refresh and avoids re-rendering on a no-op reload. */
function sameGraph(a: BeadsTaskGraph, b: BeadsTaskGraph): boolean {
  if (a.issues.length !== b.issues.length || a.deps.length !== b.deps.length) return false;
  for (let i = 0; i < a.issues.length; i += 1) {
    const x = a.issues[i]!;
    const y = b.issues[i]!;
    if (
      x.id !== y.id ||
      x.status !== y.status ||
      x.title !== y.title ||
      x.priority !== y.priority ||
      x.issueType !== y.issueType ||
      x.updatedAt !== y.updatedAt
    ) {
      return false;
    }
  }
  for (let i = 0; i < a.deps.length; i += 1) {
    const x = a.deps[i]!;
    const y = b.deps[i]!;
    if (x.from !== y.from || x.to !== y.to || x.type !== y.type) return false;
  }
  return true;
}

/** Flat status-grouped list, focused dependency-graph, parent-child tree, or the
 *  side-by-side columns view (one column per pinned epic). */
export type WorkgraphView = 'flat' | 'graph' | 'tree' | 'columns';

const VIEW_VERSION = 1;
const viewKey = (projectId: string): string =>
  `agent-cockpit:workgraph-view:v${VIEW_VERSION}:${projectId}`;

const VIEWS: readonly WorkgraphView[] = ['flat', 'graph', 'tree', 'columns'];

/** focusMemory namespace for the per-project side-by-side focus set (the pinned
 *  epic ids, comma-joined — same pattern as the `wg-filter` set). */
const FOCUS_SET_NS = 'wg-focus-set';

/** Read the persisted focus set (pinned epic ids, pin order preserved). */
function readFocusSet(projectId: string | null): string[] {
  const raw = readFocus(FOCUS_SET_NS, projectId);
  return raw ? raw.split(',').filter(Boolean) : [];
}

/** Persist the focus set (or clear it when empty). */
function writeFocusSet(projectId: string | null, ids: string[]): void {
  writeFocus(FOCUS_SET_NS, projectId, ids.length ? ids.join(',') : null);
}
function isView(v: string | null): v is WorkgraphView {
  return v != null && (VIEWS as readonly string[]).includes(v);
}

/** Reads the persisted view for a project; defaults to flat. localStorage is
 *  guarded so a renderer without it (or a denied access) falls back cleanly. */
function readView(projectId: string | null): WorkgraphView {
  if (!projectId) return 'flat';
  try {
    const stored = localStorage.getItem(viewKey(projectId));
    return isView(stored) ? stored : 'flat';
  } catch {
    return 'flat';
  }
}

function writeView(projectId: string | null, view: WorkgraphView): void {
  if (!projectId) return;
  try {
    localStorage.setItem(viewKey(projectId), view);
  } catch {
    // Persistence is best-effort; ignore quota/access failures.
  }
}

/**
 * One project's Beads workgraph state. `view` holds the live value; localStorage
 * remains the durable per-project store (persistence is NOT moved into the
 * slice). Every read is addressed by the slice's location.
 */
export interface BeadsSlice {
  graph: BeadsTaskGraph | null;
  loading: boolean;
  error: string | null;
  selectedId: string | null;
  /** Tree/graph focus anchor (FA-5). Persisted per project via `wg-focus`;
   *  null = not focused. Sticky across project switches and app restarts. */
  focusId: string | null;
  /** Side-by-side focus set: pinned epic ids (pin order), rendered as columns in
   *  the `columns` view. Persisted per project via `wg-focus-set`; reconciled
   *  against the loaded graph (only ids that still exist AND are epics survive). */
  focusEpicIds: string[];
  view: WorkgraphView;
  /**
   * The directory `graph` was read from: null = the project root, else the active worktree / agent tab's
   * directory (`selectionBase`). A load for another directory drops `graph` first, so the panel never shows
   * one directory's tasks while another is selected.
   */
  base: string | null;
}

function emptySlice(memory: string | null): BeadsSlice {
  return {
    graph: null,
    loading: false,
    error: null,
    selectedId: null,
    focusId: readFocus('wg-focus', memory),
    focusEpicIds: readFocusSet(memory),
    view: readView(memory),
    base: null,
  };
}

/**
 * Renderer Beads workgraph store, keyed per LOCATION (`byLocation`, step 4 P4.3).
 * Each shown location owns an isolated slice resident while a connected project
 * shows or is at it, so a switch renders the selected project's shown location
 * instantly and never bleeds another location's tasks (FR1–FR3). The remembered
 * selection, focus, focus set and view stay per project (`memoryProjectOf`). Every IPC call lives inside an action so the store
 * can be exercised with a faked `window.api` in tests.
 */
interface BeadsState {
  byLocation: Record<string, BeadsSlice>;
  load: (key: string) => Promise<void>;
  select: (key: string, id: string | null) => void;
  /** Set (or clear, with null) the tree/graph focus anchor for a project. */
  setFocus: (key: string, id: string | null) => void;
  /** Pin an epic into the side-by-side focus set (idempotent, appends in pin
   *  order). */
  pinEpic: (key: string, id: string) => void;
  /** Remove an epic from the focus set. */
  unpinEpic: (key: string, id: string) => void;
  /** Clear the entire focus set. */
  clearFocusSet: (key: string) => void;
  setView: (key: string, view: WorkgraphView) => void;
  // Beads writes (FA-6b). Each calls the provider's `br` seam, then reloads the
  // graph on success so the view reflects the change. Mutations resolve to an
  // error string (null = success) so the UI can render it inline (D-2); reads
  // resolve to a { comments, error } pair.
  beadsClose: (key: string, issueId: string, reason?: string) => Promise<string | null>;
  beadsReopen: (key: string, issueId: string) => Promise<string | null>;
  beadsComment: (key: string, issueId: string, message: string) => Promise<string | null>;
  beadsCreate: (key: string, input: BeadsCreateInput) => Promise<string | null>;
  beadsListComments: (
    key: string,
    issueId: string,
  ) => Promise<{ comments: BeadsComment[]; error: string | null }>;
  /** Reset a project's slice to the disconnected (empty) state, keeping the key
   *  so its panel shows an explicit disconnected affordance (FR4). */
  clearForDisconnect: (key: string) => void;
  /** Delete a project's slice entirely (the project was removed) (FR7). */
  evict: (key: string) => void;
}

/** The directory a beads write or comment read is made in (undefined = the location's root). */
const baseOf = (key: string): string | undefined => selectionBase(key) ?? undefined;

/** The project whose remembered selection, focus, focus set and view a location's workgraph uses. */
const mem = (key: string): string | null => memoryProjectOf(key);

/** The read target of a location, or a refusal (no connected project shows or is at it any more). */
function sourceOf(key: string): ReadTarget {
  const t = readTargetOf(key);
  if (!t) throw new Error('This location is not available.');
  return t;
}

export const useBeadsStore = create<BeadsState>((set, get) => {
  const patch = (key: string, p: Partial<BeadsSlice>): void =>
    set((s) => ({
      byLocation: {
        ...s.byLocation,
        [key]: { ...(s.byLocation[key] ?? emptySlice(mem(key))), ...p },
      },
    }));

  return {
    byLocation: {},

    load: async (key) => {
      const base = selectionBase(key);
      // The selection moved to another directory since the graph was read: it is not this directory's.
      const moved = get().byLocation[key] !== undefined && (get().byLocation[key]!.base ?? null) !== base;
      // The error a failed read showed before this load (cleared below while it runs): logged once per reason.
      const priorError = get().byLocation[key]?.error ?? null;
      // Restore the per-project view on every (re)load.
      patch(key, {
        view: readView(mem(key)),
        loading: true,
        error: null,
        base,
        ...(moved ? { graph: null, selectedId: null } : {}),
      });
      // The selection can move again while a read is in flight; that move starts its own load.
      const current = (): boolean => get().byLocation[key] !== undefined && selectionBase(key) === base;
      try {
        const present = await locationReads.detectBeads(sourceOf(key), base ?? undefined);
        // Stale-resolution guard: discard if the slice was evicted mid-load.
        if (!current()) return;
        if (!present) {
          patch(key, { graph: null, loading: false, error: null, selectedId: null });
          return;
        }
        const graph = await locationReads.getTaskGraph(sourceOf(key), base ?? undefined);
        if (!current()) return;
        // Content-dedupe backstop: if the freshly-read graph is identical to the
        // one we already hold, replace only the loading/error flags and KEEP the
        // existing graph object reference so subscribers don't re-render on a
        // no-op refresh (e.g. a spurious .beads watch event).
        const prev = get().byLocation[key]?.graph ?? null;
        if (prev && sameGraph(prev, graph)) {
          patch(key, { loading: false, error: null });
        } else {
          // Restore the per-project selected task, but only if it still exists
          // in the freshly loaded graph; otherwise leave nothing selected.
          const saved = readFocus('wg-sel', mem(key));
          const selectedId = saved && graph.issues.some((i) => i.id === saved) ? saved : null;
          // Restore the per-project focus anchor too, but only if it still
          // exists in the freshly loaded graph; otherwise drop focus.
          const savedFocus = readFocus('wg-focus', mem(key));
          const focusId =
            savedFocus && graph.issues.some((i) => i.id === savedFocus) ? savedFocus : null;
          // Reconcile the side-by-side focus set: keep only ids that still exist
          // AND are still epics (pin order preserved); re-persist if it changed.
          const isEpic = new Set(
            graph.issues.filter((i) => i.issueType === 'epic').map((i) => i.id),
          );
          const focusEpicIds = readFocusSet(mem(key)).filter((id) => isEpic.has(id));
          writeFocusSet(mem(key), focusEpicIds);
          patch(key, { graph, loading: false, error: null, selectedId, focusId, focusEpicIds });
        }
      } catch (e) {
        if (!current()) return;
        // The main-side read is open-read-close against the live beads.db and
        // already retries transient SQLITE_BUSY/LOCKED. If a read still fails
        // while we already hold a graph for this project, this is almost always
        // a transient contention window: keep the last-good graph (no flap —
        // locked decision on local_repo_explorer-fg5z).
        if (get().byLocation[key]?.graph) {
          patch(key, { loading: false, error: null });
        } else {
          const reason = String(e);
          // The panel offers "Show in Logs" for this error: write it once per distinct reason.
          if (priorError !== reason) {
            logDiagnostic('error', 'workgraph', `Could not load the workgraph: ${reason}`, {
              event: 'workgraph.read.failed',
              scope: projectLogScope(mem(key)),
            });
          }
          patch(key, { loading: false, error: reason });
        }
      }
    },

    select: (key, id) => {
      writeFocus('wg-sel', mem(key), id);
      patch(key, { selectedId: id });
    },

    setFocus: (key, id) => {
      writeFocus('wg-focus', mem(key), id);
      patch(key, { focusId: id });
    },

    pinEpic: (key, id) => {
      const cur = get().byLocation[key]?.focusEpicIds ?? readFocusSet(mem(key));
      if (cur.includes(id)) return; // idempotent, preserve existing order
      const next = [...cur, id];
      writeFocusSet(mem(key), next);
      patch(key, { focusEpicIds: next });
    },
    unpinEpic: (key, id) => {
      const cur = get().byLocation[key]?.focusEpicIds ?? readFocusSet(mem(key));
      const next = cur.filter((x) => x !== id);
      writeFocusSet(mem(key), next);
      patch(key, { focusEpicIds: next });
    },
    clearFocusSet: (key) => {
      writeFocusSet(mem(key), []);
      patch(key, { focusEpicIds: [] });
    },

    setView: (key, view) => {
      writeView(mem(key), view);
      patch(key, { view });
    },

    beadsClose: async (key, issueId, reason) => {
      try {
        await locationReads.beadsClose(sourceOf(key), issueId, reason, baseOf(key));
        await get().load(key);
        return null;
      } catch (e) {
        return writeError(e);
      }
    },
    beadsReopen: async (key, issueId) => {
      try {
        await locationReads.beadsReopen(sourceOf(key), issueId, baseOf(key));
        await get().load(key);
        return null;
      } catch (e) {
        return writeError(e);
      }
    },
    beadsComment: async (key, issueId, message) => {
      try {
        await locationReads.beadsComment(sourceOf(key), issueId, message, baseOf(key));
        // No graph reload: comments don't change the graph shape. The caller
        // refreshes its comment list.
        return null;
      } catch (e) {
        return writeError(e);
      }
    },
    beadsCreate: async (key, input) => {
      try {
        await locationReads.beadsCreate(sourceOf(key), input, baseOf(key));
        await get().load(key);
        return null;
      } catch (e) {
        return writeError(e);
      }
    },
    beadsListComments: async (key, issueId) => {
      try {
        const comments = await locationReads.beadsListComments(sourceOf(key), issueId, baseOf(key));
        return { comments, error: null };
      } catch (e) {
        return { comments: [], error: writeError(e) };
      }
    },

    clearForDisconnect: (key) =>
      set((s) => ({ byLocation: { ...s.byLocation, [key]: emptySlice(mem(key)) } })),

    evict: (key) =>
      set((s) => {
        if (!(key in s.byLocation)) return s;
        const next = { ...s.byLocation };
        delete next[key];
        return { byLocation: next };
      }),
  };
});

/** The Beads slice of the location the active project's panels show (empty when none/cold), a pure derivation of
 *  the navigation value and `byLocation` — never another location's data. */
export function useActiveBeads(): BeadsSlice {
  const key = useActiveKey();
  return useBeadsStore((s) => (key ? s.byLocation[key] : undefined) ?? EMPTY_SLICE);
}

const EMPTY_SLICE: BeadsSlice = emptySlice(null);
