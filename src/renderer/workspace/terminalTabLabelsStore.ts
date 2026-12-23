/**
 * App-side names for terminal tabs whose backend has no window name of its own
 * (cockpit-mux windows and session-per-tab terminals), per project
 * (docs/design/unified-tabs.md "Tab model and strip composition").
 * Control-mode tabs never use this store: their label is the tmux window name.
 *
 * Only the user's renames are stored, keyed by {@link tabKeyId} (which carries
 * the backend's session epoch, so a reused id after an epoch change does not
 * inherit an old name). The default label is derived, never stored.
 * Persisted under its own localStorage key, the same pattern as
 * `workspaceTabsStore`.
 */
import { create } from 'zustand';

export type TabLabels = Readonly<Record<string, string>>;

interface TerminalTabLabelsState {
  byProject: Record<string, TabLabels>;
  /** Set (or, with an empty/blank name, clear) the user's name for a tab. */
  rename: (projectId: string, tabId: string, name: string) => void;
  /** Drop names for tabs that are gone (call only with an authoritative list). */
  retain: (projectId: string, liveTabIds: readonly string[]) => void;
  /** The project was removed. */
  evict: (projectId: string) => void;
}

const EMPTY: TabLabels = Object.freeze({});
const STORAGE_PREFIX = 'agent-cockpit:tab-labels:';
export const tabLabelsStorageKey = (projectId: string): string => `${STORAGE_PREFIX}${projectId}`;

function load(projectId: string): TabLabels {
  try {
    const raw = localStorage.getItem(tabLabelsStorageKey(projectId));
    if (!raw) return EMPTY;
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return EMPTY;
    const out: Record<string, string> = {};
    for (const [k, name] of Object.entries(v as Record<string, unknown>)) {
      if (typeof name === 'string' && name.trim()) out[k] = name;
    }
    return out;
  } catch {
    return EMPTY;
  }
}

function save(projectId: string, labels: TabLabels): void {
  try {
    if (Object.keys(labels).length === 0) localStorage.removeItem(tabLabelsStorageKey(projectId));
    else localStorage.setItem(tabLabelsStorageKey(projectId), JSON.stringify(labels));
  } catch {
    /* storage unavailable: names are session-only */
  }
}

const loadedCache = new Map<string, { raw: string | null; value: TabLabels }>();
function rawOf(projectId: string): string | null {
  try {
    return localStorage.getItem(tabLabelsStorageKey(projectId));
  } catch {
    return null;
  }
}

/** A project's stored names (loaded from storage on first read). */
export function tabLabelsOf(
  s: Pick<TerminalTabLabelsState, 'byProject'>,
  projectId: string,
): TabLabels {
  const held = s.byProject[projectId];
  if (held) return held;
  // Cache the first read so a zustand selector gets a stable reference.
  // Keyed by the raw stored string, so a store reset or external change reloads.
  const raw = rawOf(projectId);
  const hit = loadedCache.get(projectId);
  if (hit && hit.raw === raw) return hit.value;
  const value = load(projectId);
  loadedCache.set(projectId, { raw, value });
  return value;
}

export const useTerminalTabLabelsStore = create<TerminalTabLabelsState>((set, get) => ({
  byProject: {},
  rename: (projectId, tabId, name) => {
    const cur = tabLabelsOf(get(), projectId);
    const trimmed = name.trim();
    if ((cur[tabId] ?? '') === trimmed) return;
    const next: Record<string, string> = { ...cur };
    if (trimmed) next[tabId] = trimmed;
    else delete next[tabId];
    save(projectId, next);
    set((s) => ({ byProject: { ...s.byProject, [projectId]: next } }));
  },
  retain: (projectId, liveTabIds) => {
    const cur = tabLabelsOf(get(), projectId);
    const live = new Set(liveTabIds);
    const stale = Object.keys(cur).filter((id) => !live.has(id));
    if (stale.length === 0) return;
    const next: Record<string, string> = { ...cur };
    for (const id of stale) delete next[id];
    save(projectId, next);
    set((s) => ({ byProject: { ...s.byProject, [projectId]: next } }));
  },
  evict: (projectId) => {
    loadedCache.delete(projectId);
    try {
      localStorage.removeItem(tabLabelsStorageKey(projectId));
    } catch {
      /* ignore */
    }
    set((s) => {
      if (!(projectId in s.byProject)) return s;
      const next = { ...s.byProject };
      delete next[projectId];
      return { byProject: next };
    });
  },
}));
