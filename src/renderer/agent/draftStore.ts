/**
 * Composer drafts, held in a store keyed by `(projectId, agentId)` instead of the pane's own
 * state (docs/design/unified-tabs.md "Attention, jump and notification"): a draft survives a tab
 * switch or an unmount, and a hand-off (a terminal selection, a command) can write to the
 * composer of a tab that is not showing. Cleared when the message is sent, when the tab is
 * closed (`harnessStore.removeTab`) and when the project is removed. A disconnect keeps
 * drafts: the registry restores the same tabs on reconnect and unsent text should survive it.
 */
import { create } from 'zustand';

interface DraftState {
  /** `${projectId} ${agentId}` -> unsent text; absent when empty. */
  byKey: Record<string, string>;
  set: (projectId: string, agentId: string, text: string) => void;
  /** Add text after what is there (separated by a blank line when the draft is not empty). */
  append: (projectId: string, agentId: string, text: string) => void;
  clear: (projectId: string, agentId: string) => void;
  /** Move a draft to another tab id (a pending tab's draft follows it to the session it becomes). */
  move: (projectId: string, fromAgentId: string, toAgentId: string) => void;
  clearProject: (projectId: string) => void;
}

export const draftKey = (projectId: string, agentId: string): string => `${projectId} ${agentId}`;

export const useDraftStore = create<DraftState>((set) => ({
  byKey: {},
  set: (projectId, agentId, text) =>
    set((s) => {
      const key = draftKey(projectId, agentId);
      if (text === '') {
        if (!(key in s.byKey)) return s;
        const next = { ...s.byKey };
        delete next[key];
        return { byKey: next };
      }
      return s.byKey[key] === text ? s : { byKey: { ...s.byKey, [key]: text } };
    }),
  append: (projectId, agentId, text) =>
    set((s) => {
      if (text === '') return s;
      const key = draftKey(projectId, agentId);
      const cur = s.byKey[key] ?? '';
      return { byKey: { ...s.byKey, [key]: cur === '' ? text : `${cur}\n\n${text}` } };
    }),
  clear: (projectId, agentId) =>
    set((s) => {
      const key = draftKey(projectId, agentId);
      if (!(key in s.byKey)) return s;
      const next = { ...s.byKey };
      delete next[key];
      return { byKey: next };
    }),
  move: (projectId, fromAgentId, toAgentId) =>
    set((s) => {
      const from = draftKey(projectId, fromAgentId);
      const text = s.byKey[from];
      if (text === undefined || fromAgentId === toAgentId) return s;
      const to = draftKey(projectId, toAgentId);
      const next = { ...s.byKey };
      delete next[from];
      next[to] = next[to] ? `${next[to]}\n\n${text}` : text;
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

/** The draft of one session ('' when none). */
export const selectDraft = (projectId: string, agentId: string) => (s: DraftState): string =>
  s.byKey[draftKey(projectId, agentId)] ?? '';
