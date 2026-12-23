/**
 * The Run panel's memory per project (docs/design/ui-ux-revamp.md, "Run and Notes"):
 *
 * - **Recent commands**: the last {@link MAX_RECENT_COMMANDS} distinct commands run, newest first, saved in
 *   renderer storage under `agent-cockpit:run-recent:<projectId>` (a JSON array of strings). New and separate from
 *   the project's saved run command (`run_command` in the app database), which is unchanged; an older build never
 *   reads this key.
 * - **Activity**: when Run and Stop were last pressed, in memory only. Run types the command into a shell, and no
 *   backend reports when a command ends or its exit code, so the panel states only what it did and when.
 */
import { create } from 'zustand';

export const MAX_RECENT_COMMANDS = 10;
const STORAGE_PREFIX = 'agent-cockpit:run-recent:';

export const recentStorageKey = (projectId: string): string => `${STORAGE_PREFIX}${projectId}`;

export interface RunActivity {
  /** The command Run last sent. */
  command: string;
  /** When Run sent it (ms since the epoch). */
  ranAt: number;
  /** When Stop (Ctrl-C) was last sent after that run, if it was. */
  stoppedAt: number | null;
}

interface RunHistoryState {
  recent: Record<string, string[]>;
  activity: Record<string, RunActivity>;
  /** Record a run: the command moves to the front of the recent list and becomes the activity. */
  recordRun: (projectId: string, command: string, now?: number) => void;
  /** Record that Stop was sent (only meaningful after a run). */
  recordStop: (projectId: string, now?: number) => void;
  /** Read a project's saved recent list into the store, once (the Run panel calls it when it shows a project). */
  ensureRecent: (projectId: string) => void;
  clearRecent: (projectId: string) => void;
  /** Forget everything about a removed project, including its saved recent list. */
  evict: (projectId: string) => void;
}

/** Read a project's saved recent list; anything that is not a list of non-empty strings reads as empty. */
export function loadRecent(projectId: string): string[] {
  try {
    const raw = localStorage.getItem(recentStorageKey(projectId));
    if (!raw) return [];
    const v: unknown = JSON.parse(raw);
    if (!Array.isArray(v)) return [];
    return v.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).slice(0, MAX_RECENT_COMMANDS);
  } catch {
    return [];
  }
}

function saveRecent(projectId: string, list: string[]): void {
  try {
    if (list.length === 0) localStorage.removeItem(recentStorageKey(projectId));
    else localStorage.setItem(recentStorageKey(projectId), JSON.stringify(list));
  } catch {
    /* storage unavailable: the list lasts until the window closes */
  }
}

/** The recent list with `command` at the front, without duplicates, capped. */
export function pushRecent(list: readonly string[], command: string): string[] {
  return [command, ...list.filter((c) => c !== command)].slice(0, MAX_RECENT_COMMANDS);
}

const EMPTY: string[] = [];

export const useRunHistoryStore = create<RunHistoryState>((set, get) => ({
  recent: {},
  activity: {},
  recordRun: (projectId, command, now = Date.now()) => {
    const list = pushRecent(get().recent[projectId] ?? loadRecent(projectId), command);
    saveRecent(projectId, list);
    set((s) => ({
      recent: { ...s.recent, [projectId]: list },
      activity: { ...s.activity, [projectId]: { command, ranAt: now, stoppedAt: null } },
    }));
  },
  recordStop: (projectId, now = Date.now()) => {
    const a = get().activity[projectId];
    if (!a) return;
    set((s) => ({ activity: { ...s.activity, [projectId]: { ...a, stoppedAt: now } } }));
  },
  ensureRecent: (projectId) => {
    if (get().recent[projectId]) return;
    const list = loadRecent(projectId);
    set((s) => ({ recent: { ...s.recent, [projectId]: list } }));
  },
  clearRecent: (projectId) => {
    saveRecent(projectId, []);
    set((s) => ({ recent: { ...s.recent, [projectId]: [] } }));
  },
  evict: (projectId) => {
    saveRecent(projectId, []);
    set((s) => {
      const recent = { ...s.recent };
      const activity = { ...s.activity };
      delete recent[projectId];
      delete activity[projectId];
      return { recent, activity };
    });
  },
}));

/** A project's recent commands, once {@link RunHistoryState.ensureRecent} read them (empty before). */
export function selectRecent(projectId: string | null): (s: RunHistoryState) => string[] {
  return (s) => (projectId ? (s.recent[projectId] ?? EMPTY) : EMPTY);
}
