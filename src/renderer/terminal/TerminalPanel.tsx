import { useCallback, useEffect, useRef, useState } from 'react';
import { agentCockpit, useProjectsStore, useSessionStore } from '../providerClient';
import { ipcErrorText } from '../providerClient/ipcError';
import { terminalsSliceOf, useTerminalsStore } from './terminalsStore';
import {
  interactiveTopology,
  muxBookkeeping,
  muxSliceOf,
  useMuxTopologyStore,
} from './muxTopologyStore';
import { XtermView } from './XtermView';
import * as registry from './terminalRegistry';
import { reduceMuxKeyboard } from './muxKeyboard';
import { isTerminalKeyboardTarget } from './keyboardScope';
import { shouldRetainTerminalAfterExit } from './terminalExitPolicy';
import { SessionsDialog } from '../sessions';
import { ControlTerminalPanel } from '../tmux/ControlTerminalPanel';
import { useSettingsStore } from '../settings';
import type {
  MuxTopologyLayoutNode,
  MuxTopologyPane,
  MuxTopologySnapshot,
  MuxTopologySession,
  MuxTopologyWindow,
} from '@shared/providers/types';
import { closeUnifiedHarnessTerminal, createUnifiedTerminal, cycleUnifiedTab } from '../workspace/unifiedTabNav';
import type { HarnessTerminalSpec } from '@shared/agent/terminalCommand';
import {
  MuxPanelCatchingUpError,
  registerMuxTabActions,
  reportMuxActionFailure,
  reportMuxCreateFailure,
  type MuxTabActions,
} from './muxTabActions';
import { usePanelFocusOverride } from '../workspace/panelFocusContext';
import { Button, IconButton, TabbedPanelHeader, cn } from '../ui';
import { NoProjectState } from '../workspace/panelStates';
import { StripPaneActions, useStripActionsSlot } from '../workspace/stripActionsSlot';
import {
  adjacentMuxPane,
  EMPTY_MUX_TOPOLOGY,
  isAgentPane,
  orderedMuxWindows,
  snapshotHasTerminal,
  shownTerminalWindow,
  terminalMuxWindows,
  terminalPaneOf,
  type PaneDirection,
} from './muxTopologyModel';
import { agentIdOfPaneKey } from '@shared/agent/panes';
import { AgentPaneSlot } from '../agent/agentPaneHosts';
import { isOrphanAgentPane } from '../agent/orphanAgentPanes';
import { mayTakeFocusAutomatically } from '../globalArea/areaFocus';
import { isOffHomeScope, projectOfScope } from '../windows/scopes';
import { offHomeScopeStatus, useScopeStatusStore } from '../windows/scopeStatusStore';
import { CloseIcon, PlusIcon, RefreshIcon } from '../ui/icons';

export { orderedMuxWindows };

// The standalone `cockpit-mux` CLI is intentionally a local API: it can add a
// pane or window without a renderer request. The protocol's persistent control
// channel does not publish topology-change events yet, so keep the visible
// Cockpit model convergent while an idle project is open.
const MUX_TOPOLOGY_POLL_MS = 500;

/**
 * A mux topology read failed. Only a connected project's failure says the backend could not start: a read that fails
 * while the link is down (disconnected, connecting, reconnecting) is the link, which the offline state reports.
 */
function recordMuxLoadFailure(projectId: string, error: unknown): void {
  if (!scopeConnected(projectId)) return;
  useMuxTopologyStore.getState().failLoad(projectId, ipcErrorText(error));
}

/**
 * Whether terminal scope `scopeId` (a project id at its home, `projectId NUL hostId` elsewhere; step 4, P4.5) belongs
 * to the project on screen. For a home scope this is exactly "the project is the active one".
 */
function isShownScope(scopeId: string): boolean {
  return useProjectsStore.getState().activeId === projectOfScope(scopeId);
}

/** A scope's connection: a home scope's is its project's status, an attachment's is its own (`evt:scope-status`). */
function scopeConnected(scopeId: string): boolean {
  if (isOffHomeScope(scopeId)) return offHomeScopeStatus(scopeId)?.state === 'connected';
  return useSessionStore.getState().statuses[scopeId]?.state === 'connected';
}

/** The newest accepted mux topology for a project (synchronous store read). */
function latestMuxTopology(projectId: string): MuxTopologySnapshot {
  return muxSliceOf(useMuxTopologyStore.getState(), projectId).snapshot;
}

/**
 * A root shell's open finished (or failed) for `key`: release the project's root claim whichever project is on screen.
 * The claim (`ensuringRoot` + the reserved key) is taken by {@link startMuxRoot}; leaving it set after a failed open,
 * or after an open that completed while another project was shown, makes every later create a silent no-op.
 * Only keys this renderer reserved are touched, so an unrelated terminal's event never clears a live claim.
 */
function settleMuxRootKey(
  projectId: string,
  key: string,
  failure: { message: string; logged: boolean } | null,
): void {
  const book = muxBookkeeping(projectId);
  if (!book.pendingKeys.delete(key)) return;
  book.ensuringRoot = false;
  if (failure === null) return;
  // The tab never got a daemon window: drop its dead entry so the strip is the plain empty state again, and say why.
  useTerminalsStore.getState().remove(key, projectId);
  // The workspace and the log name the project, never a scope id.
  reportMuxCreateFailure(projectOfScope(projectId), failure.message, failure.logged);
}
if (typeof window !== 'undefined') {
  window.addEventListener(registry.TERMINAL_OPENED_EVENT, (event) => {
    const d = (event as CustomEvent<registry.TerminalOpenedDetail>).detail;
    if (d.kind === 'terminal') settleMuxRootKey(d.projectId, d.key, null);
  });
  window.addEventListener(registry.TERMINAL_OPEN_FAILED_EVENT, (event) => {
    const d = (event as CustomEvent<registry.TerminalOpenFailedDetail>).detail;
    if (d.kind === 'terminal')
      settleMuxRootKey(d.projectId, d.key, { message: `The terminal could not be started: ${d.message}`, logged: d.logged });
  });
}

/**
 * Moves keyboard focus into a pane after an ASYNCHRONOUS selection completed, unless a menu or dialog has taken focus
 * meanwhile. A right-click selects the pane (mouse-down) and opens the Ask menu; the daemon's selection reply lands a
 * frame or two later, and a focus move then pulled focus out of the open menu, which closed it.
 */
function focusPaneUnlessOverlayOpen(projectId: string, key: string, allowed = true): void {
  if (!allowed) return;
  if (document.activeElement?.closest('[role="menu"], [role="dialog"], [role="alertdialog"]')) return;
  if (!mayTakeFocusAutomatically()) return;
  registry.focusEntry(projectId, 'terminal', key);
}

/**
 * Terminal dock panel. Switches between the session-per-tab backend and the
 * tmux control-mode (-CC) backend based on the persisted setting. Only the
 * selected backend's component mounts, so the other's sessions/effects stay
 * inert.
 */
export function TerminalPanel({
  hideTabStrip = false,
  active = true,
}: {
  /** Hosted by the unified workspace: its strip replaces this panel's own tab headers. */
  hideTabStrip?: boolean;
  /**
   * False while the unified workspace shows a window of the project on another host (step 4, P4.5): the home body
   * is hidden then and must not take the keyboard (the terminal focus event goes to the shown window's body).
   * Cockpit mux and session-per-tab only; control mode has no windows on other hosts.
   */
  active?: boolean;
} = {}): JSX.Element {
  const backend = useSettingsStore((s) => s.settings.terminalBackend);
  // Activating the Terminal panel focuses the active xterm pane, reusing the
  // proven FOCUS_TERMINAL_EVENT path that both backends already listen for.
  usePanelFocusOverride(() => window.dispatchEvent(new Event(registry.FOCUS_TERMINAL_EVENT)));
  return backend === 'control-mode' ? (
    <ControlTerminalPanel hideTabStrip={hideTabStrip} />
  ) : (
    <SessionTerminalPanel hideTabStrip={hideTabStrip} active={active} />
  );
}

/**
 * The cockpit-mux body of one of the active project's attachments to a host other than its home (step 4, P4.5): the
 * same panel, addressed by the attachment's terminal scope id for every terminal and mux call and store, with no pane
 * actions and no Sessions dialog of its own. `active`: its window is the shown tab (it takes focus and the terminal
 * focus event only then). Keys typed in it are its own; the home panel never acts on them.
 */
