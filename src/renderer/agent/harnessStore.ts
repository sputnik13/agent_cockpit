/**
 * The harness tabs: per project, an ordered list of harness
 * sessions (one tab each, keyed by agent id) and the active one. It is its own
 * store, outside `tmuxStore`, so nothing about terminal windows (`syncFromTmux`'s
 * pruning, a backend switch, a terminal teardown) can ever touch a harness tab.
 *
 * Tabs come from three places only: the launcher (a new session), the registry on
 * a project's `connected` edge ({@link restoreHarnessTabs}, one tab per session
 * main lists: running, ended, or remembered and not running), and closing a tab
 * (which ends its session first). `panelDataSync` clears a project's tabs on its
 * disconnect edge and evicts them when the project is removed; the hosts keep
 * running either way. Which sessions a project has is main's memory, not this
 * store's: a tab whose session host ended while the project was away is listed
 * again by main on the next connect (docs/design/unified-tabs.md "Remembered sessions").
 * Main records each agent tab as a window (`agentWindowsStore`): a record this
 * slice does not have makes it list again (a fourth source, the same listing).
 *
 * See docs/proposals/_active_harness-panels.md "Placement and tabs".
 */
import { create } from 'zustand';
import type { AgentHostInfo, HarnessId } from '@shared/agent/types';
import type { AgentPanePlace } from '@shared/agent/panes';
import { agentCockpit, useSessionStore } from '../providerClient';
import { useDraftStore } from './draftStore';
import { useSubagentsAreaStore } from './subagentsAreaStore';
import { refreshAgentWindows, useAgentWindowsStore, watchAgentWindows } from './agentWindowsStore';

/**
 * A tab opened before any session host exists (docs/design/unified-tabs.md
 * "Launch and consent"): it asks "Start this session?" for a directory without recorded
 * consent. NO host runs and no harness is spawned while a tab is pending. It lives only
 * in this renderer store (never in the registry), so a restart drops it.
 */
export interface PendingAgent {
  /** The directory the session would run in (as chosen; main resolves its real path). */
  cwd: string;
  /** checking: asking main for the record; asking: waiting for Start; starting: the host is being started. */
  phase: 'checking' | 'asking' | 'starting' | 'error';
  error?: string;
  /** Cockpit mux only: the started session takes a split of this daemon pane instead of a new window. */
  place?: AgentPanePlace;
}

/** Agent ids of pending tabs start with this; no real host id does. */
export { PENDING_AGENT_PREFIX } from '../workspace/workspaceTabsStore';

export interface HarnessTab {
  agentId: string;
  /** The directory the session runs in, when known (the host's root). */
  cwd?: string;
  /** Present while the tab has no host yet. */
  pending?: PendingAgent;
  /** What the tab is called before the harness names the session. */
  title: string;
  harness: HarnessId | null;
  /** The harness's session id when the registry reported one. */
  sessionId: string | null;
}

export interface HarnessProjectSlice {
  tabs: HarnessTab[];
  active: string | null;
  /**
   * The registry's hosts have been read since the last clear (true after
   * {@link restoreHarnessTabs} settles, including an empty list). Until then the
   * tab list is not authoritative: it may be missing sessions main still holds.
   */
  loaded: boolean;
}

