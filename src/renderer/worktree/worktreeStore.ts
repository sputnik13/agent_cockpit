import { create } from 'zustand';
import { canonicalRoot, parseLocationKey } from '@shared/hostProject/keys';
import type { WorktreeRecord } from '@shared/ipc/channels';
import { locationReads } from '@renderer/locations/reads';
import {
  homeKeyOf,
  isHomeKey,
  locationOfKey,
  readTargetOf,
  useActiveKey,
  useNavigationStore,
  useShownKey,
} from '@renderer/workspace/navigationStore';
import { withoutKey } from '../lib/recordOps';

/**
 * Renderer store for per-LOCATION worktree state — the single authoritative owner of `(worktrees, activeWorktree)`,
 * keyed by location key (`byLocation`: a location is a host and a directory; see
 * `workspace/navigationStore.ts`). Every panel that needs to know "which worktree is being inspected" (Changes,
 * Explorer, Workgraph) derives from this one store rather than owning a private copy, so they never disagree. Two
 * projects whose panels show the same location share its slice (one selection per location).
 *
 * All IPC lives in actions; load/clear/evict are orchestrated externally by `panelDataSync` off per-session
 * connection status + watch events — never panel mount. A worktree selection change (initial default, user picker,
 * cwd-follow) is observed by `panelDataSync`, which drives the dependent Changes refresh; the store itself never
 * reaches into another store (orchestration stays centralized).
 *
 * Each read is addressed by the slice's location (`readTargetOf`: a project's home through that project, any other
 * location by host and directory), so a backgrounded location's (re)load never bleeds another location's data.
 *
 * Default selection: at a project's HOME the first worktree git lists, exactly as before step 4; at any other
 * location (an agent window's directory the panels follow, or a pin) the location's own directory, which need not
 * be a listed worktree (it replaces the earlier per-project "ad-hoc" agent-directory selection). Whether the
 * selection is that default or a worktree the user chose (`chosen`) decides where the Workgraph reads and `br`
 * writes go (`selectionBase`).
 */
export interface WorktreeSlice {
  worktrees: WorktreeRecord[];
  /** The directory the panels read: a listed worktree, or (away from a home) the location's own directory. */
  activeWorktree: string | null;
  /**
   * True when `activeWorktree` was chosen (the picker, terminal-cwd follow) and is not the default selection; absent
   * or false for the default. Kept across a reload that keeps the selection.
   */
  chosen?: boolean;
  loading: boolean;
}

function emptySlice(): WorktreeSlice {
  return { worktrees: [], activeWorktree: null, loading: false };
}

interface WorktreeState {
  byLocation: Record<string, WorktreeSlice>;

  /** (Re)list a location's worktrees, keeping a still-valid selection or falling back to the default. Does NOT
   *  trigger a Changes refresh — that is orchestrated by `panelDataSync` observing the resulting selection change. */
  loadWorktrees: (key: string) => Promise<void>;
  /** Set the active worktree path (worktree state only; downstream Changes state is reconciled by
   *  `panelDataSync`/`changesStore.refresh`). */
  setWorktree: (key: string, path: string) => void;
  /** Reset a location's slice to the disconnected (empty) state, keeping the key so its panel shows an explicit
   *  disconnected affordance. */
  clearForDisconnect: (key: string) => void;
  /** Delete a location's slice entirely (no listed project shows or is at it any more). */
  evict: (key: string) => void;
}

/** The location's own directory when the key is not a home (the default selection there), else null. */
function awayRootOf(key: string): string | null {
  if (isHomeKey(key)) return null;
  return locationOfKey(key)?.root ?? null;
}

/** The default selection of a location given its worktrees: away from a home its own directory, else the first. */
function defaultSelectionOf(key: string, worktrees: readonly WorktreeRecord[]): string | null {
  return awayRootOf(key) ?? worktrees[0]?.path ?? null;
}

