/**
 * The harness tabs: per project, an ordered list of harness
 * sessions (one tab each, keyed by agent id) and the active one. It is its own
 * store, outside the terminal stores, so nothing about terminal windows (a mux topology that
 * drops a window, a terminal teardown) can ever touch a harness tab.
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
 * See docs/design/unified-tabs.md "Panel and bodies".
 */
import { create } from 'zustand';
import type { AgentHostInfo, HarnessId } from '@shared/agent/types';
import type { AgentPanePlace } from '@shared/agent/panes';
import type { LaunchProfilePreview } from '@shared/agent/launchProfiles';
import { agentCockpit } from '../providerClient';
import { agentPresenceConnected, recordedAwayHost } from './agentPresence';
import { useDraftStore } from './draftStore';
import { useSubagentsAreaStore } from './subagentsAreaStore';
import { refreshAgentWindows, useAgentWindowsStore, watchAgentWindows } from './agentWindowsStore';
import { withoutKey } from '../lib/recordOps';

/**
 * A tab opened before any session host exists (docs/design/unified-tabs.md
 * "Launch and consent"): it asks "Start this session?" for a directory without recorded
 * consent. NO host runs and no harness is spawned while a tab is pending. It lives only
 * in this renderer store (never in the registry), so a restart drops it.
 */
export interface PendingAgent {
  /** The directory the session would run in (as chosen; main resolves its real path). */
  cwd: string;
  /**
   * waiting: the tab's host is not connected, nothing is asked of main yet (the tab shows that host's offline card);
   * checking: asking main about the folder and for the record; asking: waiting for Start; starting: the host is
   * being started; error: it could not start, `error` says why (a folder that is missing on its host ends here).
   */
  phase: 'waiting' | 'checking' | 'asking' | 'starting' | 'error';
  error?: string;
  /** The named home shown when a quick-start tab asks the user to confirm its launch. */
  launchProfile?: LaunchProfilePreview | null;
  /** The tab was accepted while its host was not connected: its folder is checked on that host before approval is asked. */
  waited?: true;
  /** Cockpit mux only: the started session takes a split of this daemon pane instead of a new window. */
  place?: AgentPanePlace;
  /**
   * The session opens as the harness's own terminal UI in a terminal tab (the New agent dialog's "Open in terminal"
   * on a host that was not connected), never as a native pane: main creates the window (`windows:create` with
   * `harnessTerminal`) and the terminal tab takes this tab's place.
   */
  view?: 'terminal';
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
  /**
   * The host the session runs on when it is NOT the host of the project's own folder (absent there). Set from the
   * presence the tab was listed for, or the host the user asked for; main resolves the session's calls by its own
   * record, never by this.
   */
  hostId?: string;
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
   * activates a tab unless the project had none active. `hostId` names a presence on another host than the project
   * folder's: its sessions are added as tabs on that host, and the slice's `loaded` (the project folder's listing)
   * is left as it was.
   */
  restore: (projectId: string, hosts: readonly AgentHostInfo[], hostId?: string) => void;
  /**
   * Disconnect edge of ONE presence: forget the tabs on it; their hosts keep running. No `hostId`: the presence on
   * the project folder's host (every tab that names no host, a pending one included). A `hostId`: that host's
   * sessions; a tab still waiting to start there stays (nothing runs for it, and it starts when the host is back).
   */
  clearForDisconnect: (projectId: string, hostId?: string) => void;
  /** The project was removed. */
  evict: (projectId: string) => void;
}

const EMPTY: HarnessProjectSlice = { tabs: [], active: null, loaded: false };

export const emptyHarnessSlice = (): HarnessProjectSlice => EMPTY;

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
  restore: (projectId, hosts, hostId) =>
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
          ...(hostId ? { hostId } : {}),
        }));
      if (hostId) {
        // Another host's listing says nothing about the project folder's: `loaded` and `listFailed` are its own.
        if (added.length === 0) return s;
        const tabs = [...cur.tabs, ...added];
        return { byProject: { ...s.byProject, [projectId]: { tabs, active: cur.active ?? tabs[0]?.agentId ?? null, loaded: cur.loaded } } };
      }
      const failedRest = withoutKey(s.listFailed, projectId);
      if (added.length === 0 && cur.loaded && projectId in s.byProject) {
        return failedRest === s.listFailed ? s : { listFailed: failedRest };
      }
      const tabs = [...cur.tabs, ...added];
      return {
        listFailed: failedRest,
        byProject: { ...s.byProject, [projectId]: { tabs, active: cur.active ?? tabs[0]?.agentId ?? null, loaded: true } },
      };
    }),
  clearForDisconnect: (projectId, hostId) =>
    set((s) => {
      const cur = s.byProject[projectId];
      if (hostId) {
        if (!cur) return s;
        const tabs = cur.tabs.filter((t) => t.hostId !== hostId || t.pending);
        if (tabs.length === cur.tabs.length) return s;
        const active = tabs.some((t) => t.agentId === cur.active) ? cur.active : (tabs[0]?.agentId ?? null);
        return { byProject: { ...s.byProject, [projectId]: { tabs, active, loaded: cur.loaded } } };
      }
      const listFailed = withoutKey(s.listFailed, projectId);
      // The tabs on other hosts are those presences' own: a drop of the project folder's host leaves them.
      const kept = cur ? cur.tabs.filter((t) => t.hostId !== undefined) : [];
      if (kept.length === 0) return { byProject: withoutKey(s.byProject, projectId), listFailed };
      const active = kept.some((t) => t.agentId === cur!.active) ? cur!.active : (kept[0]?.agentId ?? null);
      return { byProject: { ...s.byProject, [projectId]: { tabs: kept, active, loaded: false } }, listFailed };
    }),
  evict: (projectId) => {
    useDraftStore.getState().clearProject(projectId);
    useSubagentsAreaStore.getState().clearProject(projectId);
    useAgentWindowsStore.getState().evict(projectId);
    set((s) => ({ byProject: withoutKey(s.byProject, projectId), listFailed: withoutKey(s.listFailed, projectId) }));
  },
}));

