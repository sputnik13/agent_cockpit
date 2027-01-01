/**
 * The `terminal` dock panel's body: the unified tab strip on top, the tab bodies
 * below (docs/design/unified-tabs.md "Panel and bodies").
 *
 * Bodies are KEPT MOUNTED and hidden (`hidden` class = display:none) when inactive,
 * never unmounted: the terminal backend body (one for all terminal tabs; it shows its
 * own current window) and one `AgentPane` per agent tab, so a composer draft, scroll
 * position and the terminal state survive a tab switch. A hidden host measures 0x0, and
 * the mux terminals fit only a non-zero container.
 *
 * Agent bodies are siblings of the terminal body, outside its
 * `data-terminal-shortcut-scope` root, so terminal shortcuts never fire in an agent.
 *
 * Creating a tab (docs/design/unified-tabs.md "Creating a tab"): primary+T and the strip's `+` open a terminal at
 * once on the active tab's host, in its folder (main creates it and answers with the window); primary+Shift+T and
 * "New agent…" open the New agent dialog; "New terminal in another folder…" opens the Host and Folder controls.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { HarnessId } from '@shared/agent/types';
import { harnessSwitchesViews } from '@shared/agent/terminalCommand';
import { useProjectsStore, usePresenceStore } from '../providerClient';
import { Button, ConfirmDialog, PanelHeaderActions, cn, showToast, usePanelHeaderSlot } from '../ui';
import { mayTakeFocusAutomatically } from '../globalArea/areaFocus';
import { StripActionsSlotProvider } from './stripActionsSlot';
import { TerminalFailedState } from '../terminal/TerminalFailedState';
import { AgentLauncher } from '../agent/AgentLauncher';
import { AgentPane } from '../agent/AgentPane';
import { PendingAgentBody } from '../agent/PendingAgentBody';
import { EndedAgentBody } from '../agent/EndedAgentBody';
import { InSplitAgentHost } from '../agent/agentPaneHosts';
import { openPendingAgent } from '../agent/pendingAgent';
import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { terminalPaneOf } from '../terminal/muxTopologyModel';
import { agentSlotKey, useAgentStore } from '../agent/agentStore';
import { emptyHarnessSlice, useHarnessStore } from '../agent/harnessStore';
import { useAgentWindowsStore } from '../agent/agentWindowsStore';
import { TerminalPanel } from '../terminal/TerminalPanel';
import { UnifiedTabStrip, stripTabDomId } from './UnifiedTabStrip';
import { flushUnifiedSelect, registerUnifiedClose, registerUnifiedCreate, registerUnifiedNewTab, registerUnifiedSelect, registerUnifiedTabNav, type UnifiedSelectOptions } from './unifiedTabNav';
import { isMacPlatform, matchTabShortcut } from './tabShortcuts';
import { windowOwnsCreateChord } from './createChordTarget';
import { useWorkspaceControlsStore } from './workspaceControlsStore';
import { PanelIds } from './panelIds';
import { isModalDialogOpen, isTerminalKeyboardTarget } from '../terminal/keyboardScope';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import { useUnifiedStrip, type UnifiedStrip } from './useUnifiedStrip';
import { usePanelFocusOverride } from './panelFocusContext';
import { focusRequestCard } from '../attention/requestFocus';
import { useSettingsStore } from '../settings';
import { useShownWorktree, useWorktreeStore } from '../worktree/worktreeStore';
import { useNavigationStore, useShownKey } from './navigationStore';
import { LOCAL_HOST_ID, LOCAL_HOST_NAME } from '@shared/hosts';
import { ScopedTerminalPanel } from '../terminal/TerminalPanel';
import { muxTabActionsFor } from '../terminal/muxTabActions';
import {
  scopesOf,
  selectOpenedScopes,
  selectTerminalWindows,
  useTerminalWindowsStore,
} from '../windows/terminalWindowsStore';
import { offHomeTabId, recordOfTab, windowIdOfRecord } from '../windows/offHomeTabs';
import { presenceScopeId, showsOfflineCard } from '../presence/presence';
import { folderForPresence, reconnectPresence } from '../presence/reconnect';
import { WaitingTabBody } from '../windows/WaitingTabBody';
import { useActiveTabPlaceStore } from '../presence/activeTabPlaceStore';
import { selectWaitingTabs, useWaitingTabsStore, waitingTabOf } from '../windows/waitingTabsStore';
import { OfflineCard } from '../windows/OfflineCard';
import { useWindowPresence } from '../windows/endedWindow';
import { EndedWindowBody } from '../windows/EndedWindowBody';
import { NewTerminalDialog } from '../windows/NewTerminalDialog';
import type { HostChoice, HostFolder } from '../folders/HostFolderControl';
import { MoveToProjectDialog } from '../windows/MoveToProjectDialog';
import { moveAvailability } from '../windows/windowMove';
import { moveByDrop, toastMoved } from '../windows/moveOutcome';
import { registerWindowMover } from '../windows/windowDrag';
import type { StripTab } from './useUnifiedStrip';
import { createTerminalAt, tabWhenListed } from '../windows/createTerminal';
import { useHostsStore } from '../hosts/hostsStore';
import { worktreeForCwd } from '../worktree/worktreeForCwd';
import { FOCUS_TERMINAL_EVENT } from '../terminal/terminalRegistry';
import { subscribeMuxCreateFailure } from '../terminal/muxTabActions';
import { isTabRenameFocused } from '../terminal/renameFocusGuard';
import { useDraftStore } from '../agent/draftStore';
import { AskAgentChooser } from './HandoffChoosers';
import {
  checkCommandForTyping,
  registerHandoffHost,
  useAskAgentStore,
  type HandoffHost,
  type HandoffResult,
} from './handoff';
import { typeAtPrompt } from './terminalInput';
import { isVendorTab } from './vendorPane';
import { useHarnessTabsStore } from './harnessTabsStore';
import { HarnessTerminalBar } from './HarnessTerminalBar';
import {
  agentTabBusy,
  harnessSpec,
  openHarnessTerminalTab,
  openHarnessTerminalOnHost,
  useOffHomeHarnessRecognition,
  postToggleNotice,
  takeToggleNotice,
  useTogglingSessions,
  resumeHarnessWindow,
  switchToNative,
  switchToTui,
  useHarnessTerminalSupport,
  useMuxHarnessRecognition,
  useResumablePaneKey,
} from './twoViews';
import { ipcErrorText } from '../providerClient/ipcError';
import { composerClaims } from '../agent/composerKeys/composerClaims';


/** How long a created terminal tab may take to become the shown one before its focus request lapses. */
const FOCUS_NEW_TAB_MS = 6000;

export function TerminalWorkspace(): JSX.Element {
  const activeId = useProjectsStore((s) => s.activeId);
  if (!activeId) return <TerminalPanel />;
  // Not keyed by project: the terminal backend body switches projects itself (as the
  // Terminal panel always did) and must survive it. Agent bodies are per project (keyed by
  // agent id from that project's slice) and the transient state below resets on a switch.
  return <ProjectTerminalWorkspace projectId={activeId} />;
}