interface HarnessState {
  byProject: Record<string, HarnessProjectSlice>;
  /**
   * Projects whose registry listing failed since the last clear. Only the empty start state
   * reads it (a failed read must not hide that state forever); it never makes a slice `loaded`,
   * so nothing prunes or treats the tab list as authoritative because of it.
   */
  listFailed: Record<string, true>;
  markListFailed: (projectId: string) => void;
  /** Append a tab (once per agent id); `activate` makes it the active tab. */
  addTab: (projectId: string, tab: HarnessTab, activate: boolean) => void;
  setActive: (projectId: string, agentId: string) => void;
  /** Update a pending tab's state (no-op for any other tab). */
  patchPending: (projectId: string, agentId: string, patch: Partial<PendingAgent>) => void;
  /** Replace a tab in place (same position, same active status) with the one that took over. */
  replaceTab: (projectId: string, oldAgentId: string, tab: HarnessTab) => void;
  removeTab: (projectId: string, agentId: string) => void;
  /**
   * Merge the registry's hosts: one tab per host, existing tabs keep their place
   * and their title, new ones are appended in the registry's order. Never
   * activates a tab unless the project had none active.
   */
  restore: (projectId: string, hosts: readonly AgentHostInfo[]) => void;
  /** Disconnect edge: forget the project's tabs; its hosts keep running. */
  clearForDisconnect: (projectId: string) => void;
  /** The project was removed. */
  evict: (projectId: string) => void;
}

const EMPTY: HarnessProjectSlice = { tabs: [], active: null, loaded: false };

export const emptyHarnessSlice = (): HarnessProjectSlice => EMPTY;

function without(byProject: Record<string, HarnessProjectSlice>, projectId: string): Record<string, HarnessProjectSlice> {
  if (!(projectId in byProject)) return byProject;
  const next = { ...byProject };
  delete next[projectId];
  return next;
}

function withoutFlag(flags: Record<string, true>, projectId: string): Record<string, true> {
  if (!(projectId in flags)) return flags;
  const next = { ...flags };
  delete next[projectId];
  return next;
}

export const useHarnessStore = create<HarnessState>((set) => ({
  byProject: {},
  listFailed: {},
  markListFailed: (projectId) =>
    set((s) => (s.listFailed[projectId] ? s : { listFailed: { ...s.listFailed, [projectId]: true } })),
  addTab: (projectId, tab, activate) =>
    set((s) => {
      const cur = s.byProject[projectId] ?? EMPTY;
      const exists = cur.tabs.some((t) => t.agentId === tab.agentId);
      const tabs = exists ? cur.tabs : [...cur.tabs, tab];
      const active = activate || cur.active === null ? tab.agentId : cur.active;
      return { byProject: { ...s.byProject, [projectId]: { tabs, active, loaded: cur.loaded } } };
    }),
  setActive: (projectId, agentId) =>
    set((s) => {
      const cur = s.byProject[projectId];
      if (!cur || cur.active === agentId || !cur.tabs.some((t) => t.agentId === agentId)) return s;
      return { byProject: { ...s.byProject, [projectId]: { ...cur, active: agentId } } };
    }),
  patchPending: (projectId, agentId, patch) =>
    set((s) => {
      const cur = s.byProject[projectId];
      const at = cur ? cur.tabs.findIndex((t) => t.agentId === agentId && t.pending) : -1;
      if (!cur || at < 0) return s;
      const tabs = cur.tabs.map((t, i) => (i === at ? { ...t, pending: { ...t.pending!, ...patch } } : t));
      return { byProject: { ...s.byProject, [projectId]: { ...cur, tabs } } };
    }),
  replaceTab: (projectId, oldAgentId, tab) =>
    set((s) => {
      const cur = s.byProject[projectId];
      const at = cur ? cur.tabs.findIndex((t) => t.agentId === oldAgentId) : -1;
      if (!cur || at < 0) return s;
      // restoreHarnessTabs may already have added the same host: keep one tab, at the pending one's place.
      const tabs = cur.tabs.flatMap((t, i) => (i === at ? [tab] : t.agentId === tab.agentId ? [] : [t]));
      const active = cur.active === oldAgentId ? tab.agentId : cur.active;
      return { byProject: { ...s.byProject, [projectId]: { ...cur, tabs, active } } };
    }),
  removeTab: (projectId, agentId) =>
    set((s) => {
      const cur = s.byProject[projectId];
      const at = cur ? cur.tabs.findIndex((t) => t.agentId === agentId) : -1;
      if (!cur || at < 0) return s;
      const tabs = cur.tabs.filter((t) => t.agentId !== agentId);
      // The tab is closed: its unsent draft goes with it.
      useDraftStore.getState().clear(projectId, agentId);
      useSubagentsAreaStore.getState().clear(projectId, agentId);
      // The neighbour takes over, as closing a browser tab does.
      const active = cur.active === agentId ? (tabs[Math.min(at, tabs.length - 1)]?.agentId ?? null) : cur.active;
      return { byProject: { ...s.byProject, [projectId]: { tabs, active, loaded: cur.loaded } } };
    }),
  restore: (projectId, hosts) =>
    set((s) => {
      const cur = s.byProject[projectId] ?? EMPTY;
      const known = new Set(cur.tabs.map((t) => t.agentId));
      const added = hosts
        .filter((h) => !known.has(h.agentId))
        .map<HarnessTab>((h) => ({
          agentId: h.agentId,
          title: h.title ?? 'Agent',
          cwd: h.root,
          harness: h.harness,
          sessionId: h.sessionId,
        }));
      const failedRest = withoutFlag(s.listFailed, projectId);
      if (added.length === 0 && cur.loaded && projectId in s.byProject) {
        return failedRest === s.listFailed ? s : { listFailed: failedRest };
      }
      const tabs = [...cur.tabs, ...added];
      return {
        listFailed: failedRest,
        byProject: { ...s.byProject, [projectId]: { tabs, active: cur.active ?? tabs[0]?.agentId ?? null, loaded: true } },
      };
    }),
  clearForDisconnect: (projectId) =>
    set((s) => ({ byProject: without(s.byProject, projectId), listFailed: withoutFlag(s.listFailed, projectId) })),
  evict: (projectId) => {
    useDraftStore.getState().clearProject(projectId);
    useSubagentsAreaStore.getState().clearProject(projectId);
    useAgentWindowsStore.getState().evict(projectId);
    set((s) => ({ byProject: without(s.byProject, projectId), listFailed: withoutFlag(s.listFailed, projectId) }));
  },
}));