export const useWorktreeStore = create<WorktreeState>((set, get) => {
  /** Patch a single location's slice immutably; absent slices start empty. */
  const patch = (key: string, p: Partial<WorktreeSlice>): void =>
    set((s) => ({
      byLocation: {
        ...s.byLocation,
        [key]: { ...(s.byLocation[key] ?? emptySlice()), ...p },
      },
    }));

  return {
    byLocation: {},

    loadWorktrees: async (key) => {
      const target = readTargetOf(key);
      if (!target) return;
      patch(key, { loading: true });
      try {
        const worktrees = await locationReads.listWorktrees(target);
        // Stale-resolution guard: discard if the slice was evicted mid-flight.
        const slice = get().byLocation[key];
        if (!slice) return;
        const { activeWorktree } = slice;
        const away = awayRootOf(key);
        // Keep the active worktree only if it still exists in this location's list (or is the location's own
        // directory away from a home, which need not be listed); otherwise fall back to the default.
        const stillValid =
          activeWorktree != null && (worktrees.some((w) => w.path === activeWorktree) || activeWorktree === away);
        const next = stillValid ? activeWorktree : defaultSelectionOf(key, worktrees);
        patch(key, { worktrees, activeWorktree: next, chosen: stillValid && slice.chosen === true, loading: false });
      } catch {
        // Discard if evicted mid-flight; otherwise clear to empty so the panel does not show a stale list with
        // loading stuck on. Away from a home the directory itself stays selected (a folder that is not a git
        // repository still has files to list and an explicit "not a git repository" Changes state).
        if (!get().byLocation[key]) return;
        patch(key, { worktrees: [], activeWorktree: awayRootOf(key), chosen: false, loading: false });
      }
    },

    setWorktree: (key, path) => {
      const worktrees = get().byLocation[key]?.worktrees ?? [];
      const fallback = defaultSelectionOf(key, worktrees);
      patch(key, { activeWorktree: path, chosen: fallback === null || !sameDirectory(path, fallback) });
    },

    clearForDisconnect: (key) => set((s) => ({ byLocation: { ...s.byLocation, [key]: emptySlice() } })),

    evict: (key) =>
      set((s) => {
        if (!(key in s.byLocation)) return s;
        const next = withoutKey(s.byLocation, key);
        return { byLocation: next };
      }),
  };
});

const EMPTY_SLICE: WorktreeSlice = emptySlice();

/** The selection when it is not a listed worktree (away from a home: the location's own directory), else null —
 *  what the worktree pickers add as an extra option. */
export function unlistedSelectionOf(slice: WorktreeSlice): string | null {
  const active = slice.activeWorktree;
  return active !== null && !slice.worktrees.some((w) => w.path === active) ? active : null;
}

/** The worktree slice of the location the ACTIVE project's panels show (empty when none/cold), a pure derivation of
 *  the navigation value and `byLocation` — never another location's data. */
export function useActiveWorktree(): WorktreeSlice {
  const key = useActiveKey();
  return useWorktreeStore((s) => (key ? s.byLocation[key] : undefined) ?? EMPTY_SLICE);
}

/** The worktree slice of the location a given project's panels show (empty when none/cold). */
export function useShownWorktree(projectId: string | null): WorktreeSlice {
  const key = useShownKey(projectId);
  return useWorktreeStore((s) => (key ? s.byLocation[key] : undefined) ?? EMPTY_SLICE);
}

/** The worktree slice of a project's HOME location (undefined when none/cold): its repository's worktrees, where
 *  its terminal tabs are. */
export function useHomeWorktree(projectId: string | null): WorktreeSlice | undefined {
  const key = useNavigationStore((s) => (projectId ? (s.scopes[projectId]?.homeKey ?? null) : null));
  return useWorktreeStore((s) => (key ? s.byLocation[key] : undefined));
}

/** The home worktree slice of a project, imperatively. */
export function homeWorktreeOf(projectId: string): WorktreeSlice | undefined {
  const key = homeKeyOf(projectId);
  return key ? useWorktreeStore.getState().byLocation[key] : undefined;
}

/**
 * The directory a beads read or write is made in, or null for the LOCATION's own root (the directory a read without
 * a base resolves against: a project's root at a home, the location's directory elsewhere).
 *
 * The rule: the selection is a base only when the user CHOSE a worktree that is not the default selection and is
 * not the location's root; the default selection is never a base. At a home the default is the first worktree git
 * lists, which is not always spelled like the stored root (a symlink component, a case difference: git prints the
 * real path) and, at a home that is itself a linked worktree, is another directory (git lists the MAIN worktree
 * first). Comparing that default with the root by string sent every Workgraph read and `br` write of such a home to
 * git's path and let the home's untagged `.beads` events stop reloading the Workgraph; before step 4 they stayed at
 * the project root, and still do. Away from a home the default is the location's own directory (its root).
 */
export function selectionBase(key: string): string | null {
  const slice = useWorktreeStore.getState().byLocation[key];
  const active = slice?.activeWorktree ?? null;
  if (active === null || slice?.chosen !== true) return null;
  const root = parseLocationKey(key)?.root ?? locationOfKey(key)?.root ?? null;
  return root !== null && sameDirectory(active, root) ? null : active;
}

function sameDirectory(a: string, b: string): boolean {
  try {
    return canonicalRoot(a) === canonicalRoot(b);
  } catch {
    return a === b;
  }
}