/**
 * The host an agent tab's session runs on when that is not the project folder's host; null there. The tab's own
 * (the presence it was listed for, or the host the user asked for) first, else main's record.
 */
export function agentAwayHost(projectId: string, agentId: string): string | null {
  const own = useHarnessStore.getState().byProject[projectId]?.tabs.find((t) => t.agentId === agentId)?.hostId;
  return own ?? recordedAwayHost(projectId, agentId);
}

/**
 * Reopen one tab per session main lists for ONE presence of the project (no `hostId`: the presence on the project
 * folder's host), so Restart stays available. Main answers only after it started again the remembered sessions
 * whose host was gone, so they are listed running; one it could not start is
 * listed too (not running, its tab says why). Never activates a tab. A failed listing
 * (a remote project, a race with a disconnect) changes no tab and leaves the
 * slice not `loaded` (it only records `listFailed`, for the empty start state; another host's failed listing
 * records nothing: the empty start state is the project folder's).
 */
export async function restoreHarnessTabs(projectId: string, hostId?: string): Promise<void> {
  watchAgentWindows(listAgainForNewRecords);
  // Main's records of the project's agent tabs (membership: the strip keeps a recorded tab's slot whatever a listing says).
  void refreshAgentWindows(projectId);
  let hosts: AgentHostInfo[];
  try {
    hosts = await (hostId ? agentCockpit.agent.list(projectId, hostId) : agentCockpit.agent.list(projectId));
    // Anything but a list is no listing (the call is not awaited by its callers: it must never reject).
    if (!Array.isArray(hosts)) throw new Error('the agent listing is not a list');
  } catch {
    // Not authoritative (nothing is pruned), but the empty start state must not stay hidden for good.
    if (!hostId && agentPresenceConnected(projectId, null)) useHarnessStore.getState().markListFailed(projectId);
    return;
  }
  // A disconnect of THAT presence while the listing was in flight cleared its tabs: keep them cleared.
  if (!agentPresenceConnected(projectId, hostId)) return;
  useHarnessStore.getState().restore(projectId, hosts, hostId);
}

/**
 * Main recorded an agent tab the project's slice does not have (a pass that adopted a session the helper runs, or a
 * tab main restored after this slice was listed): list again, so it appears without a reconnect. Each missing tab
 * asks only the presence its record is on, and only while that presence is connected (on the project folder's host
 * also only once its slice was listed: before that, the first listing brings it).
 */
function listAgainForNewRecords(projectId: string, ids: ReadonlySet<string>): void {
  const slice = useHarnessStore.getState().byProject[projectId];
  const have = new Set((slice?.tabs ?? []).map((t) => t.agentId));
  const asked = new Set<string>();
  for (const id of ids) {
    if (have.has(id)) continue;
    const away = recordedAwayHost(projectId, id);
    const key = away ?? '';
    if (asked.has(key) || !agentPresenceConnected(projectId, away)) continue;
    if (!away && !slice?.loaded) continue;
    asked.add(key);
    void restoreHarnessTabs(projectId, away ?? undefined);
  }
}
