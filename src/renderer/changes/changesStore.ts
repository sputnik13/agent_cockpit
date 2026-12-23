import { create } from 'zustand';
import type { BranchPoint, Changeset } from '@shared/ipc/channels';
import { logDiagnostic, projectLogScope } from '@renderer/providerClient';
import { locationReads } from '@renderer/locations/reads';
import { memoryProjectOf, readTargetOf, useActiveKey } from '@renderer/workspace/navigationStore';
import { useWorktreeStore } from '@renderer/worktree/worktreeStore';
import { readFocus, writeFocus } from '@renderer/workspace/focusMemory';

/** Diff target for the Changes view. `head` = working tree vs HEAD (default);
 *  `branchPoint` = working tree vs the merge-base with the parent branch. */
export type DiffTarget = 'head' | 'branchPoint';

/**
 * Renderer store for the Changes panel, keyed per LOCATION (`byLocation`, step 4
 * P4.3; see `workspace/navigationStore.ts`). Each shown location owns an isolated
 * slice that stays resident and warm while a connected project shows or is at it,
 * so switching projects renders the selected project's shown location instantly
 * and never bleeds another location's data (FR1–FR3). All IPC lives in
 * actions; load/refresh/clear are orchestrated externally by `panelDataSync`
 * off per-session connection status + watch events — never panel mount.
 *
 * The worktree currently being inspected is owned by `worktreeStore` (the single
 * authoritative owner of `(worktrees, activeWorktree)`); `refresh` reads the
 * active worktree from there. `baseline` is an optional ref/commit passed to
 * `getChangeset` (undefined == provider default, typically HEAD). `selectedPath`
 * tracks the focused file row so the detail/diff streams can react to selection.
 * Every read is addressed by the slice's location (`readTargetOf`), so a
 * backgrounded location's refresh hits its own source. The remembered file
 * selection ('ch-sel') stays per project (`memoryProjectOf`).
 */
export interface ChangesSlice {
  baseline: string | undefined;
  changeset: Changeset | null;
  loading: boolean;
  selectedPath: string | null;
  /** The selected diff target (default: 'head'). */
  target: DiffTarget;
  /**
   * The resolved branch-point from the last refresh when target === branchPoint.
   * null = no parent resolvable (orphan, no upstream + no remote default).
   * undefined = not yet resolved / not in branchPoint mode.
   */
  branchPoint: BranchPoint | null | undefined;
  /**
   * Why the changeset for the current selection could not be read (e.g. an agent tab's directory that is
   * not a git repository), shown only while there is no changeset to keep. Null after a successful read
   * and when the selection changes.
   */
  error: string | null;
}

function emptySlice(): ChangesSlice {
  return {
    baseline: undefined,
    changeset: null,
    loading: false,
    selectedPath: null,
    target: 'head',
    branchPoint: undefined,
    error: null,
  };
}

interface ChangesState {
  byLocation: Record<string, ChangesSlice>;

  refresh: (key: string) => Promise<void>;
  select: (key: string, path: string) => void;
  /** Set the diff target and trigger a refresh. */
  setTarget: (key: string, target: DiffTarget) => Promise<void>;
  /** Reset a project's slice to the disconnected (empty) state, keeping the key
   *  so its panel shows an explicit disconnected affordance (FR4). */
  clearForDisconnect: (key: string) => void;
  /** Delete a project's slice entirely (the project was removed) (FR7). */
  evict: (key: string) => void;
}

/**
 * Refresh scheduling is deliberately kept outside the Zustand state: it is
 * transient control flow, not panel data. Each project gets one active drain
 * plus one coalesced follow-up request, so a watch burst cannot create a queue
 * of full provider reads.
 */
interface RefreshCoordinator {
  lifecycle: number;
  requestGeneration: number;
  pending: boolean;
  drain: Promise<void> | null;
}

interface RefreshRun {
  lifecycle: number;
  requestGeneration: number;
  activeWorktree: string | null;
  target: DiffTarget;
}