/**
 * Reopen one tab per session of the project that main lists, so Restart stays
 * available. Main answers only after it started again the remembered sessions
 * whose host was gone, so they are listed running; one it could not start is
 * listed too (not running, its tab says why). Never activates a tab. A failed listing
 * (a remote project, a race with a disconnect) changes no tab and leaves the
 * slice not `loaded` (it only records `listFailed`, for the empty start state).
 */
export async function restoreHarnessTabs(projectId: string): Promise<void> {
  watchAgentWindows(listAgainForNewRecords);
  // Main's records of the project's agent tabs (membership: the strip keeps a recorded tab's slot whatever a listing says).
  void refreshAgentWindows(projectId);
  let hosts: AgentHostInfo[];
  try {
    hosts = await agentCockpit.agent.list(projectId);
  } catch {
    // Not authoritative (nothing is pruned), but the empty start state must not stay hidden for good.
    if (useSessionStore.getState().statuses[projectId]?.state === 'connected') {
      useHarnessStore.getState().markListFailed(projectId);
    }
    return;
  }
  // A disconnect while the listing was in flight cleared the project: keep it cleared.
  if (useSessionStore.getState().statuses[projectId]?.state !== 'connected') return;
  useHarnessStore.getState().restore(projectId, hosts);
}

/**
 * Main recorded an agent tab the project's slice does not have (a pass that adopted a session the helper runs, or a
 * tab main restored after this slice was listed): list again, so it appears without a reconnect. Only for a connected
 * project whose slice was listed (before that, the first listing brings it).
 */
function listAgainForNewRecords(projectId: string, ids: ReadonlySet<string>): void {
  if (useSessionStore.getState().statuses[projectId]?.state !== 'connected') return;
  const slice = useHarnessStore.getState().byProject[projectId];
  if (!slice?.loaded) return;
  const have = new Set(slice.tabs.map((t) => t.agentId));
  if ([...ids].some((id) => !have.has(id))) void restoreHarnessTabs(projectId);
}