export function ScopedTerminalPanel({ scopeId, active }: { scopeId: string; active: boolean }): JSX.Element {
  return <SessionTerminalPanel hideTabStrip scopeId={scopeId} active={active} />;
}

/**
 * Embedded terminal surface: a tab strip of independent terminals (each its own
 * persistent tmux session) plus the active terminal's xterm. Switching tabs is
 * client-side only; the other IDE panels do not follow terminal focus.
 */
function SessionTerminalPanel({
  hideTabStrip,
  scopeId,
  active = true,
}: {
  hideTabStrip: boolean;
  /** An attachment's terminal scope (P4.5); absent: the active project's home, as before. */
  scopeId?: string;
  active?: boolean;
}): JSX.Element {
  const backend = useSettingsStore((s) => s.settings.terminalBackend);
  const shownProjectId = useProjectsStore((s) => s.activeId);
  // The terminal scope this panel addresses: the active project (its home scope id is its project id), or the
  // attachment it was mounted for. Every terminal/mux IPC and terminal store below is keyed by it.
  const activeId = scopeId ?? shownProjectId;
  // An attachment's body polls its daemon only while the attachment is connected (P4.5): a host that is down answers
  // nothing. Polling resumes on the next connect, which reads the topology again.
  const pollPaused = useScopeStatusStore(
    (s) => !!scopeId && isOffHomeScope(scopeId) && s.byScope[scopeId]?.status.state !== 'connected',
  );
  // A body takes the keyboard only while it is shown: an attachment's while its window is the shown tab, the home
  // body unless the workspace shows a window on another host.
  const focusAllowedRef = useRef(true);
  focusAllowedRef.current = active;
  const rootRef = useRef<HTMLDivElement | null>(null);
  // Hosted by the unified workspace: the pane actions go to its strip (no toolbar row of their own).
  const stripSlot = useStripActionsSlot();
  // This project's own slice only: a panel never renders another project's tabs.
  const { keys, activeKey } = useTerminalsStore((s) => terminalsSliceOf(s, activeId));
  const init = useTerminalsStore((s) => s.init);
  const add = useTerminalsStore((s) => s.add);
  const addExisting = useTerminalsStore((s) => s.addExisting);
  const remove = useTerminalsStore((s) => s.remove);
  const close = useTerminalsStore((s) => s.close);
  const setActive = useTerminalsStore((s) => s.setActive);
  const keysRef = useRef(keys);
  // Per-project mux bookkeeping that must survive a panel remount (pending,
  // retired and issued keys, the root-create guard, retired epochs) lives in
  // `muxTopologyStore`'s `muxBookkeeping(projectId)`.
  // A window destroy owns its target keys until it has committed the daemon's
  // survivor snapshot. Terminal-exit notifications for those keys are expected
  // side effects of the same destroy; handling them independently can render a
  // disposed key in the gap before the survivor is selected.
  const closingMuxKeysRef = useRef(new Set<string>());
  const activeMuxKeyRef = useRef<string | null>(null);
  // A topology update rebinds the frontend command handler. Keep the Byobu
  // prefix outside that effect so Ctrl+A remains armed through a normal mux
  // refresh and Ctrl+A,A can always escape back to the shell.
  const byobuArmedRef = useRef(false);
  const byobuTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // A tree branch can have two physical neighbors in the opposite direction.
  // Remember the immediately preceding edge so Backtracking is deterministic:
  // bottom-right → left → full-height-left → right returns bottom-right rather
  // than jumping to its top-right sibling.
  const muxDirectionalReturnsRef = useRef(new Map<string, string>());
  keysRef.current = keys;
  // Stable mux keys identify durable daemon panes. Never reuse one during a
  // renderer lifetime: a delayed view from a closed pane must not be able to
  // attach to (or create over) the new pane that inherited its tab key.
  if (activeId) for (const key of keys) muxBookkeeping(activeId).issuedKeys.add(key);
  // Per-key reset counter; bumping it re-acquires that terminal's xterm.
  const [resetTokens, setResetTokens] = useState<Record<string, number>>({});
  const [sessionsOpen, setSessionsOpen] = useState(false);
  // The visible project's own topology slice; the mux model is shown only on the mux backend.
  const topologySnapshot = useMuxTopologyStore((s) =>
    backend === 'cockpit-mux' ? muxSliceOf(s, activeId).snapshot : EMPTY_MUX_TOPOLOGY,
  );
  const topology = topologySnapshot.sessions;
  /** Commit daemon topology to its project's own slice; true only while that project is visible
   *  (callers gate UI side effects on it). */
  const commitTopology = useCallback(
    (projectId: string, snapshot: MuxTopologySnapshot): boolean => {
      const changed = useMuxTopologyStore.getState().commit(projectId, snapshot);
      return isShownScope(projectId) && changed;
    },
    [],
  );
  useEffect(() => {
    // An attachment lists its own scope (mux only: no initial terminal is invented for it).
    void (scopeId ? init(false, scopeId) : init(backend !== 'cockpit-mux'));
  }, [activeId, backend, init, scopeId]);

  useEffect(() => {
    if (backend !== 'cockpit-mux') {
      // Another backend owns the terminal: no project keeps a mux model or a
      // pending root create. Issued keys survive (never reused).
      useMuxTopologyStore.getState().resetAll();
      return;
    }
    if (!activeId) return;
    let cancelled = false;
    void agentCockpit.muxSessions
      .topology(activeId)
      .then((sessions) => {
        if (cancelled) return;
        // The cockpit mux needs no terminal to stay alive (tmux does, so only tmux respawns one): a project with no
        // terminal window shows the unified strip's empty start state, and an agent-only project stays agent-only.
        // A reply that arrives after a switch away commits nothing.
        if (!isShownScope(activeId)) return;
        commitTopology(activeId, sessions);
      })
      // A refresh failure has no authoritative topology content. Preserve the
      // current model; only an explicit backend/project transition may clear it.
      // With no model yet the backend could not start: record why for the terminal's error state.
      .catch((error: unknown) => {
        if (!cancelled) recordMuxLoadFailure(activeId, error);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId, backend, commitTopology, keys]);

  // Ctrl+` (handled in CockpitWorkspace) asks us to focus the active terminal.
  useEffect(() => {
    const onFocus = (): void => {
      if (!focusAllowedRef.current) return;
      registry.focusEntry(activeId, 'terminal', activeKey);
    };
    window.addEventListener(registry.FOCUS_TERMINAL_EVENT, onFocus);
    return () => window.removeEventListener(registry.FOCUS_TERMINAL_EVENT, onFocus);
  }, [activeId, activeKey]);

  // A pending key blocks the initial root session only. Once a daemon session
  // exists, structural operations (split/new window) may optimistically select
  // their newly allocated key before topology reports it. Hiding the whole
  // existing mux during that gap unmounts every retained WTerm host, briefly
  // gives it a 0×0 rectangle, and forces WTerm to rebuild its DOM grid when the
  // response arrives. Keep the existing session mounted until the structural
  // snapshot includes the new pane/window.
  const pendingMuxKey = Boolean(
    activeId &&
    activeKey &&
    muxBookkeeping(activeId).pendingKeys.has(activeKey) &&
    topology.length === 0,
  );
  const muxSession = pendingMuxKey
    ? undefined
    : (topology.find((session) => session.sessionId === topologySnapshot.activeSessionId) ??
      topology.find((session) =>
        session.windows.some((window) => window.panes.some((pane) => pane.key === activeKey)),
      ) ??
      // A daemon lifecycle operation can remove the selected key before Zustand
      // commits the survivor selected by the daemon. In that short interval the
      // topology remains authoritative: render its first session so the
      // selection effect below can adopt the survivor rather than disabling every
      // structural control. A newly requested logical tab instead mounts its own
      // renderer and opens its daemon session before active-session restoration
      // is allowed to choose an existing view.
      topology[0]);
  // An agent-only window is that agent's own tab (the strip's agent source), not a terminal window.
  const muxWindows = muxSession ? terminalMuxWindows(muxSession) : [];
  // The strip's mux adapter reports the same window as the active terminal tab (one fallback rule).
  const activeWindow = shownTerminalWindow(muxSession);
  const activeMuxPane = muxWindows
    .flatMap((window) => window.panes)
    .find((pane) => pane.key === activeKey);
  const activePaneId = activeWindow?.activePaneId ?? activeWindow?.panes[0]?.paneId ?? null;
  useEffect(() => {
    if (backend !== 'cockpit-mux' || !activeWindow) return;
    const daemonActivePane =
      activeWindow.panes.find((pane) => pane.paneId === activeWindow.activePaneId) ??
      activeWindow.panes[0];
    // Closing the final pane removes the renderer tab asynchronously while the
    // daemon collapses and reports its next selected pane. If those updates
    // cross, retain the daemon's authoritative selection rather than leaving a
    // visible pane with a stale tab key and disabled structural controls.
    if (daemonActivePane && !isAgentPane(daemonActivePane) && daemonActivePane.key !== activeKey)
      setActive(daemonActivePane.key, scopeId);
  }, [activeKey, activeWindow, backend, setActive, scopeId]);
  // A restored topology can already agree with Zustand's active key on the
  // first render, so XtermView never observes a visible=false → true edge and
  // its local focus-on-visible hook has nothing to do. Reassert the daemon's
  // selected pane after the host has committed: reload/relaunch must restore
  // real keyboard ownership, not merely the highlighted pane metadata.
  useEffect(() => {
    if (backend !== 'cockpit-mux' || !activeId || !activeWindow) return;
    const pane =
      activeWindow.panes.find((candidate) => candidate.paneId === activeWindow.activePaneId) ??
      activeWindow.panes[0];
    // An agent pane has no terminal to focus; its own composer takes focus when it is used.
    if (!pane || isAgentPane(pane) || muxBookkeeping(activeId).retiredKeys.has(pane.key)) return;
    // Never from the All projects area (checked when each fires): a project switch leaves the keyboard there.
    const take = (): void => {
      if (focusAllowedRef.current && mayTakeFocusAutomatically()) registry.focusEntry(activeId, 'terminal', pane.key);
    };
    const frame = requestAnimationFrame(take);
    // Dockview's tab click completes after the child panel commits. Reassert
    // once after that click so the tab itself cannot remain the active element
    // when a restored single-pane window has no subsequent selection event.
    const settle = window.setTimeout(take, 75);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(settle);
    };
  }, [activeId, activeKey, activeWindow, backend]);
  const muxSessionRef = useRef(muxSession);
  const activeWindowRef = useRef(activeWindow);
  const activePaneIdRef = useRef(activePaneId);
  const pendingMuxSelectionRef = useRef<{ windowId: string; paneId: string | null } | null>(null);
  const pendingSelection = pendingMuxSelectionRef.current;
  const pendingTargetExists =
    pendingSelection &&
    muxSession?.windows.some(
      (window) =>
        window.windowId === pendingSelection.windowId &&
        (pendingSelection.paneId === null ||
          window.panes.some((pane) => pane.paneId === pendingSelection.paneId)),
    );
  if (
    pendingSelection &&
    ((activeWindow?.windowId === pendingSelection.windowId &&
      activeWindow.activePaneId === pendingSelection.paneId) ||
      !pendingTargetExists)
  ) {
    // The daemon topology either confirmed the optimistic target or removed it
    // (for example, after its window was closed). In both cases the refs must
    // resume following authoritative topology before the next toolbar action.
    pendingMuxSelectionRef.current = null;
  }
  muxSessionRef.current = muxSession;
  // A Zustand active-key render can occur before React commits the topology
  // response. Do not let that stale topology overwrite the next keyboard
  // navigation target; it is confirmed or cleared just above.
  if (!pendingMuxSelectionRef.current) {
    activeWindowRef.current = activeWindow;
    activePaneIdRef.current = activePaneId;
    const activeMuxPane0 = activeWindow?.panes.find((pane) => pane.paneId === activePaneId);
    const activeMuxKey = activeMuxPane0 && !isAgentPane(activeMuxPane0) ? activeMuxPane0.key : undefined;
    // A topology refresh may briefly report no active pane while the daemon is
    // applying a resize. Keep the last valid key so a shortcut remains a real
    // mux operation rather than silently becoming a no-op in that transition.
    if (activeMuxKey) activeMuxKeyRef.current = activeMuxKey;
  }
  const refreshTopology = useCallback((): void => {
    if (!activeId || backend !== 'cockpit-mux') return;
    void agentCockpit.muxSessions
      .topology(activeId)
      .then((sessions) => void commitTopology(activeId, sessions))
      .catch(() => {});
  }, [activeId, backend, commitTopology]);
  useEffect(() => {
    if (backend !== 'cockpit-mux' || !activeId || pollPaused) return;
    let cancelled = false;
    const refreshExternalTopology = (): void => {
      void agentCockpit.muxSessions
        .topology(activeId)
        .then((snapshot) => {
          if (!cancelled) commitTopology(activeId, snapshot);
        })
        .catch((error: unknown) => {
          if (!cancelled) recordMuxLoadFailure(activeId, error);
        });
    };
    const timer = window.setInterval(refreshExternalTopology, MUX_TOPOLOGY_POLL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeId, backend, commitTopology, pollPaused]);
  useEffect(() => {
    if (backend !== 'cockpit-mux' || !activeId) return;
    const onTerminalOpened = (event: Event): void => {
      const detail = (event as CustomEvent<registry.TerminalOpenedDetail>).detail;
      if (detail.projectId !== activeId || detail.kind !== 'terminal') return;
      // A root logical-session create reserves its renderer key before its
      // daemon identity exists. Once that view has opened, allow the topology
      // snapshot to adopt it; keeping the reservation forever leaves every
      // structural control disabled despite a healthy daemon pane.
      const book = muxBookkeeping(activeId);
      book.pendingKeys.delete(detail.key);
      book.ensuringRoot = false;
      void agentCockpit.muxSessions
        .topology(activeId)
        .then((snapshot) => {
          if (!commitTopology(activeId, snapshot)) return;
          const selectedSession = snapshot.sessions.find(
            (session) => session.sessionId === snapshot.activeSessionId,
          );
          const selectedWindow = selectedSession?.windows.find(
            (window) => window.windowId === selectedSession.activeWindowId,
          );
          const selectedPane = selectedWindow?.panes.find(
            (pane) => pane.paneId === selectedWindow.activePaneId,
          );
          // A restored root can finish opening after the first topology render.
          // Focus only when this newly ready terminal remains selected, so a
          // slow hidden sibling never steals user input.
          if (selectedPane?.key === detail.key) {
            requestAnimationFrame(() => {
              if (focusAllowedRef.current && mayTakeFocusAutomatically()) registry.focusEntry(activeId, 'terminal', detail.key);
            });
          }
        })
        .catch(() => {});
    };
    window.addEventListener(registry.TERMINAL_OPENED_EVENT, onTerminalOpened);
    return () => window.removeEventListener(registry.TERMINAL_OPENED_EVENT, onTerminalOpened);
  }, [activeId, backend, commitTopology]);
  useEffect(() => {
    if (backend !== 'cockpit-mux' || !activeId || !activeKey) return;
    let cancelled = false;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refreshUntilActivePane = (): void => {
      void agentCockpit.muxSessions
        .topology(activeId)
        .then((snapshot) => {
          if (cancelled) return;
          commitTopology(activeId, snapshot);
          const ready = snapshot.sessions.some((session) =>
            session.windows.some((window) => window.panes.some((pane) => pane.key === activeKey)),
          );
          // Initial terminal.open and a restored WTerm complete after the
          // panel's first topology fetch. Keep the structural controls disabled
          // until that daemon identity is available instead of accepting a
          // stale renderer key as a split/window source.
          if (!ready && attempts++ < 10) timer = setTimeout(refreshUntilActivePane, 50);
        })
        .catch(() => {
          if (!cancelled && attempts++ < 10) timer = setTimeout(refreshUntilActivePane, 50);
        });
    };
    refreshUntilActivePane();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [activeId, activeKey, backend, commitTopology]);
  const selectPane = useCallback(
    (window: MuxTopologyWindow, pane: MuxTopologyPane): void => {
      const session =
        topology.find((candidate) =>
          candidate.windows.some(
            (candidateWindow) =>
              candidateWindow.windowId === window.windowId &&
              candidateWindow.panes.some((candidatePane) => candidatePane.paneId === pane.paneId),
          ),
        ) ?? muxSessionRef.current;
      if (!session || !activeId) return;
      // Keyboard commands can arrive before React commits the topology response.
      // Advance the navigation refs synchronously so a rapid second direction uses
      // the pane just selected rather than the stale source pane.
      activeWindowRef.current = window;
      activePaneIdRef.current = pane.paneId;
      // An agent pane is selected in the daemon like any pane, but is never a terminal source or focus target.
      if (!isAgentPane(pane)) activeMuxKeyRef.current = pane.key;
      pendingMuxSelectionRef.current = { windowId: window.windowId, paneId: pane.paneId };
      void agentCockpit.muxSessions
        .selectPane(activeId, session.sessionId, window.windowId, pane.paneId)
        .then((sessions) => {
          if (
            commitTopology(activeId, sessions) &&
            !isAgentPane(pane) &&
            !muxBookkeeping(activeId).retiredKeys.has(pane.key)
          ) {
            setActive(pane.key, activeId);
            // The DOM focus owner is independent of the daemon selection and
            // can remain on the old xterm when every split stays visible.
            // Move it only after the authoritative snapshot committed, so a
            // keyboard traversal always targets the pane the daemon selected.
            requestAnimationFrame(() => focusPaneUnlessOverlayOpen(activeId, pane.key, focusAllowedRef.current));
          }
        })
        .catch(() => {
          pendingMuxSelectionRef.current = null;
          refreshTopology();
        });
    },
    [activeId, commitTopology, refreshTopology, setActive, topology],
  );
  const selectWindow = useCallback(
    (window: MuxTopologyWindow): void => {
      const session =
        topology.find((candidate) =>
          candidate.windows.some((candidateWindow) => candidateWindow.windowId === window.windowId),
        ) ?? muxSessionRef.current;
      if (!session || !activeId) return;
      activeWindowRef.current = window;
      if (window.activePaneId) activePaneIdRef.current = window.activePaneId;
      const activeWindowPane = window.panes.find((pane) => pane.paneId === window.activePaneId);
      if (activeWindowPane && !isAgentPane(activeWindowPane)) activeMuxKeyRef.current = activeWindowPane.key;
      pendingMuxSelectionRef.current = {
        windowId: window.windowId,
        paneId: window.activePaneId,
      };
      void agentCockpit.muxSessions
        .selectWindow(activeId, session.sessionId, window.windowId)
        .then((snapshot) => {
          if (!commitTopology(activeId, snapshot)) return;
          const selected = snapshot.sessions
            .find((item) => item.sessionId === session.sessionId)
            ?.windows.find((item) => item.windowId === window.windowId);
          const pane = selected?.panes.find((item) => item.paneId === selected.activePaneId);
          if (pane && !isAgentPane(pane) && !muxBookkeeping(activeId).retiredKeys.has(pane.key)) {
            setActive(pane.key, activeId);
            requestAnimationFrame(() => focusPaneUnlessOverlayOpen(activeId, pane.key, focusAllowedRef.current));
          }
        })
        .catch(() => {
          pendingMuxSelectionRef.current = null;
          refreshTopology();
        });
    },
    [activeId, commitTopology, refreshTopology, setActive, topology],
  );
  const reserveMuxKey = useCallback((projectId: string): string => {
    // The tab store commits independently from a daemon topology response.
    // Structural shortcuts must not reuse a just-created key during that gap.
    const book = muxBookkeeping(projectId);
    const topologyKeys =
      muxSessionRef.current?.windows.flatMap((window) => window.panes.map((pane) => pane.key)) ??
      [];
    const known = new Set([
      ...keysRef.current,
      ...topologyKeys,
      ...book.pendingKeys,
      ...book.issuedKeys,
      ...book.retiredKeys,
    ]);
    // The mux protocol has historically used t<digits> keys. Keep that
    // interoperable shape while making each renderer-created key effectively
    // non-reusable across reloads and main-process retained-key state.
    let key = `t${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    while (known.has(key)) key = `t${Date.now()}${Math.floor(Math.random() * 1_000_000)}`;
    book.pendingKeys.add(key);
    book.issuedKeys.add(key);
    return key;
  }, []);
  /** Starts the project's first shell as a new daemon session; resolves its key, or null when one is already starting/exists. */
  const startMuxRoot = useCallback((directory?: string): string | null => {
    if (!activeId) return null;
    const book = muxBookkeeping(activeId);
    if (book.ensuringRoot) return null;
    // A topology response may be in flight while the root is attached. The
    // reserved key is the durable local claim that prevents a second response
    // from opening a duplicate default shell.
    if (snapshotHasTerminal(latestMuxTopology(activeId)) || book.pendingKeys.size > 0) return null;
    book.ensuringRoot = true;
    const key = reserveMuxKey(activeId);
    registry.allowMuxCreate(activeId, key);
    // The root shell opens where the caller asked (the active worktree, like every other create), not the project
    // root: `add` records the directory for this key's first open (and clears any left under a reused key).
    add(key, directory, undefined, scopeId);
    return key;
  }, [activeId, add, reserveMuxKey, scopeId]);
  const currentMuxSource = useCallback((): string | null => {
    const window = activeWindowRef.current;
    const paneId = activePaneIdRef.current;
    // Prefer the latest daemon topology over the renderer tab state. The latter
    // may lag a just-completed pane/window selection by one React commit.
    // The terminal pane to act on: an agent pane is never the source of a new terminal window or split.
    const selectedPane = window?.panes.find((pane) => pane.paneId === paneId);
    const selected = selectedPane && !isAgentPane(selectedPane) ? selectedPane.key : window ? terminalPaneOf(window)?.key : undefined;
    const candidate = selected ?? activeMuxKeyRef.current;
    if (
      candidate &&
      topology.some((session) =>
        session.windows.some((item) => item.panes.some((pane) => pane.key === candidate)),
      )
    ) {
      return candidate;
    }
    return activeMuxPane?.key ?? null;
  }, [activeMuxPane?.key, topology]);
  const createMuxSplit = useCallback(
    (direction: 'horizontal' | 'vertical'): void => {
      // The daemon-owned selection is authoritative in mux mode. In particular,
      // do not let a stale renderer tab key turn a shortcut into an IPC request
      // for a pane that was never created by the mux.
      const sourceId = currentMuxSource();
      if (!sourceId || !activeId) return;
      const key = reserveMuxKey(activeId);
      const splitWhenReady = async (): Promise<void> => {
        try {
          const id = await agentCockpit.terminal.split(
            sourceId,
            key,
            direction,
            activeId ?? undefined,
          );
          if (!activeId || !isShownScope(activeId)) return;
          activeMuxKeyRef.current = id;
          addExisting(id, activeId);
          const snapshot = await agentCockpit.muxSessions.topology(activeId).catch(() => null);
          if (!snapshot) {
            // The structural mutation already succeeded. A transient catalog
            // read must not repeat it and create a duplicate pane.
            refreshTopology();
            return;
          }
          if (!isShownScope(activeId)) return;
          const created = snapshot.sessions
            .flatMap((session) => session.windows.map((window) => ({ session, window })))
            .find(({ window }) => window.panes.some((pane) => pane.key === id));
          const createdPane = created?.window.panes.find((pane) => pane.key === id);
          // A structural operation creates the pane as selected in the daemon.
          // Reaffirm that selection after its asynchronous renderer attachment:
          // otherwise an older focused pane can win a late client-side selection
          // callback between `pane.split` and this topology reconciliation.
          // The returned snapshot also commits layout and selection together.
          const selected =
            created && createdPane
              ? await agentCockpit.muxSessions.selectPane(
                  activeId,
                  created.session.sessionId,
                  created.window.windowId,
                  createdPane.paneId,
                )
              : snapshot;
          if (!isShownScope(activeId)) return;
          if (created && createdPane) {
            activeWindowRef.current = created.window;
            activePaneIdRef.current = createdPane.paneId;
            pendingMuxSelectionRef.current = {
              windowId: created.window.windowId,
              paneId: createdPane.paneId,
            };
          }
          commitTopology(activeId, selected);
        } catch (error) {
          // A split RPC may have created a daemon pane before its attachment
          // failed. Never repeat a structural mutation against the same key;
          // the manager retains that durable identity and retries attachment.
          console.error('Cockpit mux split failed', error);
          refreshTopology();
        } finally {
          muxBookkeeping(activeId).pendingKeys.delete(key);
        }
      };
      void splitWhenReady();
    },
    [activeId, addExisting, commitTopology, currentMuxSource, refreshTopology, reserveMuxKey],
  );
  /**
   * A new mux window. `harness` runs a harness session in it instead of the shell (main builds and validates the
   * command); that call rejects when the create fails so its caller can say why. A plain create keeps swallowing.
   */
  const createMuxWindow = useCallback((directory?: string, harness?: HarnessTerminalSpec): Promise<string | null> => {
    if (!activeId) return Promise.resolve(null);
    const sourceId = currentMuxSource();
    if (!sourceId) {
      // No window to start from. When the project has none at all (the last one was closed), a plain create starts
      // a root shell, the way the first look at a project does. A harness window needs an existing window to start
      // from: with none it is refused here, and the two-views toggle is not offered then (TerminalWorkspace).
      if (harness || snapshotHasTerminal(interactiveTopology(latestMuxTopology(activeId)))) return Promise.resolve(null);
      return Promise.resolve(startMuxRoot(directory));
    }
    const key = reserveMuxKey(activeId);
    return agentCockpit.terminal
      .newWindow(sourceId, key, activeId, directory, harness)
      .then(
        (id): Promise<string | null> | string | null => {
          // The window exists in the daemon from here on: its pane key is returned even when the project changed or
          // the topology cannot be read (the caller must be able to end it); only the bookkeeping is skipped.
          if (!isShownScope(activeId)) return id;
          activeMuxKeyRef.current = id;
          addExisting(id, activeId);
          return agentCockpit.muxSessions.topology(activeId).then(
            (snapshot) => {
              if (!isShownScope(activeId)) return id;
              if (!commitTopology(activeId, snapshot)) return id;
              const sessions = latestMuxTopology(activeId).sessions;
              const session = sessions.find((item) =>
                item.windows.some((window) => window.panes.some((pane) => pane.key === id)),
              );
              const window =
                session?.windows.find((item) => item.windowId === session.activeWindowId) ??
                session?.windows[0];
              const pane = window?.panes.find((item) => item.key === id);
              if (session && window && pane) {
                // A keyboard traversal can arrive before React commits addExisting.
                // Advance the same refs used by its handler from the authoritative
                // new-window topology, not from the previous window.
                muxSessionRef.current = session;
                activeWindowRef.current = window;
                activePaneIdRef.current = pane.paneId;
              }
              return id;
            },
            (error: unknown) => {
              console.error('Cockpit mux topology read after new window failed', error);
              refreshTopology();
              return id;
            },
          );
        },
        (error: unknown): null => {
          console.error('Cockpit mux new window failed', error);
          refreshTopology();
          if (harness) throw error;
          return null;
        },
      )
      .finally(() => muxBookkeeping(activeId).pendingKeys.delete(key));
  }, [activeId, addExisting, commitTopology, currentMuxSource, refreshTopology, reserveMuxKey, startMuxRoot]);

  /**
   * Ends the current window, or `targetWindow` by identity (a strip close of a background tab). Resolves once the
   * daemon destroy has completed (or the window was already gone from the daemon's own topology) and rejects when
   * the destroy fails or the window is not in this panel's topology, so a caller that must not proceed while the
   * window lives (a switch back to the native view) can wait for the truth.
   */
  const endMuxWindow = useCallback((targetWindow?: MuxTopologyWindow): Promise<void> => {
    const projectId = activeId ?? useProjectsStore.getState().activeId;
    // Window selection and tab-state commits are deliberately asynchronous.
    // A ref is valid only while it still names a window in the current daemon
    // topology. A just-closed pane can otherwise leave it aimed at a removed
    // logical session, making the next close mutate an invisible window.
    const referencedSession = muxSessionRef.current;
    const referencedWindow = activeWindowRef.current;
    const session =
      (targetWindow &&
        topology.find((candidate) =>
          candidate.windows.some((item) => item.windowId === targetWindow.windowId),
        )) ||
      (!targetWindow &&
        referencedSession &&
        referencedWindow &&
        topology.find(
          (candidate) =>
            candidate.sessionId === referencedSession.sessionId &&
            candidate.windows.some(
              (candidateWindow) => candidateWindow.windowId === referencedWindow.windowId,
            ),
        )) ||
      muxSession;
    const window = targetWindow
      ? session?.windows.find((candidate) => candidate.windowId === targetWindow.windowId)
      : (session?.windows.find((candidate) => candidate.windowId === referencedWindow?.windowId) ??
        activeWindow);
    if (!projectId || !session || !window) {
      return Promise.reject(new Error('That terminal window is not in the topology.'));
    }
    const closingKeys = new Set<string>();
    return (async () => {
      // Resolve the final target from daemon state immediately before its
      // atomic mutation. The tab store can remove a just-closed pane before
      // React has committed the corresponding topology response; in that gap
      // refs identify an old logical session while the daemon selection is
      // already authoritative.
      const currentSnapshot = await agentCockpit.muxSessions.topology(projectId);
      const currentTopology = currentSnapshot.sessions;
      // This is a destructive operation. The toolbar click captured one exact
      // daemon window; if it disappeared while the fresh topology request was
      // in flight, reconcile the UI and deliberately do nothing. Falling back
      // to the active or first survivor would close a different window than
      // the one the user selected.
      const target = muxWindowCloseTarget(currentTopology, session.sessionId, window.windowId);
      if (!target) {
        commitTopology(projectId, currentSnapshot);
        return undefined;
      }
      // Decided on the daemon's state now, not the render's: an agent pane's session is ended by closing the agent
      // (app-first), never by destroying the window around it. Only the window's EXITED terminal panes can go on
      // their own (each by its own pane session, which removes just that pane; the agent takes the space).
      if (target.window.panes.some(isAgentPane)) {
        const exited = target.window.panes.filter((pane) => !isAgentPane(pane) && pane.exited);
        if (exited.length === 0) {
          commitTopology(projectId, currentSnapshot);
          // An agent pane with no tab here (another profile's, or an older one's) cannot be closed from a tab.
          const agentPanes = target.window.panes.filter(isAgentPane);
          if (agentPanes.every((pane) => isOrphanAgentPane(projectId, pane))) {
            throw new Error(
              'This window holds an agent pane with no session in this app. Remove the pane from Sessions (it stops no session), then close the window.',
            );
          }
          throw new Error('This window holds an agent session. Close the agent tab first, then the window.');
        }
        for (const pane of exited) {
          closingKeys.add(pane.key);
          closingMuxKeysRef.current.add(pane.key);
          muxBookkeeping(projectId).retiredKeys.add(pane.key);
        }
        for (const pane of exited) await agentCockpit.muxSessions.destroy(projectId, pane.sessionId);
        return { snapshot: await agentCockpit.muxSessions.topology(projectId), targetPanes: exited };
      }
      const targetPanes = target.window.panes;
      for (const pane of targetPanes) {
        closingKeys.add(pane.key);
        closingMuxKeysRef.current.add(pane.key);
        muxBookkeeping(projectId).retiredKeys.add(pane.key);
      }
      // Close the whole daemon window atomically. Its manager quiesces every
      // output poll before this lifecycle RPC, avoiding a renderer request
      // queue that can otherwise strand a single-pane destroy behind a stale
      // stream. The response is the authoritative survivor topology.
      const finalSnapshot = await agentCockpit.muxSessions.destroyWindow(
        projectId,
        target.session.sessionId,
        target.window.windowId,
      );
      // Preserve live renderers until the atomic daemon mutation succeeds; its
      // response is the guaranteed survivor catalog. A later best-effort read
      // may refine it, but must never gate local disposal.
      return { snapshot: finalSnapshot, targetPanes };
    })()
      .then((result) => {
        if (!result) return;
        const { snapshot, targetPanes } = result;
        if (!isShownScope(projectId)) {
          commitTopology(projectId, snapshot);
          for (const pane of targetPanes) {
            registry.dispose(projectId, 'terminal', pane.key);
            remove(pane.key, projectId);
          }
          return;
        }
        // A background topology read may have committed the same post-close
        // state at a higher revision before this mutation response is
        // delivered. Always select from the newest accepted snapshot; do not
        // let a rejected older response leave the closed key active.
        // This snapshot is read after the daemon's atomic destroy completed.
        // It is the lifecycle boundary for this renderer transaction and must
        // replace any older queued inspection immediately.
        commitTopology(projectId, snapshot);
        const sessions = latestMuxTopology(projectId).sessions;
        const survivingSession =
          sessions.find((candidate) => candidate.sessionId === session?.sessionId) ?? sessions[0];
        const survivingWindow =
          survivingSession?.windows.find(
            (candidate) => candidate.windowId === survivingSession.activeWindowId,
          ) ?? survivingSession?.windows[0];
        const survivingPane =
          survivingWindow?.panes.find(
            (candidate) => candidate.paneId === survivingWindow.activePaneId,
          ) ?? survivingWindow?.panes[0];
        // Select the survivor before removing the obsolete tabs. Zustand and
        // React can now publish one coherent state transition rather than
        // briefly rendering the closed key as a legacy fallback terminal.
        // An agent pane is never a terminal tab key.
        if (survivingPane && !isAgentPane(survivingPane)) setActive(survivingPane.key, projectId);
        for (const pane of targetPanes) {
          registry.dispose(projectId, 'terminal', pane.key);
          remove(pane.key, projectId);
        }
        // Cmd/Ctrl+W may destroy the final mux window: the strip's empty start state follows (U12);
        // no replacement window is created.
        // Terminal-exit and navigation callbacks queued before the destroy can
        // still run after this microtask. Reconcile once their turn has drained
        // from the renderer queue, always deriving the visible pane from the
        // daemon's post-close catalog.
        globalThis.setTimeout(() => {
          void agentCockpit.muxSessions
            .topology(projectId)
            .then((settled) => {
              if (!isShownScope(projectId)) return;
              commitTopology(projectId, settled);
              const accepted = latestMuxTopology(projectId);
              const settledSession =
                accepted.sessions.find((candidate) => candidate.sessionId === session?.sessionId) ??
                accepted.sessions[0];
              const settledWindow =
                settledSession?.windows.find(
                  (candidate) => candidate.windowId === settledSession.activeWindowId,
                ) ?? settledSession?.windows[0];
              const settledPane =
                settledWindow?.panes.find(
                  (candidate) => candidate.paneId === settledWindow.activePaneId,
                ) ?? settledWindow?.panes[0];
              if (settledPane && !isAgentPane(settledPane) && !muxBookkeeping(projectId).retiredKeys.has(settledPane.key))
                setActive(settledPane.key, projectId);
            })
            .catch(() => {});
        }, 0);
      })
      .catch((error: unknown) => {
        // Closing is destructive, so retain the failure in Diagnostics instead
        // of silently restoring the unchanged topology and leaving the user to
        // infer that the action was ignored.
        console.error('Cockpit mux close window failed', error);
        refreshTopology();
        throw error;
      })
      .finally(() => {
        for (const key of closingKeys) closingMuxKeysRef.current.delete(key);
      });
  }, [
    activeId,
    activeWindow,
    commitTopology,
    muxSession,
    refreshTopology,
    remove,
    setActive,
    topology,
  ]);
  /**
   * Fire-and-forget close for keyboard shortcuts: a failure is already logged and the topology refreshed, and its
   * reason is shown (a refusal, such as a window that holds an agent session, is never silent).
   */
  const closeMuxWindow = useCallback(
    (targetWindow?: MuxTopologyWindow): void => {
      const projectId = activeId;
      void endMuxWindow(targetWindow).catch((error: unknown) => {
        if (projectId) reportMuxActionFailure(projectOfScope(projectId), error instanceof Error ? error.message : String(error));
      });
    },
    [activeId, endMuxWindow],
  );

  useEffect(() => {
    if (backend !== 'cockpit-mux' || !activeId) return;
    return agentCockpit.events.onTerminalExit((event) => {
      if (event.projectId !== activeId) return;
      if (closingMuxKeysRef.current.has(event.terminalId)) return;
      if (shouldRetainTerminalAfterExit(event.info.signal)) {
        // Recovery has already seeded this terminal from the daemon's retained
        // screen. Keep its renderer mounted as a read-only snapshot: topology
        // still owns the pane, and disposing its keyed view would leave that
        // mounted pane blank without a new acquire edge.
        return;
      }
      // A normal child exit is a mux lifecycle event, not a tab that can be
      // reattached. Dispose before the key can be reused for a new pane.
      // Commit the daemon topology before disposing the renderer. Otherwise a
      // stale layout can remount this stable key between dispose and remove,
      // which opens an unintended new root mux session.
      void agentCockpit.muxSessions
        .topology(activeId)
        .then((snapshot) => {
          // This completion belongs to the captured project. A user may have
          // activated another project while its daemon topology was loading;
          // never replace that project's visible topology with a background
          // exit result.
          if (isShownScope(activeId)) {
            commitTopology(activeId, snapshot);
          }
          registry.dispose(activeId, 'terminal', event.terminalId);
          remove(event.terminalId, activeId);
        })
        .catch(() => {
          registry.dispose(activeId, 'terminal', event.terminalId);
          remove(event.terminalId, activeId);
        });
    });
  }, [activeId, backend, commitTopology, remove]);

  const toggleMuxZoom = useCallback((): void => {
    const projectId = activeId;
    // Keyboard events may arrive between the daemon response and React's
    // render commit. The store is advanced synchronously by commitTopology, so
    // derive zoom state from it rather than a callback closure that can still
    // describe the preceding unzoomed window.
    const snapshot = projectId ? latestMuxTopology(projectId) : EMPTY_MUX_TOPOLOGY;
    const priorSession = muxSessionRef.current;
    const session =
      snapshot.sessions.find((candidate) => candidate.sessionId === priorSession?.sessionId) ??
      snapshot.sessions.find((candidate) => candidate.sessionId === snapshot.activeSessionId) ??
      priorSession;
    const priorWindow = activeWindowRef.current;
    const window =
      session?.windows.find((candidate) => candidate.windowId === priorWindow?.windowId) ??
      session?.windows.find((candidate) => candidate.windowId === session?.activeWindowId) ??
      priorWindow;
    const paneId = window?.activePaneId ?? activePaneIdRef.current;
    if (!projectId || !session || !window || !paneId) return;
    void agentCockpit.muxSessions
      .zoomPane(projectId, session.sessionId, window.windowId, window.zoomedPaneId ? null : paneId)
      .then((snapshot) => void commitTopology(projectId, snapshot))
      .catch(() => refreshTopology());
  }, [activeId, commitTopology, refreshTopology]);

  useEffect(
    () => () => {
      if (byobuTimerRef.current) window.clearTimeout(byobuTimerRef.current);
      byobuTimerRef.current = null;
      byobuArmedRef.current = false;
    },
    [],
  );

  useEffect(() => {
    if (backend !== 'cockpit-mux' || !activeId) return;
    const consume = (event: KeyboardEvent): void => {
      event.preventDefault();
      // WTerm also observes capture-phase events. Stop sibling listeners here,
      // not merely bubbling, so a mux command can never become terminal input.
      event.stopImmediatePropagation();
    };
    const disarmByobu = (): void => {
      byobuArmedRef.current = false;
      if (byobuTimerRef.current) window.clearTimeout(byobuTimerRef.current);
      byobuTimerRef.current = null;
    };
    const armByobu = (): void => {
      disarmByobu();
      byobuArmedRef.current = true;
      byobuTimerRef.current = window.setTimeout(disarmByobu, 2_000);
    };
    const movePane = (direction: PaneDirection): void => {
      const window = activeWindowRef.current;
      const paneId = activePaneIdRef.current;
      if (!window || !paneId) return;
      const returnKey = `${window.windowId}:${paneId}:${direction}`;
      const rememberedPaneId = muxDirectionalReturnsRef.current.get(returnKey);
      const target =
        window.panes.find((pane) => pane.paneId === rememberedPaneId) ??
        adjacentMuxPane(window.layout, window.panes, paneId, direction);
      if (!target) return;
      muxDirectionalReturnsRef.current.set(
        `${window.windowId}:${target.paneId}:${oppositePaneDirection(direction)}`,
        paneId,
      );
      selectPane(window, target);
    };
    const moveWindow = (delta: -1 | 1): void => {
      // The unified strip's order (terminal and agent tabs) when the workspace hosts this panel.
      if (cycleUnifiedTab(projectOfScope(activeId), delta)) return;
      const session = muxSessionRef.current;
      const window = activeWindowRef.current;
      if (!session || !window) return;
      const windows = terminalMuxWindows(session);
      const index = windows.findIndex((item) => item.windowId === window.windowId);
      if (index < 0 || windows.length < 2) return;
      const target = windows[(index + delta + windows.length) % windows.length];
      if (target) selectWindow(target);
    };
    // A key belongs to the body it was typed in: an attachment's panel acts only on keys inside its own root, and the
    // home panel never on keys inside an attachment's body (P4.5). With no attachment body mounted nothing changes.
    const ownsTarget = (target: EventTarget | null): boolean =>
      scopeId
        ? target instanceof Node && !!rootRef.current?.contains(target)
        : !(target instanceof Element && target.closest('[data-terminal-scope-body]'));
    const onKey = (event: KeyboardEvent): void => {
      if (!isTerminalKeyboardTarget(event.target)) {
        // Never let a delayed prefix consume keys in settings, dialogs, or
        // other panels after focus has left the terminal surface.
        disarmByobu();
        return;
      }
      if (!ownsTarget(event.target)) return;
      const result = reduceMuxKeyboard(
        event,
        { byobuArmed: byobuArmedRef.current },
        {
          isMac: navigator.platform.toUpperCase().includes('MAC'),
          byobuKeybindings: useSettingsStore.getState().settings.byobuKeybindings,
        },
      );
      if (!result.consume) return;
      consume(event);
      if (result.nextState.byobuArmed) armByobu();
      else disarmByobu();
      switch (result.action?.type) {
        case 'pane.move':
          movePane(result.action.direction);
          break;
        case 'window.move':
          moveWindow(result.action.delta);
          break;
        case 'window.new':
          // Cmd/Ctrl+T must create a daemon window, not a renderer-only tab.
          if (!createUnifiedTerminal(projectOfScope(activeId))) void createMuxWindow();
          break;
        case 'pane.split':
          createMuxSplit(result.action.direction);
          break;
        case 'window.close': {
          // A harness window asks first, exactly like closing its strip tab (the workspace owns that dialog). Only the
          // home body asks: the workspace's tabs are matched by daemon window id, and an attachment's daemon numbers
          // its windows on its own (P4.5), so its window-2 is not the home's window-2. An attachment closes its own.
          const target = activeWindowRef.current;
          if (!(target && !scopeId && closeUnifiedHarnessTerminal(projectOfScope(activeId), target.windowId))) closeMuxWindow();
          break;
        }
        case 'pane.zoom.toggle':
          toggleMuxZoom();
          break;
        case 'pane.sendCtrlA': {
          const terminalKey = activeMuxKeyRef.current;
          if (terminalKey)
            void agentCockpit.terminal
              .write(terminalKey, '\x01', 'input', activeId)
              .catch(() => {});
          break;
        }
      }
    };
    const onFocusIn = (event: FocusEvent): void => {
      if (!isTerminalKeyboardTarget(event.target)) disarmByobu();
    };
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('focusin', onFocusIn, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('focusin', onFocusIn, true);
    };
  }, [
    activeId,
    backend,
    scopeId,
    closeMuxWindow,
    createMuxSplit,
    createMuxWindow,
    selectPane,
    selectWindow,
    toggleMuxZoom,
  ]);

  // The unified strip's mux adapter drives these daemon transactions through the registry.
  const muxActionsRef = useRef<MuxTabActions>({
    select: () => {},
    create: () => Promise.resolve(null),
    close: () => Promise.resolve(),
  });
  muxActionsRef.current = {
    select: (windowId) => {
      const target = muxWindows.find((w) => w.windowId === windowId);
      if (target) selectWindow(target);
    },
    create: (directory, harness) => createMuxWindow(directory, harness),
    close: (windowId) => {
      const target = muxWindows.find((w) => w.windowId === windowId);
      if (!target) {
        // Not in this panel's topology (a window just created that it has not committed): the daemon's own
        // topology decides. Absent there too means it is already gone; present means the panel must catch up first.
        const projectId = activeId;
        if (!projectId) return Promise.reject(new Error('That terminal window is not in the topology.'));
        return agentCockpit.muxSessions.topology(projectId).then((snapshot) => {
          const present = snapshot.sessions.some((session) => session.windows.some((w) => w.windowId === windowId));
          if (!present) return;
          commitTopology(projectId, snapshot);
          throw new MuxPanelCatchingUpError();
        });
      }
      // Close by identity: a background tab is closed without changing the current window.
      return endMuxWindow(target);
    },
  };
  useEffect(() => {
    if (!activeId || backend !== 'cockpit-mux') return;
    return registerMuxTabActions(activeId, {
      select: (id) => muxActionsRef.current.select(id),
      create: (directory, harness) => muxActionsRef.current.create(directory, harness),
      close: (id) => muxActionsRef.current.close(id),
    });
  }, [activeId, backend]);

  if (!activeId) {
    return <NoProjectState detail="Open a project to start a terminal." />;
  }

  // Reset the active tab: detach the host PTY, then re-acquire to reattach the
  // tmux session fresh (token bump must follow the await so re-open happens after
  // the old node-pty is gone, not alongside it).
  const resetActive = async (): Promise<void> => {
    if (!activeKey) return;
    await registry.reset(activeId, 'terminal', activeKey);
    setResetTokens((t) => ({ ...t, [activeKey]: (t[activeKey] ?? 0) + 1 }));
  };

  const paneActions = (
    <>
      <IconButton
        label="Reset terminal (reattach session)"
        size="sm"
        disabled={!activeKey}
        onClick={() => void resetActive()}
      >
        <RefreshIcon />
      </IconButton>
      <Button size="sm" title="Manage sessions" onClick={() => setSessionsOpen(true)}>
        Sessions
      </Button>
    </>
  );
  const inStrip = hideTabStrip && stripSlot !== null;

  return (
    <div
      ref={rootRef}
      className="flex h-full min-h-0 flex-col bg-bg"
      data-terminal-shortcut-scope
      {...(scopeId ? { 'data-terminal-scope-body': '' } : {})}
    >
      {/* An attachment's body has no pane actions or Sessions dialog of its own (the home panel's stay in the strip). */}
      {!scopeId && inStrip && stripSlot ? <StripPaneActions slot={stripSlot}>{paneActions}</StripPaneActions> : null}
      {inStrip || scopeId ? null : (
        <TabbedPanelHeader
          tabs={
            hideTabStrip ? null : (
              <>
                {backend === 'cockpit-mux' && muxSession
                  ? muxWindows.map((window, index) => (
                      <div
                        key={window.windowId}
                        onClick={() => selectWindow(window)}
                        className={cn(
                          'group flex cursor-pointer items-center gap-1 border-t-2 px-2.5 py-1 text-xs',
                          window.windowId === activeWindow?.windowId
                            ? 'border-accent bg-bg text-fg'
                            : 'border-transparent text-dim hover:bg-elev hover:text-fg',
                        )}
                      >
                        <span>Window {index + 1}</span>
                      </div>
                    ))
                  : keys.map((k) => (
                      <div
                        key={k}
                        onClick={() => setActive(k)}
                        className={cn(
                          'group flex cursor-pointer items-center gap-1 border-t-2 px-2.5 py-1 text-xs',
                          k === activeKey
                            ? 'border-accent bg-bg text-fg'
                            : 'border-transparent text-dim hover:bg-elev hover:text-fg',
                        )}
                      >
                        <span>{k}</span>
                        {keys.length > 1 && (
                          <span
                            role="button"
                            aria-label={`Close terminal ${k}`}
                            className="opacity-0 group-hover:opacity-100"
                            onClick={(e) => {
                              e.stopPropagation();
                              // Tear down the renderer instance; store.close kills the session.
                              registry.dispose(activeId, 'terminal', k);
                              void close(k);
                            }}
                          >
                            <CloseIcon size={12} />
                          </span>
                        )}
                      </div>
                    ))}
                {backend !== 'cockpit-mux' && (
                  <IconButton label="New terminal" size="sm" onClick={() => add()}>
                    <PlusIcon />
                  </IconButton>
                )}
              </>
            )
          }
          actions={paneActions}
        />
      )}
      {scopeId ? null : <SessionsDialog open={sessionsOpen} onOpenChange={setSessionsOpen} />}
      <div className="relative min-h-0 flex-1">
        {backend === 'cockpit-mux' && muxSession ? (
          <div className="relative h-full min-h-0">
            {muxWindows.map((window) => {
              const visible = window.windowId === activeWindow?.windowId;
              const panes = window.zoomedPaneId
                ? window.panes.filter((pane) => pane.paneId === window.zoomedPaneId)
                : window.panes;
              return (
                <div
                  key={window.windowId}
                  className="absolute inset-0"
                  // WTerm virtualizes scrollback from its host's layout box. A
                  // display:none window collapses that box to zero and lets a
                  // retained renderer preserve an obsolete virtual range.
                  // Keep previously visited windows measurable but hidden and
                  // non-interactive, so selecting one restores its live screen.
                  style={{
                    display: 'block',
                    visibility: visible ? 'visible' : 'hidden',
                    pointerEvents: visible ? 'auto' : 'none',
                  }}
                  aria-hidden={!visible}
                >
                  <MuxLayout
                    layout={
                      window.zoomedPaneId
                        ? {
                            paneId: window.zoomedPaneId,
                            direction: null,
                            ratio: null,
                            first: null,
                            second: null,
                          }
                        : window.layout
                    }
                    panes={panes}
                    projectId={activeId}
                    activePaneId={window.activePaneId}
                    visible={visible}
                    resetTokens={resetTokens}
                    onSelect={(pane) => {
                      // A direct pane selection begins a new navigation
                      // intent; it must not inherit a branch-return hint
                      // from a previous keyboard route.
                      muxDirectionalReturnsRef.current.clear();
                      selectPane(window, pane);
                    }}
                    onResize={(paneId, ratio) => {
                      void agentCockpit.muxSessions
                        .resizeSplit(activeId, muxSession.sessionId, window.windowId, paneId, ratio)
                        .then((sessions) => void commitTopology(activeId, sessions))
                        .catch(() => {});
                    }}
                  />
                </div>
              );
            })}
          </div>
        ) : backend === 'cockpit-mux' && pendingMuxKey && activeKey ? (
          // A newly added mux key must mount once even when another logical
          // session already exists. Its open creates that new daemon session;
          // mounting an unrelated key (especially a retained Run TTY) here
          // would reparent it into the interactive Terminal workspace.
          <div className="absolute inset-0" aria-hidden="false">
            <XtermView
              projectId={activeId}
              terminalKey={activeKey}
              visible
              resetToken={resetTokens[activeKey] ?? 0}
            />
          </div>
        ) : (
          keys.map((k) => (
            <div key={k} className="absolute inset-0">
              <XtermView
                projectId={activeId}
                terminalKey={k}
                visible={k === activeKey}
                resetToken={resetTokens[k] ?? 0}
              />
            </div>
          ))
        )}
      </div>
    </div>
  );
}

function MuxLayout({
  layout,
  panes,
  projectId,
  activePaneId,
  visible,
  resetTokens,
  onSelect,
  onResize,
  layoutEpoch = JSON.stringify(layout),
}: {
  layout: MuxTopologyLayoutNode | null;
  panes: MuxTopologyPane[];
  projectId: string;
  activePaneId: string | null;
  visible: boolean;
  resetTokens: Record<string, number>;
  onSelect(pane: MuxTopologyPane): void;
  onResize(paneId: string, ratio: number): void;
  /** Stable root-tree signature propagated to every retained leaf. */
  layoutEpoch?: string;
}): JSX.Element {
  if (!layout || layout.paneId) {
    const pane = panes.find((item) => item.paneId === layout?.paneId) ?? panes[0];
    if (!pane) return <div className="h-full bg-bg" />;
    return (
      <div
        data-mux-pane={pane.paneId}
        className={cn(
          // Keep every pane visually distinct in both renderer implementations.
          // The active treatment is a real border rather than a ring, so the
          // available terminal rectangle remains unambiguous when adjacent panes
          // use the same background colour.
          'h-full min-h-0 min-w-0 overflow-hidden border bg-bg',
          pane.paneId === activePaneId ? 'border-accent' : 'border-border',
        )}
        // An agent pane's body is a portal (one mount per agent, kept across restructures): its slot selects natively.
        onMouseDown={isAgentPane(pane) ? undefined : () => onSelect(pane)}
      >
        {isAgentPane(pane) ? (
          // The agent body fills this pane's pixels. No size is read from it or sent for it. Only an agent the
          // report places in a split has a body here; any other agent pane stays an empty box (its tab has the body).
          <AgentPaneSlot
            key={pane.key}
            projectId={projectId}
            agentId={agentIdOfPaneKey(pane.key) ?? pane.key}
            active={visible && pane.paneId === activePaneId}
            onSelect={() => onSelect(pane)}
          />
        ) : (
        <XtermView
          key={pane.key}
          projectId={projectId}
          terminalKey={pane.key}
          visible={visible}
          focusOnVisible={visible && pane.paneId === activePaneId}
          keepLayoutWhenHidden
          layoutEpoch={layoutEpoch}
          resetToken={resetTokens[pane.key] ?? 0}
        />
        )}
      </div>
    );
  }
  const direction = layout.direction === 'vertical' ? 'column' : 'row';
  const ratio = layout.ratio ?? 0.5;
  return (
    <div
      className="flex h-full min-h-0 min-w-0 gap-px bg-border"
      style={{ flexDirection: direction }}
    >
      <div className="min-h-0 min-w-0" style={{ flex: `${ratio} 1 0%` }}>
        <MuxLayout
          layout={layout.first}
          panes={panes}
          projectId={projectId}
          activePaneId={activePaneId}
          visible={visible}
          resetTokens={resetTokens}
          onSelect={onSelect}
          onResize={onResize}
          layoutEpoch={layoutEpoch}
        />
      </div>
      <div
        role="separator"
        aria-label="Resize split"
        className={
          direction === 'row'
            ? 'w-1 shrink-0 touch-none select-none cursor-col-resize bg-border hover:bg-accent'
            : 'h-1 shrink-0 touch-none select-none cursor-row-resize bg-border hover:bg-accent'
        }
        onPointerDown={(event) => {
          // Keep receiving the drag after the pointer leaves the narrow divider.
          // Without capture, a horizontal (below-split) drag commonly hands its
          // pointer stream to the terminal beneath it before the window handler
          // observes the final position.
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          const divider = event.currentTarget;
          const host = divider.parentElement;
          const targetPaneId = firstLayoutPane(layout.first);
          if (!host || !targetPaneId) return;
          const bounds = host.getBoundingClientRect();
          const move = (pointer: PointerEvent): void => {
            const raw =
              direction === 'row'
                ? (pointer.clientX - bounds.left) / bounds.width
                : (pointer.clientY - bounds.top) / bounds.height;
            if (Number.isFinite(raw))
              divider.style.opacity = raw >= 0.1 && raw <= 0.9 ? '1' : '0.4';
          };
          const up = (pointer: PointerEvent): void => {
            window.removeEventListener('pointermove', move);
            divider.style.opacity = '';
            if (divider.hasPointerCapture(pointer.pointerId))
              divider.releasePointerCapture(pointer.pointerId);
            const raw =
              direction === 'row'
                ? (pointer.clientX - bounds.left) / bounds.width
                : (pointer.clientY - bounds.top) / bounds.height;
            onResize(targetPaneId, Math.max(0.1, Math.min(0.9, raw)));
          };
          window.addEventListener('pointermove', move);
          window.addEventListener('pointerup', up, { once: true });
        }}
      />
      <div className="min-h-0 min-w-0" style={{ flex: `${1 - ratio} 1 0%` }}>
        <MuxLayout
          layout={layout.second}
          panes={panes}
          projectId={projectId}
          activePaneId={activePaneId}
          visible={visible}
          resetTokens={resetTokens}
          onSelect={onSelect}
          onResize={onResize}
          layoutEpoch={layoutEpoch}
        />
      </div>
    </div>
  );
}

function firstLayoutPane(layout: MuxTopologyLayoutNode | null): string | null {
  if (!layout) return null;
  return layout.paneId ?? firstLayoutPane(layout.first) ?? firstLayoutPane(layout.second);
}

/**
 * Resolve the one exact mux window a destructive toolbar action captured.
 * Unlike selection helpers, this deliberately has no active/first fallback:
 * topology changing while a close is in flight must make that action a no-op.
 */
export function muxWindowCloseTarget(
  topology: MuxTopologySession[],
  sessionId: string,
  windowId: string,
): { session: MuxTopologySession; window: MuxTopologyWindow } | null {
  const session = topology.find((candidate) => candidate.sessionId === sessionId);
  const window = session?.windows.find((candidate) => candidate.windowId === windowId);
  return session && window ? { session, window } : null;
}

function oppositePaneDirection(direction: PaneDirection): PaneDirection {
  return ({ left: 'right', right: 'left', up: 'down', down: 'up' } as const)[direction];
}
