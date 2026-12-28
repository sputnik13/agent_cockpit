/**
 * The unified tab strip's identity, order and selection, per project
 * (docs/design/unified-tabs.md "Tab model and strip composition").
 *
 * It holds NO terminal or agent state: a tab key names a terminal tab (a backend
 * plus that backend's tab id and session epoch) or an agent tab (an agent id), and
 * the store keeps only their saved order and which one is active. The strip is a
 * pure derivation ({@link composeStrip}): the saved order filtered to tabs that
 * still exist in their source, then any tab not yet in the order appended.
 *
 * Pruning is never done by a backend's own sync. A key leaves the saved order only
 * through {@link composeStrip}'s `authoritative` lists: a source that is loading,
 * disconnected or in error is reported as not authoritative and its tabs are kept.
 */
import { create } from 'zustand';
import { withoutKey } from '../lib/recordOps';

/** A pending agent tab's id starts with this; its strip key (`agent:pending-…`) is never persisted. */
export const PENDING_AGENT_PREFIX = 'pending-';
const PENDING_KEY_PREFIX = `agent:${PENDING_AGENT_PREFIX}`;
const persistable = (slice: WorkspaceTabsSlice): WorkspaceTabsSlice => ({
  order: slice.order.filter((id) => !id.startsWith(PENDING_KEY_PREFIX)),
  active: slice.active !== null && slice.active.startsWith(PENDING_KEY_PREFIX) ? null : slice.active,
});

/**
 * `mux`: a terminal window of the project's home mux daemon. `host`: a recorded cockpit-mux terminal window on a host other than the project's home; its epoch is
 * the host id and its id the window record's id (`windows/offHomeTabs.ts`).
 */
export type TerminalBackendId = 'mux' | 'host';

export type TabKey =
  | { kind: 'terminal'; backend: TerminalBackendId; epoch: string; id: string }
  | { kind: 'agent'; id: string };

/** A terminal tab's name until the user renames it: never its directory (the tooltip and the folder hint say that). */
export const DEFAULT_TERMINAL_LABEL = 'shell';

/** A stable string for a key; the unit stored in the saved order. */
export function tabKeyId(key: TabKey): string {
  return key.kind === 'agent' ? `agent:${key.id}` : `term:${key.backend}:${key.epoch}:${key.id}`;
}

/** One source's current tabs. `authoritative` is false while it is loading, disconnected or in error. */
export interface TabSourceList {
  keys: readonly TabKey[];
  authoritative: boolean;
  /**
   * Which saved ids this source is responsible for (a key's id names its kind, so a
   * source can own its own namespace). Absent = it could own any id. A saved id gone
   * from every source is dropped once every source that owns it is authoritative, so a
   * source that never loads (a failed registry read) cannot keep another source's
   * stale ids, e.g. old terminal epochs, in the saved order forever.
   */
  owns?: (id: string) => boolean;
  /**
   * The live id that a saved id of this source now names, or null. A backend whose tab ids carry an epoch that changes
   * while the tab itself survives (the cockpit mux: a daemon restart keeps its window ids under a new topology epoch)
   * answers here, so the saved slot is kept for the same tab instead of being dropped and the tab appended at the end.
   */
  rebase?: (savedId: string) => string | null;
}

export interface StripResult {
  /** Keys to render, in order. */
  strip: TabKey[];
  /** Saved order with only the keys proven gone removed (a rebased id is replaced by the id it now names). */
  order: string[];
  /** Saved ids that a source rebased, as `[savedId, liveId]`: their per-tab app state (a name) follows the new id. */
  rebased: Array<[string, string]>;
}

/**
 * Compose the strip. `sources` are every source's list for the project. A saved id
 * missing from all sources is dropped only when every source that could own it is
 * authoritative (a source without `owns` could own anything).
 */
export function composeStrip(saved: readonly string[], sources: readonly TabSourceList[]): StripResult {
  const live = new Map<string, TabKey>();
  for (const src of sources) for (const k of src.keys) live.set(tabKeyId(k), k);
  const provenGone = (id: string): boolean =>
    sources.every((s) => s.authoritative || (s.owns !== undefined && !s.owns(id)));
  const order: string[] = [];
  const seen = new Set<string>();
  const savedIds = new Set(saved);
  const rebased: Array<[string, string]> = [];
  const rebaseOf = (id: string): string | null => {
    for (const src of sources) {
      const moved = src.rebase?.(id) ?? null;
      // Only onto a live tab that no saved slot claims already (then the old id is simply gone).
      if (moved && moved !== id && live.has(moved) && !savedIds.has(moved) && !seen.has(moved)) return moved;
    }
    return null;
  };
  for (const id of saved) {
    if (seen.has(id)) continue;
    if (live.has(id)) {
      order.push(id);
      seen.add(id);
      continue;
    }
    const moved = rebaseOf(id);
    if (moved) {
      order.push(moved);
      seen.add(moved);
      rebased.push([id, moved]);
      continue;
    }
    if (!provenGone(id)) {
      order.push(id);
      seen.add(id);
    }
  }
  const strip: TabKey[] = [];
  for (const id of order) {
    const k = live.get(id);
    if (k) strip.push(k);
  }
  for (const [id, k] of live) {
    if (seen.has(id)) continue;
    order.push(id);
    seen.add(id);
    strip.push(k);
  }
  return { strip, order, rebased };
}

