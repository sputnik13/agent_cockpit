/**
 * The `terminal` dock panel's body: the unified tab strip on top, the tab bodies
 * below (docs/design/unified-tabs.md "Panel and bodies").
 *
 * Bodies are KEPT MOUNTED and hidden (`hidden` class = display:none) when inactive,
 * never unmounted: the terminal backend body (one for all terminal tabs; it shows its
 * own current window) and one `AgentPane` per agent tab, so a composer draft, scroll
 * position and the xterm/tmux state survive a tab switch. A hidden host measures 0x0
 * and control-mode gates client-size pushes and refresh queueing on `isHostVisible`; session-per-tab and the mux
 * fit only a non-zero container.
 *
 * Agent bodies are siblings of the terminal body, outside its
 * `data-terminal-shortcut-scope` root, so terminal shortcuts never fire in an agent.
 * Local projects only for agent tabs (agent sessions are local-only).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { HARNESS_IDS, HARNESS_LABELS, type HarnessId } from '@shared/agent/types';
import { harnessHasTerminalView } from '@shared/agent/terminalCommand';
import { agentCockpit, useProjectsStore, useSessionStore } from '../providerClient';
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
import { TerminalPanel } from '../terminal/TerminalPanel';
import { UnifiedTabStrip, newSessionLabel, stripTabDomId } from './UnifiedTabStrip';
import { flushUnifiedSelect, registerUnifiedClose, registerUnifiedCreate, registerUnifiedNewTab, registerUnifiedSelect, registerUnifiedTabNav, type UnifiedSelectOptions } from './unifiedTabNav';
import { harnessOfShortcut, isMacPlatform, matchNewWindowShortcut, matchTabShortcut } from './tabShortcuts';
import { isModalDialogOpen, isTerminalKeyboardTarget } from '../terminal/keyboardScope';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import { useUnifiedStrip, type UnifiedStrip } from './useUnifiedStrip';
import { usePanelFocusOverride } from './panelFocusContext';
import { focusRequestCard } from '../attention/requestFocus';
import { useSettingsStore } from '../settings';
import { useShownWorktree, useWorktreeStore } from '../worktree/worktreeStore';
import { useNavigationStore, useShownKey } from './navigationStore';
import { LOCAL_HOST_ID } from '@shared/hosts';
import type { TerminalWindowInfo, WindowCreateRequest, WindowCreateResult } from '@shared/windows';
import { ScopedTerminalPanel } from '../terminal/TerminalPanel';
import { muxTabActionsFor } from '../terminal/muxTabActions';
import {
  scopesOf,
  selectOpenedScopes,
  selectTerminalWindows,
  useTerminalWindowsStore,
} from '../windows/terminalWindowsStore';
import { recordOfTab, windowIdOfRecord } from '../windows/offHomeTabs';
import { useScopeStatusStore } from '../windows/scopeStatusStore';
import type { OpenedScope } from '../windows/terminalWindowsStore';
import { OfflineCard } from '../windows/OfflineCard';
import { NewWindowDialog, type NewWindowDefaults } from '../windows/NewWindowDialog';
import { MoveToProjectDialog } from '../windows/MoveToProjectDialog';
import { moveAvailability } from '../windows/windowMove';
import { moveByDrop, toastMoved } from '../windows/moveOutcome';
import { registerWindowMover } from '../windows/windowDrag';
import type { StripTab } from './useUnifiedStrip';
import { createOffHomeTerminal } from '../windows/offHomeCreate';
import { useHostsStore } from '../hosts/hostsStore';
import { worktreeForCwd } from '../changes/followCwd';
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
import { useHarnessTabsStore } from './harnessTabsStore';
import { HarnessTerminalBar } from './HarnessTerminalBar';
import {
  agentTabBusy,
  harnessSpec,
  openHarnessTerminalTab,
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

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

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
  // `forget`: a window on another host that is not connected (P4.5): closing it forgets main's record only.
  const [closing, setClosing] = useState<{ id: string; label: string; kind: 'agent' | 'terminal' | 'harness' | 'forget' } | null>(
    null,
  );
  /** The New window dialog (⇧⌘O) while open, with the defaults it opened with (the active window's host and directory). */
  const [newWindow, setNewWindow] = useState<NewWindowDefaults | null>(null);
  const [closeBusy, setCloseBusy] = useState(false);
  /** Two views: the agent tab awaiting the "a turn is running" confirmation. */
  const [switchAsk, setSwitchAsk] = useState<{ agentId: string; label: string } | null>(null);
  /** The tab whose window the Move to project dialog moves (P4.6), held while it is open. */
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
    setClosing(null);
    setCloseBusy(false);
    setSwitchAsk(null);
    setNewWindow(null);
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
  const backend = useSettingsStore((st) => st.settings.terminalBackend);
  // The mux backend could not start: its topology has never been read for this project (the panel polls it). Only
  // while the project is connected: a link that is down shows its offline state and keeps the last screen.
  const connected = useSessionStore((s) => s.statuses[projectId]?.state === 'connected');
  const muxLoadError = useMuxTopologyStore((s) =>
    backend === 'cockpit-mux' && connected ? (s.loadError[projectId] ?? null) : null,
  );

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
    void p.catch((e: unknown) => setCreateError(msg(e)));
  };
  /**
   * Strip close routing: an agent tab asks only while a turn or approval is pending;
   * a control-mode tmux tab goes through the same Force close consent its own header
   * used (closing the last one respawns a window, as the dialog says); every
   * other tab closes at once.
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
    if (tab.key.kind === 'terminal' && tab.key.backend === 'host') {
      // A window on another host (P4.5): connected, the daemon ends it at once like any mux tab; connecting or
      // reconnecting, the close is refused with the reason (`closeOffHome`); down (disconnected, failed, never
      // connected), only main's record can go and the window may keep running on the host, so the user is asked first.
      if (tab.offline) setClosing({ id, label: tab.label, kind: 'forget' });
      else reportClose(strip.close(id));
      return;
    }
    if (backend === 'control-mode') {
      setClosing({ id, label: tab.label, kind: 'terminal' });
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
        // Home tabs only: a window on another host has its own daemon, whose window ids repeat the home's (P4.5).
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
        setCreateError(msg(e));
      })
      .finally(() => setCloseBusy(false));
  };
  const activeTab = strip.tabs.find((t) => t.id === strip.activeId) ?? null;

  // ---- Windows on other hosts (step 4, P4.5) ----
  // Each attachment of the project to another host has a body of its own (the same mux panel, addressed by the
  // attachment's scope id), mounted once and hidden like every other body; the home body is hidden while one shows.
  const offHomeRecords = useTerminalWindowsStore(selectTerminalWindows(projectId));
  const openedScopes = useTerminalWindowsStore(selectOpenedScopes(projectId));
  const offHomeScopes = useMemo(
    () => (backend === 'cockpit-mux' ? scopesOf(offHomeRecords, openedScopes) : []),
    [backend, offHomeRecords, openedScopes],
  );
  const offHomeActive = activeTab?.key.kind === 'terminal' && activeTab.key.backend === 'host' ? activeTab : null;
  const offHomeRecord = offHomeActive ? recordOfTab(offHomeRecords, offHomeActive.id) : null;
  const offHomeLive = useScopeStatusStore(
    (st) => !!offHomeRecord && st.byScope[offHomeRecord.scopeId]?.status.state === 'connected',
  );
  const offHomeHostName = useHostsStore((st) =>
    offHomeRecord ? (st.hosts.find((h) => h.hostId === offHomeRecord.hostId)?.name ?? 'That host') : null,
  );
  const homeHostId = useNavigationStore((st) => st.scopes[projectId]?.home?.hostId ?? null) ?? LOCAL_HOST_ID;
  const homeHostIdRef = useRef(homeHostId);
  homeHostIdRef.current = homeHostId;
  /** "Here" when the active tab is a window on another host: that window's record and whether its host is up. */
  const offHomeHereRef = useRef<{ record: TerminalWindowInfo; live: boolean; hostName: string } | null>(null);
  offHomeHereRef.current = offHomeRecord ? { record: offHomeRecord, live: offHomeLive, hostName: offHomeHostName ?? 'That host' } : null;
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
  // With "follow terminal cwd" on, showing an agent tab selects the worktree its session directory is in,
  // as the control-mode terminal pane already does (changes/followCwd.ts). The LOCATION the panels show follows
  // the agent window by itself when they follow the active window (workspace/navigationStore.ts, step 4 P4.3);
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
  const support = useHarnessTerminalSupport(projectId, backend, rootPath !== null);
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
    termActive && termActive.key.kind === 'terminal' && termActive.key.backend !== 'host' && backend === 'cockpit-mux'
      ? termActive.key.id
      : null;
  const muxWindows = useMemo(
    () =>
      backend === 'cockpit-mux'
        ? // A window on another host (P4.5) is not the home daemon's: its id is a record id, never a window id.
          strip.tabs.flatMap((t) => (t.key.kind === 'terminal' && t.key.backend !== 'host' ? [{ tabId: t.id, windowId: t.key.id }] : []))
        : [],
    [backend, strip.tabs],
  );
  useMuxHarnessRecognition(projectId, backend, muxWindows, support.open);
  // A mux harness window is created next to an existing window of the daemon; with none (every tab was closed) the
  // create has nothing to start from, so the two-views toggle could only fail and is not offered until one exists.
  const muxHasNoSource = backend === 'cockpit-mux' && muxWindows.length === 0;
  const tuiLink = termActive ? (links?.[termActive.id] ?? null) : null;
  const resumeKey = useResumablePaneKey(projectId, activeWindowId, !!tuiLink, support.resume);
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
        .catch((e: unknown) => report(msg(e)));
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
  const focusNewTabRef = useRef<{ before: Set<string> } | null>(null);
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
  // Backend shortcut handlers (control-mode, byobu prefix, mux) delegate here.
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
    const terminalTabs = () =>
      stripRef.current.termReady
        ? stripRef.current.tabs
            // A window on another host takes no hand-off in this build (P4.5; `typeAtPrompt` refuses it too).
            .filter((t) => t.type === 'terminal' && t.backend !== 'host')
            .map((t) => ({ id: t.id, label: t.label, active: t.id === stripRef.current.activeId }))
        : [];
    const waitFor = async <T,>(read: () => T | null, ms: number): Promise<T | null> => {
      for (let waited = 0; waited <= ms; waited += 50) {
        const found = read();
        if (found !== null) return found;
        await new Promise((r) => setTimeout(r, 50));
      }
      return null;
    };
    /** An agent's working directory: its live session's, else the one its tab was opened with. */
    const agentDirectory = (agentId: string): string | null =>
      useAgentStore.getState().bySlot[agentSlotKey(projectId, agentId)]?.cwd ??
      useHarnessStore.getState().byProject[projectId]?.tabs.find((t) => t.agentId === agentId)?.cwd ??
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
        let tabId: string;
        if (target === 'new') {
          const before = new Set(terminalTabs().map((t) => t.id));
          const dir = source ? agentDirectory(source.agentId) : null;
          try {
            await first.create('terminal', dir ? { directory: dir } : undefined);
          } catch (e) {
            return refused('failed', msg(e));
          }
          const created = await waitFor(() => {
            const s = strip();
            if (!s) return 'switched' as const;
            return (
              // A home terminal only: the new tab opens at the home, never as a window on another host.
              s.tabs.find((t) => t.type === 'terminal' && t.backend !== 'host' && !before.has(t.id) && s.termReady)?.id ?? null
            );
          }, 4000);
          if (created === 'switched') {
            return refused(
              'failed',
              'You switched projects while the new terminal opened. It was left open in the original project and nothing was typed.',
            );
          }
          if (!created) return refused('failed', 'The new terminal tab did not appear.');
          tabId = created;
        } else {
          tabId = target.tabId;
        }
        const cur = strip();
        const tab = cur?.tabs.find((t) => t.id === tabId && t.type === 'terminal');
        if (!cur || !tab || tab.key.kind !== 'terminal' || !cur.termReady) {
          return refused(
            'tab-gone',
            target === 'new' && !live()
              ? 'You switched projects while the new terminal opened. It was left open in the original project and nothing was typed.'
              : 'That terminal tab was closed. Choose another one.',
          );
        }
        const result = await typeAtPrompt(projectId, tab.key, checked.text, () => {
          // Showing the tab is for the project on screen only: after a switch it would select a tab here.
          strip()?.select(tabId);
        });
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
   * Set while a terminal tab this workspace just created is awaited: the terminal tabs that existed when it was
   * asked for. The backends report the new tab a beat after the create resolves (tmux, mux), so the strip makes
   * it the shown tab later and it has no id here yet: the first shown terminal tab that was not in `before` is it.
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
    // A home create is awaited: a window on another host shown meanwhile is never it.
    if (!awaited || activeTab?.type !== 'terminal' || activeTab.backend === 'host' || awaited.before.has(activeTab.id)) return;
    clearFocusNewTab();
    const id = activeTab.id;
    // The user may have moved on to another panel while the backend caught up: never take focus from it.
    if (focusIsFree()) requestAnimationFrame(() => focusBodyRef.current(id));
  }, [activeTab, clearFocusNewTab]);
  useEffect(() => {
    clearFocusNewTab();
  }, [projectId, clearFocusNewTab]);
  useEffect(() => clearFocusNewTab, [clearFocusNewTab]);
  /**
   * Open a terminal window in attachment `scope` (another host, P4.5) and show it once main recorded it. Runs in the
   * background: a failure is said here, or kept for the project until the user is back in it.
   */
  const openOffHomeTerminal = useCallback(
    (scope: OpenedScope): void => {
      setCreateError(null);
      const report = (message: string): void => {
        if (projectRef.current === projectId) setCreateError(message);
        else postToggleNotice(projectId, message);
      };
      void createOffHomeTerminal(projectId, scope)
        .then((tabId) => {
          if (!tabId || projectRef.current !== projectId) return;
          // The user may have moved on to another panel meanwhile: show the tab, never take focus from it.
          if (focusIsFreeRef.current()) selectAndFocusRef.current(tabId);
          else stripRef.current.select(tabId);
        })
        .catch((e: unknown) => report(msg(e)));
    },
    [projectId],
  );
  /** Create a tab at the project's home: in `directory`, else where the active tab would open one. */
  const createHomeTab = useCallback(
    (kind: 'terminal' | HarnessId, directory?: string): void => {
      // From an agent tab the terminal body is still hidden when the create resolves, so a focus request now lands
      // nowhere: focus follows the new tab once it is the shown one (effect above).
      if (kind === 'terminal') {
        focusNewTabRef.current = {
          before: new Set(stripRef.current.tabs.filter((t) => t.type === 'terminal' && t.backend !== 'host').map((t) => t.id)),
        };
        // A tab that never becomes the shown one (the backend reported none, or the user chose another) must not
        // leave this armed: a later unrelated terminal tab would take focus.
        if (focusNewTabTimer.current) clearTimeout(focusNewTabTimer.current);
        focusNewTabTimer.current = setTimeout(clearFocusNewTab, FOCUS_NEW_TAB_MS);
      }
      void stripRef.current
        .create(kind, directory !== undefined ? { directory } : undefined)
        .then(() => {
          if (kind === 'terminal' && focusIsFree()) {
            requestAnimationFrame(() => window.dispatchEvent(new Event(FOCUS_TERMINAL_EVENT)));
          }
          // An agent tab focuses its own input/Start button as it mounts or resolves.
        })
        .catch((e: unknown) => {
          clearFocusNewTab();
          setCreateError(msg(e));
        });
    },
    [clearFocusNewTab],
  );
  /** Create a tab (menu, shortcut, empty state) and put keyboard focus in it once it shows. */
  const createTab = useCallback(
    (kind: 'terminal' | HarnessId): void => {
      // "Here" on a window on another host (P4.5) is that host and that window's directory.
      const here = offHomeHereRef.current;
      if (here) {
        if (kind !== 'terminal') {
          setCreateError(
            `${HARNESS_LABELS[kind]} sessions start on this project's home host in this build, not on ${here.hostName}.`,
          );
          return;
        }
        if (!here.live) {
          setCreateError(`${here.hostName} is not connected. Reconnect it first.`);
          return;
        }
        openOffHomeTerminal({ scopeId: here.record.scopeId, hostId: here.record.hostId, directory: here.record.directory });
        return;
      }
      createHomeTab(kind);
    },
    [openOffHomeTerminal, createHomeTab],
  );
  // The backends' new-tab shortcuts (control-mode and mux primary+T) delegate here.
  useEffect(() => registerUnifiedCreate(projectId, () => createTab('terminal')), [projectId, createTab]);
  // A refused move's "Open a new terminal there" (P4.6) opens its tab here once this project is connected.
  useEffect(() => (connected ? registerUnifiedNewTab(projectId, (kind) => createTab(kind)) : undefined), [projectId, connected, createTab]);

  // ---- Moving a window to another project (step 4, P4.6) ----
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
      const avail = moveAvailability(projectId, tab);
      if (!avail.offered) return null;
      return avail.disabled ? { disabled: avail.disabled } : {};
    },
    [projectId],
  );
  /** Open the New window dialog with the active window's host and directory as its defaults. */
  const openNewWindow = useCallback((): void => {
    const here = offHomeHereRef.current;
    if (here) {
      setNewWindow({ hostId: here.record.hostId, directory: here.record.directory });
      return;
    }
    const fallback = (): NewWindowDefaults => ({ hostId: homeHostIdRef.current, directory: defaultDirectoryRef.current ?? '' });
    void stripRef.current
      .launchDirectory()
      .then((dir) => {
        if (projectRef.current !== projectId) return;
        setNewWindow(dir ? { hostId: homeHostIdRef.current, directory: dir } : fallback());
      })
      .catch(() => {
        if (projectRef.current === projectId) setNewWindow(fallback());
      });
  }, [projectId]);
  const openNewWindowRef = useRef(openNewWindow);
  openNewWindowRef.current = openNewWindow;
  /** Main accepted a New window request (or asks for an agent's approval): open it where it belongs. */
  const onNewWindowAccepted = useCallback(
    async (request: WindowCreateRequest, result: WindowCreateResult): Promise<string | null> => {
      if (projectRef.current !== projectId) return 'The project changed before the window opened.';
      if (request.kind === 'agent' && request.harness) {
        // The pending tab asks for the approval (or starts at once when approved); agents start at the home only.
        openPendingAgent(projectId, request.harness, result.ok ? result.directory : request.directory);
        return null;
      }
      if (!result.ok) return result.message;
      if (result.scopeId === projectId) createHomeTab('terminal', result.directory);
      else openOffHomeTerminal({ scopeId: result.scopeId, hostId: result.hostId, directory: result.directory });
      return null;
    },
    [projectId, createHomeTab, openOffHomeTerminal],
  );
  /** Reconnect a window's host for this project: the same attach a New window does, with no window made. */
  const reconnectOffHome = useCallback(
    async (record: TerminalWindowInfo): Promise<string | null> => {
      const result = await agentCockpit.windows.create({
        projectId,
        hostId: record.hostId,
        kind: 'terminal',
        directory: record.directory,
      });
      return result.ok ? null : result.message;
    },
    [projectId],
  );
  const rootRef = useRef<HTMLDivElement | null>(null);
  // New-tab shortcuts (see tabShortcuts.ts) while focus is in this workspace. Inside the terminal
  // scope the backends own primary+T (and the shell keeps Ctrl+T off macOS), except session-per-tab on
  // macOS, which has no handler of its own.
  useEffect(() => {
    const isMac = isMacPlatform();
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.isComposing) return;
      // ⇧⌘O (P4.5): New window…, from a terminal or agent body or the strip; never from a text field or a dialog.
      if (matchNewWindowShortcut(e, isMac)) {
        const root = rootRef.current;
        if (!root || !(e.target instanceof Node) || !(root.contains(e.target) || headerSlot?.contains(e.target))) return;
        if (e.target instanceof HTMLInputElement || isModalDialogOpen()) return;
        e.preventDefault();
        e.stopPropagation();
        openNewWindowRef.current();
        return;
      }
      const action = matchTabShortcut(e, isMac);
      if (!action) return;
      const root = rootRef.current;
      if (!root || !(e.target instanceof Node) || !(root.contains(e.target) || headerSlot?.contains(e.target))) return;
      if (e.target instanceof HTMLInputElement) return;
      const b = useSettingsStore.getState().settings.terminalBackend;
      if (action === 'new-terminal' && isTerminalKeyboardTarget(e.target) && !(b === 'session-per-tab' && isMac)) return;
      const kind = action === 'new-terminal' ? 'terminal' : harnessOfShortcut(action);
      if (!kind) return;
      e.preventDefault();
      e.stopPropagation();
      createTab(kind);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [createTab, headerSlot]);
  // ⌘⇧[ / ⌘⇧] anywhere in this workspace OUTSIDE the terminal shortcut scope (an agent body, the
  // strip), where no backend handler listens. Inside the scope the backends handle (and delegate
  // to `cycle`), except session-per-tab, which has no handler of its own.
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
    if (isTerminalKeyboardTarget(e.target) && (backend === 'control-mode' || backend === 'cockpit-mux')) return;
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
            void strip.rename(id, name).catch((e: unknown) => setCreateError(msg(e)))
          }
          onMove={strip.move}
          onDescribeTab={strip.describe}
          projectId={projectId}
          moveMenu={moveMenu}
          onMoveToProject={(id) => {
            const tab = strip.tabs.find((t) => t.id === id);
            if (!tab) return;
            movingNeighbour.current = neighbourOf(id);
            setMoving(tab);
          }}
          onCreate={createTab}
          {...(projectPath ? { onNewWindow: openNewWindow } : {})}
          {...(projectPath
            ? {}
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
                      if (projectRef.current === projectId) setCreateError(msg(e));
                    });
                },
              }
            : {})}
          {...(projectPath
            ? {
                onNewWithOptions: () => {
                  void strip
                    .launchDirectory()
                    .then((dir) => {
                      // The project changed while the directory was read: this answer is not for it.
                      if (projectRef.current !== projectId) return;
                      setLauncherDir(dir);
                      setLauncherOpen(true);
                    })
                    .catch((e: unknown) => {
                      if (projectRef.current === projectId) setCreateError(msg(e));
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
          onSwitchToNative={() => runSwitch(() => switchToNative(twoViewsHost, termActive.id))}
          {...(resumeKey
            ? {
                onResume: () => runSwitch(() => resumeHarnessWindow(projectId, resumeKey)),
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
        {/* One body per attachment of the project to another host (P4.5), mounted once and hidden unless its window
            is the shown tab. The scope id never reaches the DOM (it holds a NUL). */}
        {offHomeScopes.map((scope) => {
          const shown = offHomeRecord?.scopeId === scope.scopeId;
          return (
            <div
              key={scope.scopeId}
              role="tabpanel"
              aria-labelledby={shown && offHomeActive ? stripTabDomId(offHomeActive.id) : undefined}
              className={cn('absolute inset-0', !shown && 'hidden')}
              data-terminal-scope={scope.hostId}
            >
              <ScopedTerminalPanel scopeId={scope.scopeId} active={shown && offHomeLive} />
            </div>
          );
        })}
        {offHomeActive && offHomeRecord && !offHomeLive ? (
          <div className="absolute inset-0 z-10 bg-bg">
            <OfflineCard
              hostId={offHomeRecord.hostId}
              scopeId={offHomeRecord.scopeId}
              others={strip.tabs
                .filter((t) => t.id !== offHomeActive.id && t.host?.hostId === offHomeRecord.hostId)
                .map((t) => t.label)}
              onReconnect={() => reconnectOffHome(offHomeRecord)}
            />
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
        ) : strip.termReady && (!projectPath || slice.loaded || listFailed) && strip.tabs.length === 0 && backend !== 'control-mode' && startFailure ? (
          <div className="absolute inset-0 z-10 bg-bg" data-empty-strip>
            <TerminalFailedState
              reason={startFailure.message}
              logged={startFailure.logged}
              projectId={projectId}
              onRetry={() => {
                setStartFailure(null);
                setCreateError(null);
                createTab('terminal');
              }}
            />
          </div>
        ) : strip.termReady && (!projectPath || slice.loaded || listFailed) && strip.tabs.length === 0 && backend !== 'control-mode' ? (
          <div
            className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-3 bg-bg p-4"
            data-empty-strip
          >
            <div className="text-[13px] text-fg-strong">No tabs yet</div>
            <div className="text-xs text-dim">Start a terminal or an agent session in this project.</div>
            <div className="flex flex-wrap justify-center gap-2">
              <Button size="lg" variant="primary" onClick={() => createTab('terminal')}>
                New terminal
              </Button>
              {/* One button per harness, in `HARNESS_IDS` order, like the `+` menu. */}
              {HARNESS_IDS.map((harness) => (
                <Button
                  key={harness}
                  size="lg"
                  disabled={!projectPath}
                  title={projectPath ? undefined : 'This project has no directory to start an agent session in.'}
                  onClick={() => createTab(harness)}
                >
                  {newSessionLabel(harness)}
                </Button>
              ))}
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
                  {...(support.open && tab.harness && harnessHasTerminalView(tab.harness) && !muxHasNoSource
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
          onCreated={(agentId, title, harness, cwd) => {
            useHarnessStore.getState().addTab(projectId, { agentId, title, harness, sessionId: null, cwd }, true);
            useWorkspaceTabsStore.getState().setActive(projectId, `agent:${agentId}`);
          }}
          shownSessions={shown}
          onShow={(tabId) => strip.select(tabId)}
          {...(support.open ? { onOpenInTerminal: openInTerminal } : {})}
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
      <NewWindowDialog
        open={newWindow !== null}
        onOpenChange={(next) => {
          if (!next) setNewWindow(null);
        }}
        projectId={projectId}
        defaults={newWindow ?? { hostId: homeHostId, directory: defaultDirectory ?? '' }}
        onAccepted={onNewWindowAccepted}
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
        title={
          closing?.kind === 'agent' || closing?.kind === 'harness' || closing?.kind === 'forget'
            ? `Close “${closing.label}”?`
            : `Force close “${closing?.label ?? ''}”?`
        }
        keepLabel={closing?.kind === 'agent' || closing?.kind === 'harness' || closing?.kind === 'forget' ? 'Keep' : 'Keep tab'}
        confirmLabel={
          closing?.kind === 'forget'
            ? closeBusy
              ? 'Closing…'
              : 'Close tab'
            : closing?.kind === 'agent'
            ? closeBusy
              ? 'Ending…'
              : 'End session and close tab'
            : closing?.kind === 'harness'
              ? closeBusy
                ? 'Ending…'
                : 'End harness and close tab'
              : 'End its panes and close'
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
        ) : closing?.kind === 'harness' ? (
          <>
            Closing the tab ends the harness running in it. If it is in the middle of a turn or waiting for an answer,
            that is lost. The session itself stays in the harness&rsquo;s history and can be resumed.
          </>
        ) : (
          <>
            <p>
              This ends every pane in this tab and the programs running in them. Unsaved work in them is lost, and
              this cannot be undone.
            </p>
            {backend === 'control-mode' && strip.tabs.filter((t) => t.type === 'terminal').length <= 1 && (
              <p className="mt-[8px] text-dim">A new tab opens on its own, because this is the last one.</p>
            )}
          </>
        )}
      </ConfirmDialog>
    </div>
  );
}
