/**
 * Terminal tabs that run a harness session (the "TUI" view of the two views of one session,
 * docs/design/unified-tabs.md "Hand-offs"). Such a tab is an ordinary terminal tab in the unified
 * strip: it is never shown as a native agent tab and never has a host. This store only remembers, per project and
 * tab id, WHICH session it holds and what to carry back when the user switches to the native view (the native
 * tab's title and its unsent composer draft). It is renderer memory: a reload forgets it, and the cockpit-mux
 * re-learns it from the daemon's stored spec (`terminal.harnessInfo`). Session-per-tab keeps the tmux session and
 * the tab's name across a restart but not this link, so the switch-back affordance is not offered there after one.
 */
import { create } from 'zustand';
import type { HarnessId } from '@shared/agent/types';

export interface HarnessTabLink {
  harness: HarnessId;
  /** The harness session id; null for a brand-new Codex window (nothing records its thread id). */
  sessionId: string | null;
  cwd: string;
  /** The native tab's title, restored when the native view comes back. */
  title: string;
  /** The native composer's unsent draft, held while the TUI shows. */
  draft: string;
}

interface HarnessTabsState {
  byProject: Record<string, Record<string, HarnessTabLink>>;
  set: (projectId: string, tabId: string, link: HarnessTabLink) => void;
  remove: (projectId: string, tabId: string) => void;
  /** Drop links for tabs that are gone (call only with an authoritative terminal list). */
  retain: (projectId: string, liveTabIds: readonly string[]) => void;
  evict: (projectId: string) => void;
}

/**
 * Projects removed from the app: a late write for one (a lookup or a switch that outlived it) must not bring its
 * slice back. Project ids are never reused.
 */
const evicted = new Set<string>();
export const wasEvicted = (projectId: string): boolean => evicted.has(projectId);

export const useHarnessTabsStore = create<HarnessTabsState>((set) => ({
  byProject: {},
  set: (projectId, tabId, link) =>
    set((s) => (evicted.has(projectId) ? s : { byProject: { ...s.byProject, [projectId]: { ...s.byProject[projectId], [tabId]: link } } })),
  remove: (projectId, tabId) =>
    set((s) => {
      const cur = s.byProject[projectId];
      if (!cur || !(tabId in cur)) return s;
      const next = { ...cur };
      delete next[tabId];
      return { byProject: { ...s.byProject, [projectId]: next } };
    }),
  retain: (projectId, liveTabIds) =>
    set((s) => {
      const cur = s.byProject[projectId];
      if (!cur) return s;
      const live = new Set(liveTabIds);
      const kept = Object.fromEntries(Object.entries(cur).filter(([id]) => live.has(id)));
      return Object.keys(kept).length === Object.keys(cur).length ? s : { byProject: { ...s.byProject, [projectId]: kept } };
    }),
  evict: (projectId) =>
    set((s) => {
      evicted.add(projectId);
      if (!(projectId in s.byProject)) return s;
      const next = { ...s.byProject };
      delete next[projectId];
      return { byProject: next };
    }),
}));
