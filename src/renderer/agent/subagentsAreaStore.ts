/**
 * What the reader did with a session's Subagents area: open or closed, the subagent selected, whether
 * the Finished section is unfolded, and which failures were already looked at. Held in a store keyed by
 * `(projectId, agentId)` like the composer draft, so it survives a tab switch and an unmount; never
 * persisted, sent to main or written to a harness. The subagents themselves are derived from the
 * session view (`selectSubagents`), never stored here. Dropped when the tab is closed
 * (`harnessStore.removeTab`) and when the project is removed. See docs/design/ui-subagents-area.md
 * "State Ownership".
 */
import { create } from 'zustand';

/** The same key the composer draft uses. */
const agentSlotKey = (projectId: string, agentId: string): string => `${projectId} ${agentId}`;

export interface SubagentsAreaState {
  open: boolean;
  /** The subagent whose detail shows; null is the list. One that is gone from the view falls back to the list. */
  selected: string | null;
  finishedOpen: boolean;
  /** Failed subagents the reader has had on screen. */
  seenFailed: readonly string[];
}

const CLOSED: SubagentsAreaState = { open: false, selected: null, finishedOpen: false, seenFailed: [] };

interface AreaStore {
  byKey: Record<string, SubagentsAreaState>;
  patch: (projectId: string, agentId: string, patch: Partial<SubagentsAreaState>) => void;
  /** Open or close; either way the failures on screen now count as looked at. */
  setOpen: (projectId: string, agentId: string, open: boolean, failed: readonly string[]) => void;
  clear: (projectId: string, agentId: string) => void;
  clearProject: (projectId: string) => void;
}

export const useSubagentsAreaStore = create<AreaStore>((set) => ({
  byKey: {},
  patch: (projectId, agentId, patch) =>
    set((s) => {
      const key = agentSlotKey(projectId, agentId);
      return { byKey: { ...s.byKey, [key]: { ...(s.byKey[key] ?? CLOSED), ...patch } } };
    }),
  setOpen: (projectId, agentId, open, failed) =>
    set((s) => {
      const key = agentSlotKey(projectId, agentId);
      const cur = s.byKey[key] ?? CLOSED;
      const seenFailed = failed.every((id) => cur.seenFailed.includes(id)) ? cur.seenFailed : [...new Set([...cur.seenFailed, ...failed])];
      return { byKey: { ...s.byKey, [key]: { ...cur, open, seenFailed } } };
    }),
  clear: (projectId, agentId) =>
    set((s) => {
      const key = agentSlotKey(projectId, agentId);
      if (!(key in s.byKey)) return s;
      const next = { ...s.byKey };
      delete next[key];
      return { byKey: next };
    }),
  clearProject: (projectId) =>
    set((s) => {
      const prefix = `${projectId} `;
      const keys = Object.keys(s.byKey).filter((k) => k.startsWith(prefix));
      if (keys.length === 0) return s;
      const next = { ...s.byKey };
      for (const k of keys) delete next[k];
      return { byKey: next };
    }),
}));

/** One session's area state (closed, on the list, when the reader has not touched it). */
export const selectSubagentsArea =
  (projectId: string, agentId: string) =>
  (s: AreaStore): SubagentsAreaState =>
    s.byKey[agentSlotKey(projectId, agentId)] ?? CLOSED;