/** The reason text of a failed read, without the IPC wrapper. */
function readError(e: unknown): string {
  return (e instanceof Error ? e.message : String(e))
    .replace(/^Error invoking remote method '[^']*':\s*/, '')
    .replace(/^Error:\s*/, '')
    .trim();
}

export const useChangesStore = create<ChangesState>((set, get) => {
  const refreshCoordinators = new Map<string, RefreshCoordinator>();

  const coordinatorFor = (key: string): RefreshCoordinator => {
    const existing = refreshCoordinators.get(key);
    if (existing) return existing;
    const coordinator: RefreshCoordinator = {
      lifecycle: 0,
      requestGeneration: 0,
      pending: false,
      drain: null,
    };
    refreshCoordinators.set(key, coordinator);
    return coordinator;
  };

  /** Patch a single project's slice immutably; absent slices start empty. */
  const patch = (key: string, p: Partial<ChangesSlice>): void =>
    set((s) => ({
      byLocation: {
        ...s.byLocation,
        [key]: { ...(s.byLocation[key] ?? emptySlice()), ...p },
      },
    }));

  const invalidateRefresh = (key: string): void => {
    const coordinator = coordinatorFor(key);
    coordinator.lifecycle += 1;
    coordinator.requestGeneration += 1;
    // A request made before the lifecycle transition must not cause a rerun
    // after disconnect/eviction. A later refresh can still join the active
    // drain and will execute against this new lifecycle.
    coordinator.pending = false;
  };

  const isCurrentRun = (
    key: string,
    coordinator: RefreshCoordinator,
    run: RefreshRun,
  ): boolean =>
    coordinator.lifecycle === run.lifecycle &&
    coordinator.requestGeneration === run.requestGeneration &&
    (useWorktreeStore.getState().byLocation[key]?.activeWorktree ?? null) === run.activeWorktree &&
    (get().byLocation[key]?.target ?? 'head') === run.target;

  const runRefresh = async (
    key: string,
    coordinator: RefreshCoordinator,
  ): Promise<RefreshRun> => {
    // The active worktree is owned by `worktreeStore` (single owner of
    // `(worktrees, activeWorktree)`); read the current selection from there.
    const activeWorktree =
      useWorktreeStore.getState().byLocation[key]?.activeWorktree ?? null;
    const slice = get().byLocation[key];
    const target: DiffTarget = slice?.target ?? 'head';
    const run: RefreshRun = {
      lifecycle: coordinator.lifecycle,
      requestGeneration: coordinator.requestGeneration,
      activeWorktree,
      target,
    };
    const isCurrent = (): boolean => isCurrentRun(key, coordinator, run);

    const source = readTargetOf(key);
    if (activeWorktree === null || source === null) {
      if (isCurrent()) patch(key, { changeset: null });
      return run;
    }

    // If the last changeset belonged to a DIFFERENT worktree, the selection
    // just changed (picker / cwd-follow): drop the stale changeset + selection
    // so the panel shows a spinner instead of another worktree's files. A
    // same-worktree refresh (a watch event) keeps last-good — no flicker.
    if (slice?.changeset && slice.changeset.worktree !== activeWorktree && isCurrent()) {
      patch(key, { changeset: null, selectedPath: null, error: null });
    }
    if (isCurrent()) patch(key, { loading: true });

    try {
      // Re-resolve the branch-point on every refresh so it tracks new commits.
      let baseline: string | undefined;
      let branchPoint: BranchPoint | null | undefined = get().byLocation[key]?.branchPoint;
      if (target === 'branchPoint') {
        const resolved = await locationReads.resolveBranchPoint(source, activeWorktree);
        if (!isCurrent()) return run;
        branchPoint = resolved;
        baseline = resolved?.mergeBase;
        patch(key, { branchPoint });
      } else {
        // HEAD mode: clear any stale branch-point and use the provider default.
        baseline = undefined;
        branchPoint = undefined;
      }

      const changeset = await locationReads.getChangeset(source, activeWorktree, baseline);
      if (!isCurrent()) return run;
      patch(key, { changeset, baseline, branchPoint, error: null });
      // Restore the per-project selected file, but only when nothing is
      // selected yet (don't clobber an active selection) and it still exists.
      if (get().byLocation[key]?.selectedPath == null) {
        const saved = readFocus('ch-sel', memoryProjectOf(key));
        if (saved && changeset.files.some((f) => f.newPath === saved) && isCurrent()) {
          patch(key, { selectedPath: saved });
        }
      }
    } catch (e) {
      if (!isCurrent()) return run;
      // Keep last-good changeset on transient errors. The drain owns clearing
      // loading so it remains true while a coalesced trailing run is pending.
      // With nothing to keep (a selection that cannot be read at all), say why.
      const prev = get().byLocation[key];
      if (prev?.changeset == null) {
        const reason = readError(e);
        // The panel offers "Show in Logs" for this error: write it once per distinct reason. A folder that is not
        // a git repository is shown as an empty state, not an error.
        if (prev?.error !== reason && !/not a git repository/i.test(reason)) {
          logDiagnostic('error', 'changes', `Could not read changes: ${reason}`, {
            event: 'changes.read.failed',
            scope: projectLogScope(memoryProjectOf(key)),
          });
        }
        patch(key, { error: reason });
      }
    }
    return run;
  };

  const drainRefreshes = async (
    key: string,
    coordinator: RefreshCoordinator,
    drain: Promise<void>,
    resolveDrain: () => void,
  ): Promise<void> => {
    while (true) {
      coordinator.pending = false;
      const completedRun = await runRefresh(key, coordinator);
      if (coordinator.pending) continue;

      // Clear ownership before either notifying loading=false subscribers or
      // resolving callers. A refresh queued in a later microtask therefore
      // starts a new drain instead of attaching to one that has already ended.
      // Identity prevents an old drain's finalizer from clearing a replacement.
      if (coordinator.drain !== drain) return;
      coordinator.drain = null;
      resolveDrain();

      // Never let a stale run's finalizer mutate newer target/worktree/lifecycle
      // state. Evicted slices are intentionally not recreated.
      if (get().byLocation[key] && isCurrentRun(key, coordinator, completedRun)) {
        patch(key, { loading: false });
      }
      return;
    }
  };

  const scheduleRefresh = (key: string): Promise<void> => {
    const coordinator = coordinatorFor(key);
    coordinator.requestGeneration += 1;
    if (coordinator.drain) {
      coordinator.pending = true;
      return coordinator.drain;
    }

    // An idle project with no active worktree has no provider pipeline to
    // coordinate; preserve the existing no-op behavior.
    if (useWorktreeStore.getState().byLocation[key]?.activeWorktree == null) {
      patch(key, { changeset: null, loading: false });
      return Promise.resolve();
    }

    let resolveDrain!: () => void;
    const drain = new Promise<void>((resolve) => {
      resolveDrain = resolve;
    });
    coordinator.drain = drain;
    void drainRefreshes(key, coordinator, drain, resolveDrain);
    return drain;
  };

  return {
    byLocation: {},

    refresh: scheduleRefresh,

    select: (key, path) => {
      writeFocus('ch-sel', memoryProjectOf(key), path);
      patch(key, { selectedPath: path });
    },

    setTarget: async (key, target) => {
      patch(key, { target, changeset: null, selectedPath: null });
      await get().refresh(key);
    },

    clearForDisconnect: (key) => {
      invalidateRefresh(key);
      set((s) => ({ byLocation: { ...s.byLocation, [key]: emptySlice() } }));
    },

    evict: (key) => {
      invalidateRefresh(key);
      set((s) => {
        if (!(key in s.byLocation)) return s;
        const next = { ...s.byLocation };
        delete next[key];
        return { byLocation: next };
      });
    },
  };
});

/** The Changes slice of the location the active project's panels show (empty when none/cold), a pure derivation
 *  of the navigation value and `byLocation` — never another location's data. */
export function useActiveChanges(): ChangesSlice {
  const key = useActiveKey();
  return useChangesStore((s) => (key ? s.byLocation[key] : undefined) ?? EMPTY_SLICE);
}

const EMPTY_SLICE: ChangesSlice = emptySlice();