function ProjectTerminalWorkspace({ projectId }: { projectId: string }): JSX.Element {
  const project = useProjectsStore((s) => s.projects?.find((p) => p.id === projectId));
  const rootPath = project?.connection.kind === 'local' ? project.connection.rootPath : null;
  const projectPath = project
    ? project.connection.kind === 'local'
      ? project.connection.rootPath
      : project.connection.remotePath
    : null;
  const worktree = useShownWorktree(projectId).activeWorktree;
  // Where a new tab opens when the launching tab has no directory of its own.
  const defaultDirectory = worktree ?? projectPath;
  const slice = useHarnessStore((s) => s.byProject[projectId]) ?? emptyHarnessSlice();
  const agentFacts = useAgentWindowsStore((s) => s.facts[projectId]);
  const listFailed = useHarnessStore((s) => !!s.listFailed[projectId]);
  const bodiesRef = useRef<HTMLDivElement | null>(null);
  // The strip is this panel's header (docs/design/ui-ux-revamp.md, packages 6 and 14): in the panel host it
  // renders in the Dockview group header, outside this component's root element. Its DOM is still this
  // workspace's: keys and focus there count as inside the workspace.
  const headerSlot = usePanelHeaderSlot();
  const headerSlotRef = useRef(headerSlot);
  headerSlotRef.current = headerSlot;
  // Where the terminal on screen puts its pane actions: the right end of the strip (StripActionsSlotProvider).
  const [stripActions] = useState(() => {
    const el = document.createElement('div');
    el.className = 'flex flex-none items-center';
    el.dataset.stripActions = '';
    return el;
  });
  const [createError, setCreateError] = useState<string | null>(null);
  /** Why the last mux terminal the user asked for could not start; shown as the body while the strip is empty. */
  const [startFailure, setStartFailure] = useState<{ message: string; logged: boolean } | null>(null);
  const [launcherOpen, setLauncherOpen] = useState(false);
  const [launcherDir, setLauncherDir] = useState<string | null>(null);
  /** The host the New agent dialog opens on (the active tab's), and the harness when a tab's "New <harness> in…" opened it. */
  const [launcherHost, setLauncherHost] = useState<string | null>(null);
  const [launcherHarness, setLauncherHarness] = useState<HarnessId | null>(null);
  // `forget`: a window on another host that is not connected: closing it forgets main's record only.
  const [closing, setClosing] = useState<{ id: string; label: string; kind: 'agent' | 'harness' | 'forget' } | null>(
    null,
  );
  /** "New terminal in another folder…" while open, with the host and folder it opened with (the active tab's). */
  const [newTerminal, setNewTerminal] = useState<HostFolder | null>(null);
  const [closeBusy, setCloseBusy] = useState(false);
  /** Two views: the agent tab awaiting the "a turn is running" confirmation. */
  const [switchAsk, setSwitchAsk] = useState<{ agentId: string; label: string } | null>(null);
  /** The tab whose window the Move to project dialog moves, held while it is open. */
  const [moving, setMoving] = useState<StripTab | null>(null);
  const bySlot = useAgentStore((s) => s.bySlot);
  // Reset per-project transient UI on a project switch (adjusting state during render).
  const [shownProject, setShownProject] = useState(projectId);
  if (shownProject !== projectId) {
    setShownProject(projectId);
    setCreateError(null);
    setStartFailure(null);
    setLauncherOpen(false);
    setLauncherDir(null);
    setLauncherHost(null);
    setLauncherHarness(null);
    setClosing(null);
    setCloseBusy(false);
    setSwitchAsk(null);
    setNewTerminal(null);
    setMoving(null);
  }

  // A new agent tab opens at once and asks for consent in the tab when the directory has
  // no record for this agent; no host is started before that (see agent/pendingAgent.ts).
  const onCreateAgent = useCallback(
    (harness: HarnessId, directory: string | null) => {
      const cwd = directory ?? defaultDirectory;
      if (!projectPath || !cwd) {
        setCreateError('This project has no directory to start an agent session in.');
        return;
      }
      setCreateError(null);
      openPendingAgent(projectId, harness, cwd);
    },
    [projectId, projectPath, defaultDirectory, setCreateError],
  );

  /**
   * The daemon pane an agent started from the active terminal tab would split: mux only, and only once the daemon
   * is proven to create agent panes (an older daemon never shows the action).
   */
  const besideTargetOf = (tabId: string | null): string | null => {
    if (!stripRef.current.placement.canCreate || !tabId) return null;
    const tab = stripRef.current.tabs.find((t) => t.id === tabId);
    if (tab?.key.kind !== 'terminal' || tab.key.backend !== 'mux') return null;
    const { snapshot } = muxSliceOf(useMuxTopologyStore.getState(), projectId);
    const window = snapshot.sessions.flatMap((s) => s.windows).find((w) => w.windowId === tab.key.id);
    return window ? (terminalPaneOf(window)?.paneId ?? null) : null;
  };

  // The project this instance shows NOW (an await in a handler may outlive a switch).
  const projectRef = useRef<string | null>(projectId);
  projectRef.current = projectId;
  // Gone after unmount: a switch that outlives this workspace must not write into it or read its strip.
  useEffect(() => {
    projectRef.current = projectId;
    return () => {
      projectRef.current = null;
    };
  }, [projectId]);

  const strip = useUnifiedStrip(projectId, { onCreateAgent, defaultDirectory, projectDirectory: projectPath });
  // A start failure describes an empty strip: while any tab exists it does not apply, also when it was reported with
  // tabs open (a refused close), so it can never surface later when the strip empties.
  const hasTabs = strip.tabs.length > 0;
  useEffect(() => {
    if (hasTabs && startFailure !== null) setStartFailure(null);
  }, [hasTabs, startFailure]);
  const stripRef = useRef(strip);
  stripRef.current = strip;
  // The mux backend could not start: its topology has never been read for this project (the panel polls it). Only
  // while the project is connected: a link that is down shows its offline state and keeps the last screen.
  const connected = usePresenceStore((s) => s.statuses[projectId]?.state === 'connected');
  const muxLoadError = useMuxTopologyStore((s) => (connected ? (s.loadError[projectId] ?? null) : null));

  // Which harness session each tab holds (live view first, else the registry's), for the launcher's Show: a native
  // tab, or a terminal tab running the harness (so a session open in either view is never started a second time).
  // Values are strip tab ids.
  const toggling = useTogglingSessions(projectId);
  const harnessLinks = useHarnessTabsStore((s) => s.byProject[projectId]);
  const shown = useMemo(() => {
    const found: Record<string, string> = {};
    for (const [tabId, link] of Object.entries(harnessLinks ?? {})) {
      if (link.sessionId && strip.tabs.some((t) => t.id === tabId)) found[link.sessionId] = tabId;
    }
    for (const t of slice.tabs) {
      const id = bySlot[agentSlotKey(projectId, t.agentId)]?.view.session?.sessionId ?? t.sessionId;
      if (id) found[id] = `agent:${t.agentId}`;
    }
    // A session mid-switch has neither view for a moment: the picker must still treat it as open.
    for (const sid of toggling) found[sid] ??= `switching:${sid}`;
    return found;
  }, [bySlot, slice.tabs, projectId, harnessLinks, strip.tabs, toggling]);

  const reportClose = (p: Promise<boolean>): void => {
    void p.catch((e: unknown) => setCreateError(ipcErrorText(e)));
  };
  /**
   * Strip close routing: an agent tab asks only while a turn or approval is pending; a
   * terminal running a harness asks once; a window on another host that is down asks
   * before only its record goes; every other tab closes at once.
   */
  const requestClose = (id: string): void => {
    const tab = strip.tabs.find((t) => t.id === id);
    if (!tab) return;
    if (tab.key.kind === 'agent') {
      // Main's per-host feed is the authority (it covers a tab whose pane has not loaded its
      // snapshot yet); the mounted pane's own view adds to it, never replaces it.
      const pending = agentTabBusy(projectId, tab.key.id, !!tab.pending);
      if (pending) setClosing({ id, label: tab.label, kind: 'agent' });
      else reportClose(strip.close(id));
      return;
    }
    if (tab.waiting) {
      // Nothing was created yet (or main refused it): the tab only leaves the strip.
      reportClose(strip.close(id));
      return;
    }
    if (tab.key.kind === 'terminal' && tab.key.backend === 'host') {
      // A window on another host: connected, the daemon ends it at once like any mux tab; connecting or
      // reconnecting, the close is refused with the reason (`closeOffHome`); down (disconnected, failed, never
      // connected), only main's record can go and the window may keep running on the host, so the user is asked first.
      // One running a harness asks as below.
      if (tab.offline) setClosing({ id, label: tab.label, kind: 'forget' });
      else if (useHarnessTabsStore.getState().byProject[projectId]?.[id]) setClosing({ id, label: tab.label, kind: 'harness' });
      else reportClose(strip.close(id));
      return;
    }
    // A terminal running a harness cannot tell whether a turn is running (that is the native view's feed), so it
    // asks once, like the native tab does while busy: closing ends the harness process.
    if (useHarnessTabsStore.getState().byProject[projectId]?.[id]) {
      setClosing({ id, label: tab.label, kind: 'harness' });
      return;
    }
    reportClose(strip.close(id));
  };
  // The mux ⌘W shortcut asks the workspace for a harness window, so it gets the same confirmation as the strip's ×.
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;
  useEffect(
    () =>
      registerUnifiedClose(projectId, (windowId) => {
        // Home tabs only: a window on another host has its own daemon, whose window ids repeat the home's.
        const tab = stripRef.current.tabs.find(
          (t) => t.key.kind === 'terminal' && t.key.backend !== 'host' && t.key.id === windowId,
        );
        if (!tab || !useHarnessTabsStore.getState().byProject[projectId]?.[tab.id]) return false;
        requestCloseRef.current(tab.id);
        return true;
      }),
    [projectId],
  );
  const confirmClose = (): void => {
    if (!closing || closeBusy) return;
    setCloseBusy(true);
    stripRef.current
      .close(closing.id)
      .then(() => setClosing(null))
      .catch((e: unknown) => {
        setClosing(null);
        setCreateError(ipcErrorText(e));
      })
      .finally(() => setCloseBusy(false));
  };
  const activeTab = strip.tabs.find((t) => t.id === strip.activeId) ?? null;

  // ---- Windows on other hosts ----
  // Each attachment of the project to another host has a body of its own (the same mux panel, addressed by the
  // attachment's scope id), mounted once and hidden like every other body; the home body is hidden while one shows.
  const offHomeRecords = useTerminalWindowsStore(selectTerminalWindows(projectId));
  const openedScopes = useTerminalWindowsStore(selectOpenedScopes(projectId));
  const offHomeScopes = useMemo(() => scopesOf(offHomeRecords, openedScopes), [offHomeRecords, openedScopes]);
  // The mux ⌘W of a window on another host asks too: its body is addressed by the presence's scope.
  useEffect(() => {
    const offs = offHomeScopes.map(({ scopeId }) =>
      registerUnifiedClose(scopeId, (windowId) => {
        const snapshot = muxSliceOf(useMuxTopologyStore.getState(), scopeId).snapshot;
        const record = offHomeRecords.find((w) => w.scopeId === scopeId && windowIdOfRecord(snapshot, w) === windowId);
        const id = record ? offHomeTabId(record) : null;
        if (!id || !useHarnessTabsStore.getState().byProject[projectId]?.[id]) return false;
        requestCloseRef.current(id);
        return true;
      }),
    );
    return () => offs.forEach((off) => off());
  }, [projectId, offHomeScopes, offHomeRecords]);
  const offHomeActive = activeTab?.key.kind === 'terminal' && activeTab.key.backend === 'host' ? activeTab : null;
  const offHomeRecord = offHomeActive ? recordOfTab(offHomeRecords, offHomeActive.id) : null;
  // A terminal that waits for its host (memory only): its tab is in the same namespace and has no record.
  const waitingTabs = useWaitingTabsStore(selectWaitingTabs(projectId));
  const waitingActive = offHomeActive ? waitingTabOf(waitingTabs, offHomeActive.id) : null;
  const homeHostId = useNavigationStore((st) => st.scopes[projectId]?.home?.hostId ?? null) ?? LOCAL_HOST_ID;
  const homeHostIdRef = useRef(homeHostId);
  homeHostIdRef.current = homeHostId;
  // ---- The presence of the active tab ----
  // ONE value for every tab: the host the shown tab runs on and that presence's key in the presence store (the
  // project id on the project folder's host). The body, the offline card and Reconnect all go by it. An agent tab
  // runs on the project folder's host unless its tab names another (`StripTab.host`, set for every agent on one).
  const agentAwayHostId =
    activeTab?.type === 'agent' && activeTab.host && activeTab.host.hostId !== homeHostId ? activeTab.host.hostId : null;
  const activeHostId = offHomeRecord?.hostId ?? waitingActive?.hostId ?? agentAwayHostId ?? homeHostId;
  const activeScopeId = offHomeRecord?.scopeId ?? presenceScopeId(projectId, activeHostId, homeHostId);
  const activeStatus = usePresenceStore((st) => st.statuses[activeScopeId] ?? null);
  const activeCard = showsOfflineCard({ projectFolder: activeScopeId === projectId, status: activeStatus });
  const offHomeLive = !!offHomeRecord && activeStatus?.state === 'connected';
  // A window its host no longer lists: the attachment's body would show another one, so it is not shown.
  const offHomeWindow = useWindowPresence(projectId, offHomeRecord, offHomeLive);
  const activeHostName = useHostsStore(
    (st) => st.hosts.find((h) => h.hostId === activeHostId)?.name ?? (activeHostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : 'That host'),
  );
  // The active tab's host and folder: where ⌘T opens a terminal, and what the create dialogs start from. A tab whose
  // folder was not kept (a terminal of an older build) stands for the project's own folder.
  const agentFolderOfActive =
    activeTab?.key.kind === 'agent'
      ? (bySlot[agentSlotKey(projectId, activeTab.key.id)]?.cwd ??
        slice.tabs.find((t) => t.agentId === activeTab.key.id)?.cwd ??
        activeTab.directory ??
        null)
      : null;
  const homeFolderOfActive =
    activeTab?.key.kind === 'agent'
      ? (agentFolderOfActive ?? defaultDirectory)
      : activeTab?.key.kind === 'terminal' && activeTab.key.backend !== 'host'
        ? (activeTab.startedIn ?? defaultDirectory)
        : defaultDirectory;
  const here: HostFolder | null = offHomeRecord
    ? { hostId: offHomeRecord.hostId, path: offHomeRecord.directory }
    : waitingActive
      ? { hostId: waitingActive.hostId, path: waitingActive.directory }
      : agentAwayHostId
        ? // An agent on another host: its own folder there (never the project folder's path, which is another host's).
          agentFolderOfActive
          ? { hostId: agentAwayHostId, path: agentFolderOfActive }
          : null
        : homeFolderOfActive
          ? { hostId: homeHostId, path: homeFolderOfActive }
          : null;
  const hereRef = useRef(here);
  hereRef.current = here;
  // The hosts a terminal can be opened on (the listed hosts; the project folder's host is always one of them).
  const listedHosts = useHostsStore((st) => st.hosts);
  const homeState = usePresenceStore((st) => st.statuses[projectId]?.state ?? null);
  const hostChoices = useMemo<HostChoice[]>(() => {
    const found = listedHosts.map((h) => ({ hostId: h.hostId, name: h.name, state: h.state }));
    if (found.some((h) => h.hostId === homeHostId)) return found;
    return [{ hostId: homeHostId, name: homeHostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : 'The project folder’s host', state: homeState }, ...found];
  }, [listedHosts, homeHostId, homeState]);
  // The folders the project uses: its own, then each tab's (quick picks; the control drops repeats).
  const projectFolders = useMemo<HostFolder[]>(() => {
    const found: HostFolder[] = [];
    if (projectPath) found.push({ hostId: homeHostId, path: projectPath });
    for (const t of strip.tabs) {
      if (t.directory && t.host?.hostId) found.push({ hostId: t.host.hostId, path: t.directory });
      else if (t.directory && !(t.key.kind === 'terminal' && t.key.backend === 'host')) found.push({ hostId: homeHostId, path: t.directory });
    }
    return found;
  }, [projectPath, homeHostId, strip.tabs]);
  // Showing a window on another host shows its daemon window in the attachment's body (its own topology decides
  // which window it shows; the strip only names the record).
  const offHomeTopology = useMuxTopologyStore((st) => (offHomeRecord ? muxSliceOf(st, offHomeRecord.scopeId).snapshot : null));
  useEffect(() => {
    if (!offHomeRecord || !offHomeLive || !offHomeTopology) return;
    const windowId = windowIdOfRecord(offHomeTopology, offHomeRecord);
    if (!windowId) return;
    const session = offHomeTopology.sessions.find((x) => x.windows.some((w) => w.windowId === windowId));
    if (session?.activeWindowId === windowId && (offHomeTopology.activeSessionId ?? session.sessionId) === session.sessionId) return;
    muxTabActionsFor(offHomeRecord.scopeId)?.select(windowId);
  }, [offHomeRecord, offHomeLive, offHomeTopology]);
  // An agent whose pane sits in a terminal window's split shows inside that window (the terminal body), not as its own body.
  const agentActive = activeTab?.type === 'agent' && !activeTab.inSplit ? activeTab : null;
  // A tab that still waits shows its host's offline card (also before main reported anything for that host).
  const waitingCard = waitingActive?.phase === 'waiting' && activeStatus?.state !== 'connected';
  // An agent tab says its own link in its body, with two exceptions that show its host's offline card: a tab that
  // waits for its host to start, and a tab on another host that is down (main lists nothing for it: the tab is its
  // record, and has no body).
  const agentTabActive = agentActive ? (slice.tabs.find((t) => t.agentId === agentActive.key.id) ?? null) : null;
  const agentWaiting = agentTabActive?.pending?.phase === 'waiting' ? agentTabActive : null;
  const agentCard =
    !!agentActive &&
    activeStatus?.state !== 'connected' &&
    (agentTabActive ? agentWaiting !== null : agentAwayHostId !== null);
  const cardShown = waitingActive ? waitingCard : agentActive ? agentCard : activeCard;
  // Where the shown tab runs, in one value, for the status bar (presence/activeTabPlaceStore.ts).
  const placeLabel = activeTab?.label ?? null;
  const placeDirectory = here && here.hostId === activeHostId ? here.path : null;
  useEffect(() => {
    useActiveTabPlaceStore.getState().set(projectId, { label: placeLabel, hostId: activeHostId, directory: placeDirectory });
  }, [projectId, placeLabel, activeHostId, placeDirectory]);
  // With "follow terminal cwd" on, showing an agent tab selects the worktree its session directory is in
  // (worktree/worktreeForCwd.ts). The LOCATION the panels show follows
  // the agent window by itself when they follow the active window (workspace/navigationStore.ts);
  // within that location this selects the listed worktree the directory is in, and leaves the selection alone
  // when it is in none (a directory outside every worktree is another location, never an ad-hoc selection).
  // Switching away from the agent tab leaves the selection where it is, as a terminal does. Any agent tab counts,
  // including one whose pane sits in a mux window's split: the user chose that agent.
  const agentShown = activeTab?.type === 'agent' ? activeTab : null;
  const followCwd = useSettingsStore((st) => st.settings.followTerminalCwd);
  const agentCwd = useAgentStore((st) => (agentShown ? (st.bySlot[agentSlotKey(projectId, agentShown.key.id)]?.cwd ?? null) : null));
  const shownKey = useShownKey(projectId);
  const worktreesLoaded = useWorktreeStore((st) => (shownKey ? (st.byLocation[shownKey]?.worktrees?.length ?? 0) : 0) > 0);
  useEffect(() => {
    if (!followCwd || !agentCwd || !shownKey) return;
    const slice = useWorktreeStore.getState().byLocation[shownKey];
    // Until the worktree list is read there is nothing to match against; the effect runs again when it is.
    if (!slice?.worktrees?.length) return;
    const target = worktreeForCwd(slice.worktrees, agentCwd);
    if (target !== null && target !== slice.activeWorktree) useWorktreeStore.getState().setWorktree(shownKey, target);
  }, [followCwd, agentCwd, shownKey, agentShown?.key.id, worktreesLoaded]);
  // The home body is labelled by a home terminal tab (a window on another host has a body of its own).
  const termLabelTab =
    activeTab?.type === 'terminal' && !offHomeActive
      ? activeTab
      : strip.tabs.find((t) => t.type === 'terminal' && t.backend !== 'host');

  // ---- Two views of one session (workspace/twoViews.ts) ----
  // A remote project folder's host is asked once it is connected (its daemon says whether it can run one).
  const support = useHarnessTerminalSupport(projectId, rootPath !== null || (projectPath !== null && homeState === 'connected'));
  // A window on another host is asked of its own presence: whether it resumes, and what it runs.
  const offHomeSupport = useHarnessTerminalSupport(offHomeRecord?.scopeId ?? projectId, offHomeLive);
  const offHomeWindows = useMemo(
    () =>
      strip.tabs.flatMap((t) => {
        const record = t.key.kind === 'terminal' && t.key.backend === 'host' ? recordOfTab(offHomeRecords, t.id) : null;
        return record?.backendRef ? [{ tabId: t.id, scopeId: record.scopeId, paneKey: record.backendRef }] : [];
      }),
    [strip.tabs, offHomeRecords],
  );
  useOffHomeHarnessRecognition(projectId, offHomeWindows);
  const twoViewsHost = useMemo(
    () => ({
      projectId,
      strip: () => (projectRef.current === projectId ? stripRef.current : null),
    }),
    [projectId],
  );
  const links = useHarnessTabsStore((s) => s.byProject[projectId]);
  const termActive = activeTab?.type === 'terminal' ? activeTab : null;
  const activeWindowId =
    termActive && termActive.key.kind === 'terminal' && termActive.key.backend !== 'host' ? termActive.key.id : null;
  const muxWindows = useMemo(
    () =>
      // A window on another host is not the home daemon's: its id is a record id, never a window id.
      strip.tabs.flatMap((t) => (t.key.kind === 'terminal' && t.key.backend !== 'host' ? [{ tabId: t.id, windowId: t.key.id }] : [])),
    [strip.tabs],
  );
  useMuxHarnessRecognition(projectId, muxWindows, support.open);
  const tuiLink = termActive ? (links?.[termActive.id] ?? null) : null;
  const offHomeWindowId = offHomeRecord && offHomeTopology ? windowIdOfRecord(offHomeTopology, offHomeRecord) : null;
  const resumeScope = offHomeRecord?.scopeId ?? projectId;
  const resumeKey = useResumablePaneKey(
    resumeScope,
    offHomeRecord ? offHomeWindowId : activeWindowId,
    !!tuiLink,
    offHomeRecord ? offHomeSupport.resume : support.resume,
  );
  // A switch that ended while another project was on screen reports its failure when the user is back.
  useEffect(() => {
    const notice = takeToggleNotice(projectId);
    if (notice) setCreateError(notice);
  }, [projectId]);
  // A mux terminal the user asked for failed to start after the create was accepted: say why here, or keep the
  // message for the project until the user is back in it.
  useEffect(
    () =>
      // Every project, not only the one shown: this component is shared, and a failure can end after a switch away.
      subscribeMuxCreateFailure((failedProject, message, logged) => {
        if (projectRef.current === failedProject) {
          setCreateError(message);
          setStartFailure({ message, logged });
        } else postToggleNotice(failedProject, message);
      }),
    [],
  );
  const runSwitch = useCallback(
    (run: () => Promise<{ ok: true } | { ok: false; message: string }>): void => {
      setCreateError(null);
      const report = (message: string): void => {
        if (projectRef.current === projectId) setCreateError(message);
        else postToggleNotice(projectId, message);
      };
      void run()
        .then((r) => {
          if (!r.ok) report(r.message);
        })
        .catch((e: unknown) => report(ipcErrorText(e)));
    },
    [projectId],
  );
  /** Native -> TUI: asks first while a turn is running or an approval or question is waiting. */
  const requestSwitchToTui = (agentId: string): void => {
    const tab = stripRef.current.tabs.find((t) => t.id === `agent:${agentId}`);
    if (tab && agentTabBusy(projectId, agentId, !!tab.pending)) {
      setSwitchAsk({ agentId, label: tab.label });
      return;
    }
    runSwitch(() => switchToTui(twoViewsHost, agentId));
  };
  /** The session picker's terminal path: a new or earlier session as a harness terminal tab. */
  const openInTerminal = useCallback(
    async (harness: HarnessId, cwd: string, sessionId: string | null, title: string): Promise<void> => {
      await openHarnessTerminalTab(twoViewsHost, harnessSpec(harness, cwd, sessionId), title);
    },
    [twoViewsHost],
  );

  /** Moves keyboard focus into a tab's body: the agent's prompt, or the terminal's active pane. */
  const focusBody = useCallback((id: string, opts?: UnifiedSelectOptions): void => {
    const tab = stripRef.current.tabs.find((t) => t.id === id);
    if (!tab) return;
    // A tab rename is in progress (the click of a double-click queued this focus move
    // one frame ahead of the rename input): never steal focus from it, a blur commits.
    if (isTabRenameFocused()) return;
    if (tab.key.kind === 'agent') {
      const agentId = tab.key.id;
      // A jump to a window that needs the user (the attention inbox, the jump chord) focuses the waiting request.
      if (opts?.focusRequest) {
        focusRequestCard(() => bodiesRef.current?.querySelector(`[data-agent-body="${agentId}"]`));
        return;
      }
      bodiesRef.current
        ?.querySelector<HTMLTextAreaElement>(`[data-agent-body="${agentId}"] textarea`)
        ?.focus();
    } else {
      window.dispatchEvent(new Event(FOCUS_TERMINAL_EVENT));
    }
  }, []);
  const focusNewTabRef = useRef<{ before: Set<string> } | { tabId: string } | null>(null);
  const focusNewTabTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Stop waiting for a created tab to show (it showed, was refused, or never became the shown tab). */
  const clearFocusNewTab = useCallback((): void => {
    focusNewTabRef.current = null;
    if (focusNewTabTimer.current) clearTimeout(focusNewTabTimer.current);
    focusNewTabTimer.current = null;
  }, []);
  /** Select a tab and move focus to its body once it has been shown. */
  const selectAndFocus = useCallback(
    (id: string, opts?: UnifiedSelectOptions): void => {
      clearFocusNewTab();
      stripRef.current.select(id);
      requestAnimationFrame(() => focusBody(id, opts));
    },
    [focusBody, clearFocusNewTab],
  );
  const focusBodyRef = useRef(focusBody);
  focusBodyRef.current = focusBody;
  const selectAndFocusRef = useRef(selectAndFocus);
  selectAndFocusRef.current = selectAndFocus;
  const agentPathRef = useRef(projectPath);
  agentPathRef.current = projectPath;
  const defaultDirectoryRef = useRef(defaultDirectory);
  defaultDirectoryRef.current = defaultDirectory;
  const cycle = useCallback(
    (dir: -1 | 1): void => {
      const { tabs, activeId: cur } = stripRef.current;
      if (tabs.length === 0) return;
      const idx = tabs.findIndex((t) => t.id === cur);
      const next = tabs[(idx < 0 ? (dir === 1 ? 0 : tabs.length - 1) : idx + dir + tabs.length) % tabs.length];
      if (next) selectAndFocus(next.id);
    },
    [selectAndFocus],
  );
  // The mux panel's shortcut handlers (byobu prefix, primary+Shift+[/]) delegate here.
  useEffect(() => registerUnifiedTabNav(projectId, cycle), [projectId, cycle]);
  // The attention jump and a notification click select a tab through this same path (a click's
  // `selectAndFocus`), and read the strip's own order and active tab; nothing else is touched.
  useEffect(
    () =>
      registerUnifiedSelect(projectId, {
        select: selectAndFocus,
        order: () => stripRef.current.tabs.map((t) => t.id),
        activeId: () => stripRef.current.activeId,
        tabs: () => stripRef.current.tabs,
      }),
    [projectId, selectAndFocus],
  );
  // A request for a tab that was not listed yet (a project just switched to) is delivered when it is.
  useEffect(() => flushUnifiedSelect(projectId), [projectId, strip.tabs]);

  // The hand-offs (an agent's command typed into a terminal tab, a terminal selection attached to an
  // agent's composer) reach this workspace only through the registered host (workspace/handoff.ts).
  const handoffListeners = useRef(new Set<() => void>());
  useEffect(() => {
    for (const listener of [...handoffListeners.current]) listener();
  }, [strip.tabs, strip.termReady, slice]);
  const handoffHostImpl = useMemo<HandoffHost>(() => {
    const live = () => projectRef.current === projectId;
    const refused = (reason: 'tab-gone' | 'unavailable' | 'refused' | 'failed', message: string): HandoffResult => ({
      ok: false,
      reason,
      message,
    });
    // ---- The hand-off's host rule ----
    // A command is typed only into a terminal on the host it comes from: a path in it means nothing on any other
    // host. The rule compares hosts; which host the project folder is on never decides.
    /** The host a strip tab runs on. */
    const hostOfTab = (t: StripTab): string =>
      t.host?.hostId ?? (t.key.kind === 'terminal' && t.key.backend === 'host' ? t.key.epoch : homeHostIdRef.current);
    /**
     * The host a hand-off comes from: its agent's (the tab's, else main's record of it); with no agent, the project
     * folder's. Null when an agent is named and nothing says where it runs: then nothing is listed and nothing typed.
     */
    const sourceHostOf = (source?: { agentId: string } | null): string | null => {
      if (!source) return homeHostIdRef.current;
      const tab = stripRef.current.tabs.find((t) => t.type === 'agent' && t.key.id === source.agentId);
      if (tab) return hostOfTab(tab);
      return useAgentWindowsStore.getState().facts[projectId]?.[source.agentId]?.hostId ?? null;
    };
    const hostNameOf = (hostId: string): string =>
      useHostsStore.getState().hosts.find((h) => h.hostId === hostId)?.name ?? (hostId === LOCAL_HOST_ID ? LOCAL_HOST_NAME : 'that host');
    /** A terminal tab that is open on its host now: its presence connected and listed (a waiting tab never is). */
    const usable = (t: StripTab): boolean =>
      t.type === 'terminal' && !t.waiting && (t.backend === 'host' ? !!t.scopeId && !t.offline : stripRef.current.termReady);
    /** A tab whose typing target would be a grok pane. */
    const runsVendor = (t: StripTab): boolean => {
      if (t.key.kind !== 'terminal') return false;
      const record =
        t.key.backend === 'host' ? recordOfTab(selectTerminalWindows(projectId)(useTerminalWindowsStore.getState()), t.id) : null;
      if (t.key.backend === 'host' && !record?.backendRef) return false;
      return isVendorTab(projectId, t.key, record?.backendRef ? { scopeId: record.scopeId, paneKey: record.backendRef } : undefined);
    };
    const terminalTabs = (source?: { agentId: string } | null) => {
      const hostId = sourceHostOf(source);
      if (hostId === null) return [];
      return stripRef.current.tabs
        .filter((t) => usable(t) && hostOfTab(t) === hostId && !runsVendor(t))
        .map((t) => ({ id: t.id, label: t.label, active: t.id === stripRef.current.activeId }));
    };
    const terminalHostNote = (source?: { agentId: string } | null): string | null => {
      const hostId = sourceHostOf(source);
      if (hostId === null) return 'The agent this command comes from is not open, so no terminal tab is listed.';
      const elsewhere = stripRef.current.tabs.some((t) => t.type === 'terminal' && hostOfTab(t) !== hostId);
      if (!elsewhere) return null;
      return source
        ? `Only terminal tabs on ${hostNameOf(hostId)} are listed: the agent runs there, and the paths in its command are paths on that host.`
        : `Only terminal tabs on ${hostNameOf(hostId)} are listed.`;
    };
    const waitFor = async <T,>(read: () => T | null, ms: number): Promise<T | null> => {
      for (let waited = 0; waited <= ms; waited += 50) {
        const found = read();
        if (found !== null) return found;
        await new Promise((r) => setTimeout(r, 50));
      }
      return null;
    };
    /** An agent's working directory: its live session's, else the one its tab was opened with, else main's record's. */
    const agentDirectory = (agentId: string): string | null =>
      useAgentStore.getState().bySlot[agentSlotKey(projectId, agentId)]?.cwd ??
      useHarnessStore.getState().byProject[projectId]?.tabs.find((t) => t.agentId === agentId)?.cwd ??
      useAgentWindowsStore.getState().facts[projectId]?.[agentId]?.directory ??
      null;
    /** Selects the agent's tab and puts the caret at the end of its composer, where the new text is. */
    const showComposer = (agentId: string): void => {
      stripRef.current.select(`agent:${agentId}`);
      requestAnimationFrame(() => {
        focusBodyRef.current(`agent:${agentId}`);
        requestAnimationFrame(() => {
          const box = bodiesRef.current?.querySelector<HTMLTextAreaElement>(`[data-agent-body="${agentId}"] textarea`);
          if (!box) return;
          box.setSelectionRange(box.value.length, box.value.length);
          box.scrollTop = box.scrollHeight;
        });
      });
    };
    return {
      terminalTabs,
      terminalHostNote,
      agentTabs: () =>
        stripRef.current.tabs
          .filter((t) => t.type === 'agent' && !t.pending)
          .map((t) => ({ agentId: t.key.id, label: t.label, harness: t.harness ?? null })),
      activeTerminalLabel: () => {
        const tabs = stripRef.current.tabs;
        return (tabs.find((t) => t.id === stripRef.current.activeId && t.type === 'terminal') ?? tabs.find((t) => t.type === 'terminal'))
          ?.label ?? null;
      },
      canStartAgent: () => agentPathRef.current !== null,
      subscribe: (listener) => {
        handoffListeners.current.add(listener);
        return () => void handoffListeners.current.delete(listener);
      },
      agentDirectory,
      async typeInTerminal(target, text, source) {
        const checked = checkCommandForTyping(text);
        if (!checked.ok) return refused('refused', checked.message);
        // Everything after an await reads the strip only while this project still shows: this component
        // instance is shared across projects, so `stripRef.current` becomes the NEXT project's strip.
        const strip = (): UnifiedStrip | null => (live() ? stripRef.current : null);
        const first = strip();
        if (!first) return refused('tab-gone', 'The project changed before the text could be typed.');
        // Read before anything is awaited: the host this hand-off comes from.
        const sourceHostId = sourceHostOf(source);
        if (sourceHostId === null) {
          return refused('unavailable', 'The agent this command comes from is not open any more, so nothing was typed.');
        }
        const SWITCHED = 'You switched projects while the new terminal opened. It was left open in the original project and nothing was typed.';
        let tabId: string;
        if (target === 'new' && sourceHostId !== homeHostIdRef.current) {
          // The agent runs on another of the project's hosts: main creates the terminal there, in the agent's folder.
          const dir = source ? agentDirectory(source.agentId) : null;
          if (!dir) {
            return refused('unavailable', `The agent’s folder is not known, so a terminal was not opened on ${hostNameOf(sourceHostId)}.`);
          }
          const outcome = await createTerminalAt(projectId, sourceHostId, dir, live).catch(
            (e: unknown): { ok: false; message: string } => ({ ok: false, message: ipcErrorText(e) }),
          );
          if (!outcome.ok) return refused('failed', outcome.message);
          if (!live()) return refused('failed', SWITCHED);
          const listed = outcome.created.tabId ?? (await tabWhenListed(projectId, outcome.created, 4000));
          if (!live()) return refused('failed', SWITCHED);
          // Its strip tab carries the record (the presence it is typed through) a beat after main answered.
          const shown = listed ? await waitFor(() => (strip()?.tabs.some((t) => t.id === listed && usable(t)) ? listed : live() ? null : listed), 4000) : null;
          if (!shown) return refused('failed', 'The new terminal tab did not appear.');
          tabId = shown;
        } else if (target === 'new') {
          const before = new Set(terminalTabs().map((t) => t.id));
          const dir = source ? agentDirectory(source.agentId) : null;
          try {
            await first.create('terminal', dir ? { directory: dir } : undefined);
          } catch (e) {
            return refused('failed', ipcErrorText(e));
          }
          const created = await waitFor(() => {
            const s = strip();
            if (!s) return 'switched' as const;
            return (
              // A terminal on the project folder's host only: that is where this create opens it.
              s.tabs.find((t) => t.type === 'terminal' && t.backend !== 'host' && !before.has(t.id) && s.termReady)?.id ?? null
            );
          }, 4000);
          if (created === 'switched') return refused('failed', SWITCHED);
          if (!created) return refused('failed', 'The new terminal tab did not appear.');
          tabId = created;
        } else {
          tabId = target.tabId;
        }
        const cur = strip();
        const tab = cur?.tabs.find((t) => t.id === tabId && t.type === 'terminal');
        if (!cur || !tab || tab.key.kind !== 'terminal' || !usable(tab)) {
          return refused('tab-gone', target === 'new' && !live() ? SWITCHED : 'That terminal tab was closed. Choose another one.');
        }
        // Checked at the moment of sending, whatever the chooser listed: only a terminal on the source's host.
        const tabHostId = hostOfTab(tab);
        if (tabHostId !== sourceHostId) {
          return refused(
            'refused',
            `That terminal is on ${hostNameOf(tabHostId)} and this command is for ${hostNameOf(sourceHostId)}. Choose a terminal tab on ${hostNameOf(sourceHostId)}.`,
          );
        }
        // A tab that is not on the project folder's host is typed through its own presence, named by main's record.
        const record =
          tab.key.backend === 'host' ? recordOfTab(selectTerminalWindows(projectId)(useTerminalWindowsStore.getState()), tab.id) : null;
        const away = record?.backendRef ? { scopeId: record.scopeId, paneKey: record.backendRef } : undefined;
        const result = await typeAtPrompt(
          projectId,
          tab.key,
          checked.text,
          () => {
            // Showing the tab is for the project on screen only: after a switch it would select a tab here.
            strip()?.select(tabId);
          },
          away,
        );
        if (!result.ok) return result;
        // The user may have switched project while this ran: the text was typed where it was addressed,
        // but nothing may be selected or focused on the project now on screen.
        if (live() && stripRef.current.tabs.some((t) => t.id === tabId)) selectAndFocusRef.current(tabId);
        return result;
      },
      async attachToAgent(target, block) {
        if ('newHarness' in target) {
          if (agentPathRef.current === null) return refused('unavailable', 'This project has no directory to start an agent session in.');
          const dir = await stripRef.current.launchDirectory();
          const cwd = dir ?? defaultDirectoryRef.current;
          if (!cwd || !live()) return refused('unavailable', 'There is no directory to start a session in.');
          // The pending tab shows the disclosure (or starts at once when consented); the draft follows it.
          const id = openPendingAgent(projectId, target.newHarness, cwd);
          useDraftStore.getState().append(projectId, id, block);
          return { ok: true };
        }
        const tab = stripRef.current.tabs.find((t) => t.type === 'agent' && !t.pending && t.key.id === target.agentId);
        if (!tab) return refused('tab-gone', 'That agent tab was closed. Choose another one.');
        useDraftStore.getState().append(projectId, target.agentId, block);
        if (live()) showComposer(target.agentId);
        return { ok: true };
      },
    };
  }, [projectId]);
  useEffect(() => registerHandoffHost(projectId, handoffHostImpl), [projectId, handoffHostImpl]);
  const askRequest = useAskAgentStore((st) => (st.request?.projectId === projectId ? st.request : null));
  // A request left over from another project's view never opens here.
  useEffect(() => () => useAskAgentStore.getState().close(), [projectId]);

  /**
   * `focusNewTabRef` is set while a terminal tab this workspace just created is awaited as the shown tab: the tab's
   * id when main named it (`tabId`), else the terminal tabs that existed when it was asked for (`before`: the first
   * shown terminal tab that was not among them is it). Its body shows a beat after the create resolves (from an
   * agent tab the terminal body is still hidden then), so focus follows the tab once it is the shown one.
   */
  /** Focus may move only when nothing else holds it: the page body, or somewhere inside this workspace. */
  const focusIsFree = (): boolean => {
    const at = document.activeElement;
    return !at || at === document.body || !!rootRef.current?.contains(at) || !!headerSlotRef.current?.contains(at);
  };
  const focusIsFreeRef = useRef(focusIsFree);
  focusIsFreeRef.current = focusIsFree;
  useEffect(() => {
    const awaited = focusNewTabRef.current;
    if (!awaited || activeTab?.type !== 'terminal') return;
    if ('tabId' in awaited ? activeTab.id !== awaited.tabId : awaited.before.has(activeTab.id)) return;
    clearFocusNewTab();
    const id = activeTab.id;
    // The user may have moved on to another panel while the backend caught up, or before the frame ran: never take
    // focus from it (checked again inside the frame, REL-015).
    if (focusIsFree()) {
      requestAnimationFrame(() => {
        if (focusIsFreeRef.current()) focusBodyRef.current(id);
      });
    }
  }, [activeTab, clearFocusNewTab]);
  useEffect(() => {
    clearFocusNewTab();
  }, [projectId, clearFocusNewTab]);
  useEffect(() => clearFocusNewTab, [clearFocusNewTab]);
  /** Stop a focus wait that never ends (the tab never became the shown one): a later unrelated tab must not take focus. */
  const lapseFocusNewTab = useCallback((): void => {
    if (focusNewTabTimer.current) clearTimeout(focusNewTabTimer.current);
    focusNewTabTimer.current = setTimeout(clearFocusNewTab, FOCUS_NEW_TAB_MS);
  }, [clearFocusNewTab]);
  /**
   * Show the terminal tab main created and give it the keyboard once it is the shown tab, unless the user moved on
   * to another panel meanwhile (checked again inside the frame, REL-015).
   */
  const showCreatedTab = useCallback(
    (tabId: string): void => {
      if (stripRef.current.activeId === tabId) {
        // Already the shown tab: no change will run the effect above.
        clearFocusNewTab();
        if (focusIsFreeRef.current()) {
          requestAnimationFrame(() => {
            if (projectRef.current === projectId && focusIsFreeRef.current()) focusBodyRef.current(tabId);
          });
        }
        return;
      }
      focusNewTabRef.current = { tabId };
      lapseFocusNewTab();
      // The strip shows a saved agent tab (or the tab the user chose meanwhile) over the terminal the daemon
      // shows: name the new tab.
      useWorkspaceTabsStore.getState().setActive(projectId, tabId);
    },
    [projectId, clearFocusNewTab, lapseFocusNewTab],
  );
  /**
   * Connect this project's presence on `hostId`: the attach a create does, with no window made (`connectOnly`).
   * The SAME call for every host, the project folder's included; main decides and the presence store hears the
   * outcome. Resolves to main's refusal, or null once the presence is connected.
   */
  const connectPresence = useCallback(
    (hostId: string, directory: string) => reconnectPresence(projectId, hostId, directory),
    [projectId],
  );
  /**
   * Open a terminal on `hostId` in `directory` and show it: main creates it and answers with the window
   * (windows/createTerminal.ts). Resolves to why it was refused, or null. Nothing is shown or selected once the
   * user left the project.
   */
  const openTerminalAt = useCallback(
    async (hostId: string, directory: string): Promise<string | null> => {
      setCreateError(null);
      // A host whose presence is not connected: the tab is accepted and waits (never a refusal to "reconnect
      // first"). It shows that host's offline card; the terminal is created once the presence is connected.
      const scopeId = presenceScopeId(projectId, hostId, homeHostIdRef.current);
      if (usePresenceStore.getState().statuses[scopeId]?.state !== 'connected') {
        const waiting = useWaitingTabsStore.getState().add(projectId, hostId, directory);
        useWorkspaceTabsStore.getState().setActive(projectId, waiting.id);
        // Ask for the host at once (the attach a create does, no window made); the card says how it goes.
        void connectPresence(hostId, directory).then(
          (refusal) => {
            if (refusal && refusal.reason !== 'host-not-connected' && refusal.reason !== 'directory-missing') {
              // Not a host that is down: nothing will ever connect it (an unknown host or project).
              useWaitingTabsStore.getState().setPhase(projectId, waiting.id, 'ended', refusal.message);
            }
          },
          () => undefined,
        );
        return null;
      }
      const outcome = await createTerminalAt(projectId, hostId, directory, () => projectRef.current === projectId).catch(
        (e: unknown) => ({ ok: false as const, message: ipcErrorText(e) }),
      );
      if (!outcome.ok) return outcome.message;
      if (projectRef.current !== projectId) return null;
      if (outcome.created.tabId) showCreatedTab(outcome.created.tabId);
      else {
        // The read after the create failed: the tab is shown when a listing names it.
        void tabWhenListed(projectId, outcome.created, FOCUS_NEW_TAB_MS).then((tabId) => {
          if (tabId && projectRef.current === projectId) showCreatedTab(tabId);
        });
      }
      return null;
    },
    [projectId, showCreatedTab, connectPresence],
  );
  /**
   * A waiting tab whose host is connected now: main is asked for its terminal, which takes the tab's place in the
   * strip (and the selection, when the waiting tab was the shown one). A refusal (the folder is missing on that
   * host) ends the tab with the reason. The phase moves synchronously, so one tab is never asked for twice.
   */
  const openWaitingTab = useCallback(
    async (tabId: string): Promise<void> => {
      const waitingOf = (): ReturnType<typeof waitingTabOf> =>
        waitingTabOf(selectWaitingTabs(projectId)(useWaitingTabsStore.getState()), tabId);
      const tab = waitingOf();
      if (!tab || tab.phase !== 'waiting') return;
      useWaitingTabsStore.getState().setPhase(projectId, tabId, 'opening');
      const outcome = await createTerminalAt(projectId, tab.hostId, tab.directory, () => projectRef.current === projectId).catch(
        (e: unknown) => ({ ok: false as const, message: ipcErrorText(e) }),
      );
      if (!outcome.ok) {
        useWaitingTabsStore.getState().setPhase(projectId, tabId, 'ended', outcome.message);
        return;
      }
      const place = (createdId: string | null): void => {
        const wasShown = useWorkspaceTabsStore.getState().byProject[projectId]?.active === tabId;
        // The terminal takes the waiting tab's slot (and the selection it held).
        if (createdId) useWorkspaceTabsStore.getState().replaceKey(projectId, tabId, createdId);
        useWaitingTabsStore.getState().remove(projectId, tabId);
        if (createdId && wasShown && projectRef.current === projectId) showCreatedTab(createdId);
      };
      if (outcome.created.tabId) place(outcome.created.tabId);
      else place(await tabWhenListed(projectId, outcome.created, FOCUS_NEW_TAB_MS));
    },
    [projectId, showCreatedTab],
  );
  // The waiting tabs whose presence is connected (by any route: this card's Reconnect, the status bar, Hosts).
  const readyWaiting = usePresenceStore((st) =>
    waitingTabs
      .filter((w) => w.phase === 'waiting' && st.statuses[presenceScopeId(projectId, w.hostId, homeHostId)]?.state === 'connected')
      .map((w) => w.id)
      .join('\n'),
  );
  useEffect(() => {
    if (!readyWaiting) return;
    for (const id of readyWaiting.split('\n')) void openWaitingTab(id);
  }, [readyWaiting, openWaitingTab]);
  /** A create that was refused, said here (as the empty strip's body when there is no tab), or kept for the project. */
  const reportRefusal = useCallback(
    (message: string): void => {
      if (projectRef.current !== projectId) {
        postToggleNotice(projectId, message);
        return;
      }
      setCreateError(message);
      if (stripRef.current.tabs.length === 0) setStartFailure({ message, logged: false });
    },
    [projectId],
  );
  /** A new terminal at once on the active tab's host, in the active tab's folder (⌘T, the `+` button). */
  const newTerminalHere = useCallback((): void => {
    const at = hereRef.current;
    if (!at) {
      // A project with no folder of its own: the terminal backend opens the tab where it starts a shell by default.
      focusNewTabRef.current = { before: new Set(stripRef.current.tabs.filter((t) => t.type === 'terminal').map((t) => t.id)) };
      lapseFocusNewTab();
      void stripRef.current.create('terminal').catch((e: unknown) => {
        clearFocusNewTab();
        setCreateError(ipcErrorText(e));
      });
      return;
    }
    void openTerminalAt(at.hostId, at.path).then((refusal) => {
      if (refusal) reportRefusal(refusal);
    });
  }, [openTerminalAt, reportRefusal, lapseFocusNewTab, clearFocusNewTab]);
  /** Create a tab without a dialog (the ⌘T delegate, a refused move's "Open a new terminal there"). */
  const createTab = useCallback(
    (kind: 'terminal' | HarnessId): void => {
      if (kind === 'terminal') {
        newTerminalHere();
        return;
      }
      const at = hereRef.current;
      if (at && at.hostId !== homeHostIdRef.current) {
        // From a tab on another host: the session starts there, in that tab's folder (main checks the host, the
        // folder and the approval for that host). The tab opens at once and asks in the tab.
        setCreateError(null);
        openPendingAgent(projectId, kind, at.path, undefined, at.hostId);
        return;
      }
      // An agent tab opens at once and asks for the folder's approval in the tab (`onCreateAgent`).
      void stripRef.current.create(kind).catch((e: unknown) => setCreateError(ipcErrorText(e)));
    },
    [projectId, newTerminalHere],
  );
  /** The New agent dialog (⇧⌘T, "New agent…"), starting from the active tab's folder. */
  const openAgentDialog = useCallback((): void => {
    if (!agentPathRef.current) {
      setCreateError('This project has no directory to start an agent session in.');
      return;
    }
    setCreateError(null);
    const at = hereRef.current;
    // The dialog starts from the active tab's host and folder (a path is a path on that host).
    setLauncherDir(at ? at.path : defaultDirectoryRef.current);
    setLauncherHost(at ? at.hostId : null);
    setLauncherHarness(null);
    setLauncherOpen(true);
  }, []);
  /**
   * A tab's "New <kind> in…": the same work elsewhere. The agent dialog with that tab's harness chosen, or the
   * terminal's Host and Folder dialog, starting from the tab's own host and folder. Nothing moves.
   */
  const openNewLike = useCallback((id: string): void => {
    const tab = stripRef.current.tabs.find((t) => t.id === id);
    if (!tab) return;
    setCreateError(null);
    const hostId = tab.host?.hostId ?? homeHostIdRef.current;
    const path = tab.directory ?? (hostId === homeHostIdRef.current ? defaultDirectoryRef.current : null) ?? '';
    if (tab.type === 'agent' && tab.harness) {
      if (!agentPathRef.current) {
        setCreateError('This project has no directory to start an agent session in.');
        return;
      }
      setLauncherDir(path);
      setLauncherHost(hostId);
      setLauncherHarness(tab.harness);
      setLauncherOpen(true);
      return;
    }
    setNewTerminal({ hostId, path });
  }, []);
  /** "New terminal in another folder…": the Host and Folder controls, starting from the active tab's. */
  const openNewTerminalIn = useCallback((): void => {
    setCreateError(null);
    setNewTerminal(hereRef.current ?? { hostId: homeHostIdRef.current, path: defaultDirectoryRef.current ?? '' });
  }, []);
  // The mux panel's new-tab shortcut (primary+T) delegates here.
  useEffect(() => registerUnifiedCreate(projectId, () => createTab('terminal')), [projectId, createTab]);
  // A refused move's "Open a new terminal there" opens its tab here once this project is connected.
  useEffect(() => (connected ? registerUnifiedNewTab(projectId, (kind) => createTab(kind)) : undefined), [projectId, connected, createTab]);

  // ---- Moving a window to another project ----
  /**
   * Run a move of tab `id`; once main moved it (and the stores were read again), the strip selects the moved tab's
   * neighbour when it was the shown one, as a close does. The user stays in this project. The move can take seconds
   * (a remote host), so the neighbour takes the keyboard only when nothing else holds it and the keyboard is not in
   * the All projects area; `fromDialog`: the Move to project dialog (modal) holding it counts as free.
   */
  const afterMoved = useCallback(
    (id: string, snapshot: { wasActive: boolean; next: string | null }, fromDialog = false): void => {
      if (projectRef.current !== projectId || !snapshot.wasActive) return;
      const next = snapshot.next && stripRef.current.tabs.some((t) => t.id === snapshot.next) ? snapshot.next : null;
      if (next) {
        const inDialog = fromDialog && document.activeElement?.closest('[role="dialog"]') != null;
        if ((focusIsFreeRef.current() || inDialog) && mayTakeFocusAutomatically()) selectAndFocusRef.current(next);
        else stripRef.current.select(next);
      } else if (stripRef.current.activeId === id) useWorkspaceTabsStore.getState().setActive(projectId, null);
    },
    [projectId],
  );
  const neighbourOf = (id: string): { wasActive: boolean; next: string | null } => {
    const { tabs, activeId: cur } = stripRef.current;
    const at = tabs.findIndex((t) => t.id === id);
    return { wasActive: cur === id, next: (tabs[at + 1] ?? tabs[at - 1])?.id ?? null };
  };
  const neighbourOfRef = useRef(neighbourOf);
  neighbourOfRef.current = neighbourOf;
  const movingNeighbour = useRef<{ wasActive: boolean; next: string | null }>({ wasActive: false, next: null });
  // A tab dropped on a project tab (windowDrag.ts): the same move, its outcome told in a toast (never silently).
  useEffect(
    () =>
      registerWindowMover(projectId, (tabId, targetProjectId) => {
        const tab = stripRef.current.tabs.find((t) => t.id === tabId);
        if (!tab) {
          // A drop never fails silently: the tab closed (or moved) while it was dragged.
          showToast({ tone: 'error', message: 'The window was not moved.', detail: 'That tab is no longer there.' });
          return;
        }
        const snapshot = neighbourOfRef.current(tabId);
        // "Choose another project" (the target cannot take it) opens the Move to project dialog for the tab.
        const chooseAnother = (): void => {
          if (projectRef.current !== projectId) return;
          const now = stripRef.current.tabs.find((t) => t.id === tabId);
          if (!now) return;
          movingNeighbour.current = neighbourOfRef.current(tabId);
          setMoving(now);
        };
        void moveByDrop(projectId, tab, targetProjectId, chooseAnother).then((r) => {
          if (r.ok) afterMoved(tabId, snapshot);
        });
      }),
    [projectId, afterMoved],
  );
  const moveMenu = useCallback(
    (tab: StripTab): { disabled?: string } | null => {
      // A tab that waits for its host is no window yet: there is nothing to move.
      if (tab.waiting) return null;
      const avail = moveAvailability(projectId, tab);
      if (!avail.offered) return null;
      return avail.disabled ? { disabled: avail.disabled } : {};
    },
    [projectId],
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  // The create shortcuts (see tabShortcuts.ts) wherever the window has the keyboard and nothing else owns it
  // (`windowOwnsCreateChord`: also with nothing focused, from the panel host root, from another panel): primary+T
  // opens a terminal at once, primary+Shift+T the New agent dialog. Inside the terminal scope the mux panel owns
  // primary+T (and delegates here); never from a text field, a menu, the All projects area or with a dialog open.
  // This workspace stays mounted while its panel is a background tab or behind a maximized group, so the panel is
  // brought on screen first (`showPanel`; one already on screen is left as it is): what the key opens is seen.
  useEffect(() => {
    const isMac = isMacPlatform();
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing) return;
      const action = matchTabShortcut(e, isMac);
      if (!action) return;
      // A key the agent message box takes (Ctrl+T is its transpose where that key is switched on).
      if (composerClaims(e)) return;
      if (!rootRef.current || !windowOwnsCreateChord(e.target, rootRef.current)) return;
      if (action === 'new-terminal' && isTerminalKeyboardTarget(e.target)) return;
      e.preventDefault();
      e.stopPropagation();
      useWorkspaceControlsStore.getState().showPanel(PanelIds.terminal);
      if (action === 'new-terminal') newTerminalHere();
      else openAgentDialog();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [newTerminalHere, openAgentDialog]);
  // ⌘⇧[ / ⌘⇧] anywhere in this workspace OUTSIDE the terminal shortcut scope (an agent body, the
  // strip), where no terminal handler listens. Inside the scope the mux panel handles them (and delegates
  // to `cycle`).
  /**
   * primary+W with focus in the active agent tab's own body closes that tab through the strip's close (`requestClose`:
   * it asks first while a turn or an approval is pending). The menu's Close Window never closes the main window, so
   * without this the key did nothing there. A dialog's keys, a held key and IME composition are left alone.
   */
  const closeAgentTabKey = (e: React.KeyboardEvent): boolean => {
    if (e.defaultPrevented || e.repeat || e.nativeEvent.isComposing || e.shiftKey || e.altKey) return false;
    const mac = navigator.platform.toUpperCase().includes('MAC');
    if (!(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey) || e.key.toLowerCase() !== 'w') return false;
    if (activeTab?.type !== 'agent' || isModalDialogOpen() || !(e.target instanceof Element)) return false;
    const body = e.target.closest('[data-agent-body]');
    if (!body || body.getAttribute('data-agent-body') !== activeTab.key.id || !e.currentTarget.contains(body)) return false;
    e.preventDefault();
    e.stopPropagation();
    requestClose(activeTab.id);
    return true;
  };
  const onWorkspaceKeyDown = (e: React.KeyboardEvent): void => {
    if (closeAgentTabKey(e)) return;
    if (e.defaultPrevented || !e.shiftKey || e.altKey) return;
    // A dialog's keys reach this handler through React's portal bubbling: they are the dialog's own
    // (its Tab and Escape stay inside it), never a chord for the tabs behind it.
    const inside = e.currentTarget.contains(e.target as Node) || !!headerSlot?.contains(e.target as Node);
    if (!inside || isModalDialogOpen()) return;
    if (e.code !== 'BracketLeft' && e.code !== 'BracketRight') return;
    const primary = navigator.platform.toUpperCase().includes('MAC') ? e.metaKey : e.ctrlKey;
    if (!primary || e.target instanceof HTMLInputElement) return;
    if (isTerminalKeyboardTarget(e.target)) return;
    e.preventDefault();
    e.stopPropagation();
    cycle(e.code === 'BracketLeft' ? -1 : 1);
  };

  // The terminal body shows unless an agent tab is active (also while the strip is empty/loading). An agent in a
  // terminal window's split is shown inside the terminal body, but the selected tab is the agent: its composer
  // takes the focus, never the window's last terminal pane.
  const agentFocused = activeTab?.type === 'agent' ? activeTab : null;
  usePanelFocusOverride(() => {
    if (agentFocused) {
      const prompt = bodiesRef.current?.querySelector<HTMLTextAreaElement>(
        `[data-agent-body="${agentFocused.key.id}"] textarea`,
      );
      prompt?.focus();
    } else {
      window.dispatchEvent(new Event(FOCUS_TERMINAL_EVENT));
    }
  });

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col bg-bg" onKeyDown={onWorkspaceKeyDown}>
      <PanelHeaderActions label="Terminal tabs" fill>
        <UnifiedTabStrip
          tabs={strip.tabs}
          // The pane actions act on the terminal body: shown only while it is (not behind an agent tab).
          actionsNode={agentActive ? null : stripActions}
          activeId={strip.activeId}
          onSelect={selectAndFocus}
          onClose={requestClose}
          onRename={(id, name) =>
            void strip.rename(id, name).catch((e: unknown) => setCreateError(ipcErrorText(e)))
          }
          onMove={strip.move}
          projectId={projectId}
          moveMenu={moveMenu}
          onMoveToProject={(id) => {
            const tab = strip.tabs.find((t) => t.id === id);
            if (!tab) return;
            movingNeighbour.current = neighbourOf(id);
            setMoving(tab);
          }}
          onNewTerminal={newTerminalHere}
          onNewTerminalIn={openNewTerminalIn}
          onNewLike={openNewLike}
          {...(projectPath
            ? { onNewAgent: openAgentDialog }
            : { agentsDisabledReason: 'This project has no directory to start an agent session in.' })}
          {...(projectPath && besideTargetOf(strip.activeId)
            ? {
                onCreateAgentBeside: (harness: HarnessId) => {
                  const paneId = besideTargetOf(strip.activeId);
                  if (!paneId) return;
                  void strip
                    .launchDirectory()
                    .then((dir) => {
                      if (projectRef.current !== projectId) return;
                      const cwd = dir ?? defaultDirectory;
                      if (!cwd) return setCreateError('This project has no directory to start an agent session in.');
                      setCreateError(null);
                      openPendingAgent(projectId, harness, cwd, { paneId, direction: 'horizontal' });
                    })
                    .catch((e: unknown) => {
                      if (projectRef.current === projectId) setCreateError(ipcErrorText(e));
                    });
                },
              }
            : {})}
        />
      </PanelHeaderActions>
      {createError && !(startFailure?.message === createError && strip.tabs.length === 0) ? (
        <div role="alert" className="border-b border-edge px-2 py-1 text-xs text-removed">
          {createError}
        </div>
      ) : null}
      {strip.listError ? (
        <div role="alert" data-strip-list-error className="border-b border-edge px-2 py-1 text-xs text-removed">
          The terminal tabs could not be read ({strip.listError}). Agent tabs are unaffected.
        </div>
      ) : null}
      {tuiLink && termActive ? (
        <HarnessTerminalBar
          link={tuiLink}
          busy={(!!tuiLink.sessionId && toggling.has(tuiLink.sessionId)) || (!!resumeKey && toggling.has(resumeKey))}
          // The switch back was built for a project folder on this computer (its roll-back included).
          {...(rootPath !== null && !offHomeActive
            ? { onSwitchToNative: () => runSwitch(() => switchToNative(twoViewsHost, termActive.id)) }
            : {})}
          {...(resumeKey
            ? {
                onResume: () => runSwitch(() => resumeHarnessWindow(resumeScope, resumeKey, projectId)),
              }
            : {})}
        />
      ) : null}
      <div ref={bodiesRef} className="relative min-h-0 flex-1">
        <div
          id="ut-panel-terminal"
          role="tabpanel"
          aria-labelledby={termLabelTab ? stripTabDomId(termLabelTab.id) : undefined}
          className={cn('absolute inset-0', (agentActive || offHomeActive) && 'hidden')}
          data-terminal-body
        >
          <StripActionsSlotProvider value={stripActions}>
            <TerminalPanel hideTabStrip active={!offHomeActive} />
          </StripActionsSlotProvider>
        </div>
        {/* One body per attachment of the project to another host, mounted once and hidden unless its window
            is the shown tab. The scope id never reaches the DOM (it holds a NUL). */}
        {offHomeScopes.map((scope) => {
          const shown = offHomeRecord?.scopeId === scope.scopeId;
          const gone = shown && offHomeWindow !== 'shown';
          return (
            <div
              key={scope.scopeId}
              role="tabpanel"
              aria-labelledby={shown && offHomeActive ? stripTabDomId(offHomeActive.id) : undefined}
              className={cn('absolute inset-0', (!shown || gone) && 'hidden')}
              data-terminal-scope={scope.hostId}
            >
              <ScopedTerminalPanel scopeId={scope.scopeId} active={shown && offHomeLive && !gone} />
            </div>
          );
        })}
        {/* ONE offline card for every tab, by the presence of the shown tab: a tab on the project folder's host and
            a tab on any other host get the same card and the same Reconnect. An agent tab's own body says its link. */}
        {waitingActive && !waitingCard ? (
          <div className="absolute inset-0 z-10 bg-bg">
            <WaitingTabBody
              phase={waitingActive.phase === 'ended' ? 'ended' : 'opening'}
              {...(waitingActive.message !== undefined ? { message: waitingActive.message } : {})}
              hostName={activeHostName}
              directory={waitingActive.directory}
              onClose={() => requestClose(waitingActive.id)}
            />
          </div>
        ) : cardShown ? (
          <div className="absolute inset-0 z-10 bg-bg">
            <OfflineCard
              hostId={activeHostId}
              scopeId={activeScopeId}
              {...(waitingActive
                ? { waitingFor: `A new terminal in ${waitingActive.directory} opens here when ${activeHostName} is connected.` }
                : agentWaiting?.pending
                  ? {
                      waitingFor:
                        agentWaiting.pending.view === 'terminal'
                          ? `A new ${agentWaiting.title} session in ${agentWaiting.pending.cwd} opens here in a terminal when ${activeHostName} is connected.`
                          : `A new ${agentWaiting.title} session in ${agentWaiting.pending.cwd} starts here when ${activeHostName} is connected.`,
                    }
                  : {})}
              others={strip.tabs
                .filter((t) => t.id !== activeTab?.id && (t.host ? t.host.hostId === activeHostId : activeHostId === homeHostId))
                .map((t) => t.label)}
              onReconnect={() =>
                connectPresence(activeHostId, here?.hostId === activeHostId ? here.path : folderForPresence(projectId, activeHostId)).then(
                  (refusal) => refusal?.message ?? null,
                )
              }
            />
          </div>
        ) : offHomeActive && offHomeWindow !== 'shown' ? (
          <div className="absolute inset-0 z-10 bg-bg">
            <EndedWindowBody phase={offHomeWindow} hostName={activeHostName} onClose={() => requestClose(offHomeActive.id)} />
          </div>
        ) : null}
        {/* One body per agent placed in a split, mounted once and shown wherever its pane is in the pane tree. An
            agent whose tab is gone (closed; main's next report drops it) mounts no body: never a ghost in the split. */}
        {[...strip.placement.inSplit].filter((agentId) => slice.tabs.some((t) => t.agentId === agentId)).map((agentId) => (
          <InSplitAgentHost key={agentId} projectId={projectId} agentId={agentId} />
        ))}
        {/* An agent-capable project also waits for the registry read (a failed read counts as read): a host it lists would be a tab. */}
        {muxLoadError && !strip.termReady && !agentActive && !offHomeActive ? (
          <div className="absolute inset-0 z-10 bg-bg" data-terminal-start-failed>
            {/* Retry forgets the failure; the panel's next topology read (every half second) proves it or records it again. */}
            <TerminalFailedState
              reason={muxLoadError}
              logged
              projectId={projectId}
              onRetry={() => useMuxTopologyStore.getState().clearLoadError(projectId)}
            />
          </div>
        ) : strip.termReady && (!projectPath || slice.loaded || listFailed) && strip.tabs.length === 0 && startFailure ? (
          <div className="absolute inset-0 z-10 bg-bg" data-empty-strip>
            <TerminalFailedState
              reason={startFailure.message}
              logged={startFailure.logged}
              projectId={projectId}
              onRetry={() => {
                setStartFailure(null);
                setCreateError(null);
                newTerminalHere();
              }}
            />
          </div>
        ) : strip.termReady && (!projectPath || slice.loaded || listFailed) && strip.tabs.length === 0 ? (
          <div
            className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-bg p-4"
            data-empty-strip
          >
            <div className="text-[13px] text-fg-strong">No tabs yet</div>
            <div className="text-xs text-dim">Start a terminal or an agent session in this project.</div>
            <div className="flex flex-wrap justify-center gap-2">
              <Button size="lg" variant="primary" onClick={newTerminalHere}>
                New terminal
              </Button>
              {/* The same three ways to open a tab as the strip's + and its menu. */}
              <Button
                size="lg"
                disabled={!projectPath}
                title={projectPath ? undefined : 'This project has no directory to start an agent session in.'}
                onClick={openAgentDialog}
              >
                New agent…
              </Button>
              <Button size="lg" onClick={openNewTerminalIn}>
                New terminal in another folder…
              </Button>
            </div>
          </div>
        ) : null}
        {slice.tabs.filter((tab) => !strip.placement.inSplit.has(tab.agentId)).map((tab) => {
          const active = agentActive?.key.id === tab.agentId;
          return (
            <div
              key={tab.agentId}
              id={`ut-panel-agent-${tab.agentId}`}
              role="tabpanel"
              aria-labelledby={stripTabDomId(`agent:${tab.agentId}`)}
              className={cn('absolute inset-0', !active && 'hidden')}
              data-agent-body={tab.agentId}
            >
              {tab.pending ? (
                <PendingAgentBody projectId={projectId} tab={tab} active={active} />
              ) : strip.placement.ended.has(tab.agentId) ? (
                <EndedAgentBody projectId={projectId} agentId={tab.agentId} />
              ) : (
                <AgentPane
                  projectId={projectId}
                  agentId={tab.agentId}
                  active={active}
                  // The harness terminal view opens in the project folder's own terminal body: a session on another
                  // host, or of a remote project folder, has the native view only.
                  {...(rootPath !== null && support.open && !agentFacts?.[tab.agentId]?.launchProfile && !tab.hostId && tab.harness && harnessSwitchesViews(tab.harness)
                    ? {
                        twoViews: {
                          onSwitch: () => requestSwitchToTui(tab.agentId),
                          busy: (() => { const sid = bySlot[agentSlotKey(projectId, tab.agentId)]?.view.session?.sessionId ?? tab.sessionId; return !!sid && toggling.has(sid); })(),
                          label: 'Switch to the harness terminal view',
                        },
                      }
                    : {})}
                  onClosed={() => useHarnessStore.getState().removeTab(projectId, tab.agentId)}
                />
              )}
            </div>
          );
        })}
      </div>
      {projectPath ? (
        <AgentLauncher
          key={projectId}
          projectId={projectId}
          controlled={{ open: launcherOpen, onOpenChange: setLauncherOpen }}
          initialDirectory={launcherDir}
          initialHost={launcherHost}
          initialHarness={launcherHarness}
          hosts={hostChoices}
          onCreated={(agentId, title, harness, cwd, hostId) => {
            useHarnessStore
              .getState()
              .addTab(projectId, { agentId, title, harness, sessionId: null, cwd, ...(hostId ? { hostId } : {}) }, true);
            useWorkspaceTabsStore.getState().setActive(projectId, `agent:${agentId}`);
          }}
          // A host that is not connected: the tab opens at once and waits for it (agent/pendingAgent.ts).
          onWait={(harness, hostId, cwd) => openPendingAgent(projectId, harness, cwd, undefined, hostId)}
          // "Open in terminal" on such a host: the same waiting tab, which opens the harness in a terminal there.
          onWaitInTerminal={(harness, hostId, cwd) => openPendingAgent(projectId, harness, cwd, undefined, hostId, 'terminal')}
          shownSessions={shown}
          onShow={(tabId) => strip.select(tabId)}
          tabFolder={here}
          projectFolders={projectFolders}
          {...(support.open ? { onOpenInTerminal: openInTerminal } : {})}
          // Another host is asked at the create: main checks its daemon, approval and executable.
          onOpenInTerminalOnHost={(harness, hostId, cwd, sessionId, title) =>
            openHarnessTerminalOnHost(
              projectId,
              hostId,
              harnessSpec(harness, cwd, sessionId),
              title,
              () => projectRef.current === projectId,
              showCreatedTab,
            )
          }
        />
      ) : null}
      <MoveToProjectDialog
        open={moving !== null}
        onOpenChange={(next) => {
          if (!next) setMoving(null);
        }}
        projectId={projectId}
        tab={moving}
        onMoved={(result) => {
          const tab = moving;
          if (!tab) return;
          toastMoved(result, tab.label);
          afterMoved(tab.id, movingNeighbour.current, true);
        }}
      />
      <NewTerminalDialog
        open={newTerminal !== null}
        onOpenChange={(next) => {
          if (!next) setNewTerminal(null);
        }}
        projectId={projectId}
        defaults={newTerminal ?? { hostId: homeHostId, path: defaultDirectory ?? '' }}
        hosts={hostChoices}
        tabFolder={here}
        projectFolders={projectFolders}
        onCreate={openTerminalAt}
        onOpened={() => {
          // The dialog had the keyboard while the tab opened: hand it to the terminal that now shows.
          const id = stripRef.current.activeId;
          if (id && projectRef.current === projectId) requestAnimationFrame(() => focusBodyRef.current(id));
        }}
      />
      {askRequest ? (
        <AskAgentChooser key={askRequest.seq} request={askRequest} onClose={() => useAskAgentStore.getState().close()} />
      ) : null}
      <ConfirmDialog
        open={switchAsk !== null}
        onOpenChange={(next) => {
          if (!next) setSwitchAsk(null);
        }}
        title={`Switch “${switchAsk?.label ?? ''}” to the terminal view?`}
        keepLabel="Keep"
        confirmLabel="Switch and end the native session"
        onConfirm={() => {
          const ask = switchAsk;
          setSwitchAsk(null);
          if (ask) runSwitch(() => switchToTui(twoViewsHost, ask.agentId));
        }}
      >
        It has a turn running or a request waiting. Switching ends the native session: the turn is stopped and a
        pending approval or question is declined. The conversation stays with the harness and continues in a
        terminal tab.
      </ConfirmDialog>
      <ConfirmDialog
        open={closing !== null}
        onOpenChange={(next) => {
          if (!next && !closeBusy) setClosing(null);
        }}
        busy={closeBusy}
        title={`Close “${closing?.label ?? ''}”?`}
        keepLabel="Keep"
        confirmLabel={
          closing?.kind === 'forget'
            ? closeBusy
              ? 'Closing…'
              : 'Close tab'
            : closing?.kind === 'agent'
              ? closeBusy
                ? 'Ending…'
                : 'End session and close tab'
              : closeBusy
                ? 'Ending…'
                : 'End harness and close tab'
        }
        onConfirm={confirmClose}
      >
        {closing?.kind === 'forget' ? (
          <>
            Its host is not connected, so the window cannot be ended now. Closing the tab only removes it from this
            project: the window and the programs in it may keep running on the host.
          </>
        ) : closing?.kind === 'agent' ? (
          <>
            Closing the tab ends this agent session. A turn in progress is stopped and a pending approval or question
            is declined.
          </>
        ) : (
          <>
            Closing the tab ends the harness running in it. If it is in the middle of a turn or waiting for an answer,
            that is lost. The session itself stays in the harness&rsquo;s history and can be resumed.
          </>
        )}
      </ConfirmDialog>
    </div>
  );
}
