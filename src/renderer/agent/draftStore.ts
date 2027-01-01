/**
 * Composer drafts, held in a store keyed by `(projectId, agentId)` instead of the pane's own
 * state (docs/design/unified-tabs.md "Attention, jump and notification"): a draft survives a tab
 * switch or an unmount, and a hand-off (a terminal selection, a command) can write to the
 * composer of a tab that is not showing. Cleared when the message is sent, when the tab is
 * closed (`harnessStore.removeTab`) and when the project is removed. A disconnect keeps
 * drafts: the registry restores the same tabs on reconnect and unsent text should survive it.
 *
 * Beside each draft, the message box's recall position (docs/design/ui-pane-keybindings.md "History"): when Up or an
 * accepted search put a sent message in the box, the user's own draft is set aside here, so it survives an unmount (a
 * project switch) as the draft does and Down brings it back. It lives only while the box holds that message unedited:
 * any other text written to the draft (typing, a send's clear, a tab close, the project's removal) ends it, so a
 * set-aside draft can never come back over newer text. A hand-off appended while the box holds an unedited recall is
 * appended to the user's own draft, not to the recalled message.
 */
import { create } from 'zustand';
import { withoutKey, withoutPrefix } from '../lib/recordOps';
import { NOT_BROWSING, isUneditedRecall, type Browse } from './composerKeys/history';

interface DraftState {
  /** `${projectId} ${agentId}` -> unsent text; absent when empty. */
  byKey: Record<string, string>;
  /** `${projectId} ${agentId}` -> the recall position (the set-aside draft); absent when not browsing. */
  browseByKey: Record<string, Browse>;
  /** Record the recall position of a box (NOT_BROWSING ends it). Kept only while the draft is `browse.shown`. */
  setBrowse: (projectId: string, agentId: string, browse: Browse) => void;
  set: (projectId: string, agentId: string, text: string) => void;
  /** Add text after what is there (separated by a blank line when the draft is not empty). */
  append: (projectId: string, agentId: string, text: string) => void;
  clear: (projectId: string, agentId: string) => void;
  /** Move a draft to another tab id (a pending tab's draft follows it to the session it becomes). */
  move: (projectId: string, fromAgentId: string, toAgentId: string) => void;
  clearProject: (projectId: string) => void;
}

export const draftKey = (projectId: string, agentId: string): string => `${projectId} ${agentId}`;

/** The recall position of `key` that still holds for `text`, or none. */
function keptBrowse(browse: Record<string, Browse>, key: string, text: string): Record<string, Browse> {
  const b = browse[key];
  return b === undefined || isUneditedRecall(b, text) ? browse : withoutKey(browse, key);
}

export const useDraftStore = create<DraftState>((set) => ({
  byKey: {},
  browseByKey: {},
  setBrowse: (projectId, agentId, browse) =>
    set((s) => {
      const key = draftKey(projectId, agentId);
      if (browse.index < 0) {
        const next = withoutKey(s.browseByKey, key);
        return next === s.browseByKey ? s : { browseByKey: next };
      }
      return { browseByKey: { ...s.browseByKey, [key]: browse } };
    }),
  set: (projectId, agentId, text) =>
    set((s) => {
      const key = draftKey(projectId, agentId);
      const browseByKey = keptBrowse(s.browseByKey, key, text);
      if (text === '') {
        if (!(key in s.byKey)) return browseByKey === s.browseByKey ? s : { browseByKey };
        const next = withoutKey(s.byKey, key);
        return { byKey: next, browseByKey };
      }
      if (s.byKey[key] === text && browseByKey === s.browseByKey) return s;
      return { byKey: { ...s.byKey, [key]: text }, browseByKey };
    }),
  append: (projectId, agentId, text) =>
    set((s) => {
      if (text === '') return s;
      const key = draftKey(projectId, agentId);
      const shown = s.byKey[key] ?? '';
      const b = s.browseByKey[key];
      // An unedited recall is not the user's text: the hand-off goes after their own draft.
      const cur = b !== undefined && isUneditedRecall(b, shown) ? b.saved : shown;
      return {
        byKey: { ...s.byKey, [key]: cur === '' ? text : `${cur}\n\n${text}` },
        browseByKey: withoutKey(s.browseByKey, key),
      };
    }),
  clear: (projectId, agentId) =>
    set((s) => {
      const key = draftKey(projectId, agentId);
      if (!(key in s.byKey) && !(key in s.browseByKey)) return s;
      return { byKey: withoutKey(s.byKey, key), browseByKey: withoutKey(s.browseByKey, key) };
    }),
  move: (projectId, fromAgentId, toAgentId) =>
    set((s) => {
      const from = draftKey(projectId, fromAgentId);
      const text = s.byKey[from];
      if (text === undefined || fromAgentId === toAgentId) return s;
      const to = draftKey(projectId, toAgentId);
      const next = { ...withoutKey(s.byKey, from) };
      const browse = s.browseByKey[from];
      let browseByKey = withoutKey(withoutKey(s.browseByKey, from), to);
      // The recall position follows only onto a tab with no draft of its own (the text arrives unchanged).
      if (browse !== undefined && !next[to]) browseByKey = { ...browseByKey, [to]: browse };
      next[to] = next[to] ? `${next[to]}\n\n${text}` : text;
      return { byKey: next, browseByKey };
    }),
  clearProject: (projectId) =>
    set((s) => {
      const prefix = `${projectId} `;
      const next = withoutPrefix(s.byKey, prefix);
      const browseByKey = withoutPrefix(s.browseByKey, prefix);
      return next === s.byKey && browseByKey === s.browseByKey ? s : { byKey: next, browseByKey };
    }),
}));

/** The recall position of one box (NOT_BROWSING when none). */
export const selectBrowse = (projectId: string, agentId: string) => (s: DraftState): Browse =>
  s.browseByKey[draftKey(projectId, agentId)] ?? NOT_BROWSING;

/**
 * The user's own draft of one session: the set-aside draft while the box holds an unedited recalled message, else the
 * draft. What a view switch carries to the session's other view.
 */
export function ownDraftOf(projectId: string, agentId: string): string {
  const s = useDraftStore.getState();
  const key = draftKey(projectId, agentId);
  const shown = s.byKey[key] ?? '';
  const b = s.browseByKey[key];
  return b !== undefined && isUneditedRecall(b, shown) ? b.saved : shown;
}

/** The draft of one session ('' when none). */
export const selectDraft = (projectId: string, agentId: string) => (s: DraftState): string =>
  s.byKey[draftKey(projectId, agentId)] ?? '';