export interface WorkspaceTabsSlice {
  order: string[];
  active: string | null;
}

interface WorkspaceTabsState {
  byProject: Record<string, WorkspaceTabsSlice>;
  /** Persist the composed order (call with {@link composeStrip}'s `order`). */
  setOrder: (projectId: string, order: readonly string[]) => void;
  /** Move `id` so it sits at `toIndex` of the current order. */
  move: (projectId: string, id: string, toIndex: number) => void;
  setActive: (projectId: string, id: string | null) => void;
  /** A tab took over another's identity: `fromId` becomes `toId` in the order and as the active tab. */
  replaceKey: (projectId: string, fromId: string, toId: string) => void;
  /**
   * Load the project's stored slice into the store (a no-op when held). Selectors
   * must not call this during render; call it from an effect.
   */
  ensureLoaded: (projectId: string) => void;
  /** The project was removed. */
  evict: (projectId: string) => void;
}

const EMPTY: WorkspaceTabsSlice = { order: [], active: null };
export const emptyTabsSlice = (): WorkspaceTabsSlice => EMPTY;

const STORAGE_PREFIX = 'agent-cockpit:tabs:';
/** Its own key, never the layout key: a layout save overwrites the whole value and Reset deletes it. */
export const tabsStorageKey = (projectId: string): string => `${STORAGE_PREFIX}${projectId}`;

/** The project's stored slice, read from storage without touching the store. */
export function loadTabsSlice(projectId: string): WorkspaceTabsSlice {
  try {
    const raw = localStorage.getItem(tabsStorageKey(projectId));
    if (!raw) return EMPTY;
    const v = JSON.parse(raw) as Partial<WorkspaceTabsSlice>;
    const order = Array.isArray(v.order) ? v.order.filter((x): x is string => typeof x === 'string') : [];
    return persistable({ order, active: typeof v.active === 'string' ? v.active : null });
  } catch {
    return EMPTY;
  }
}

function save(projectId: string, slice: WorkspaceTabsSlice): void {
  try {
    localStorage.setItem(tabsStorageKey(projectId), JSON.stringify(persistable(slice)));
  } catch {
    /* storage unavailable: the order is session-only */
  }
}

const load = loadTabsSlice;

function sliceOf(byProject: Record<string, WorkspaceTabsSlice>, projectId: string): WorkspaceTabsSlice {
  return byProject[projectId] ?? load(projectId);
}

export const useWorkspaceTabsStore = create<WorkspaceTabsState>((set, get) => ({
  byProject: {},
  setOrder: (projectId, order) => {
    const cur = sliceOf(get().byProject, projectId);
    if (cur.order.length === order.length && cur.order.every((x, i) => x === order[i])) {
      if (!(projectId in get().byProject)) set((s) => ({ byProject: { ...s.byProject, [projectId]: cur } }));
      return;
    }
    const next = { ...cur, order: [...order] };
    save(projectId, next);
    set((s) => ({ byProject: { ...s.byProject, [projectId]: next } }));
  },
  move: (projectId, id, toIndex) => {
    const cur = sliceOf(get().byProject, projectId);
    const from = cur.order.indexOf(id);
    if (from < 0) return;
    const order = cur.order.filter((x) => x !== id);
    order.splice(Math.max(0, Math.min(toIndex, order.length)), 0, id);
    const next = { ...cur, order };
    save(projectId, next);
    set((s) => ({ byProject: { ...s.byProject, [projectId]: next } }));
  },
  setActive: (projectId, id) => {
    const cur = sliceOf(get().byProject, projectId);
    if (cur.active === id) return;
    const next = { ...cur, active: id };
    save(projectId, next);
    set((s) => ({ byProject: { ...s.byProject, [projectId]: next } }));
  },
  replaceKey: (projectId, fromId, toId) => {
    const cur = sliceOf(get().byProject, projectId);
    if (!cur.order.includes(fromId) && cur.active !== fromId) return;
    const next = {
      order: cur.order.map((x) => (x === fromId ? toId : x)),
      active: cur.active === fromId ? toId : cur.active,
    };
    save(projectId, next);
    set((s) => ({ byProject: { ...s.byProject, [projectId]: next } }));
  },
  ensureLoaded: (projectId) => {
    if (projectId in get().byProject) return;
    const loaded = load(projectId);
    set((s) => (projectId in s.byProject ? s : { byProject: { ...s.byProject, [projectId]: loaded } }));
  },
  evict: (projectId) => {
    try {
      localStorage.removeItem(tabsStorageKey(projectId));
    } catch {
      /* ignore */
    }
    set((s) => {
      if (!(projectId in s.byProject)) return s;
      const next = withoutKey(s.byProject, projectId);
      return { byProject: next };
    });
  },
}));
