import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  useProjectsStore,
  useSessionStore,
  isConnected,
  isDisconnected,
  logDiagnostic,
} from '../providerClient';
import { useSettingsStore } from '../settings';
import { selectActiveView, useTmuxStore } from './tmuxStore';
import { PaneTree, firstPaneId, paneIds } from './PaneXterm';
import * as paneRegistry from './controlPaneRegistry';
import { FOCUS_TERMINAL_EVENT } from '../terminal/terminalRegistry';
import { isHostVisible } from '../terminal/hostVisibility';
import { isTerminalKeyboardTarget } from '../terminal/keyboardScope';
import { createUnifiedTerminal, cycleUnifiedTab } from '../workspace/unifiedTabNav';
import { registerControlTabActions, type ControlTabActions } from './controlTabActions';
import { readFocus, writeFocus } from '../workspace/focusMemory';
import {
  acquireControlSession,
  controlBridgeReady,
  createTerminalWindow,
  ON_SCREEN,
  filterVisibleTabs,
  nudgeClientSize,
  nudgePaneRows,
  pushClientSize,
  queueRefreshForOtherVisibleTabs,
  queueRefreshForOtherWindows,
  queueWindowRefresh,
  releaseControlSession,
  subscribeReinit,
  syncFromTmux,
  takePendingWindowRefresh,
  visibleTabWindowIds,
} from './controlSession';
import { escapeFormat, killWindow as killWindowCmd, renameWindow as renameWindowCmd } from '@shared/tmux';
import { ConfirmDialog, DropdownMenu, IconButton, StateBlock, TabbedPanelHeader, cn } from '../ui';
import { NoProjectState, OfflineState } from '../workspace/panelStates';
import { StripPaneActions, useStripActionsSlot } from '../workspace/stripActionsSlot';
import { isMacPlatform } from '../workspace/tabShortcuts';
import { TerminalFailedState } from '../terminal/TerminalFailedState';
import { mayTakeFocusAutomatically } from '../globalArea/areaFocus';
import {
  ChevronDownIcon,
  CloseIcon,
  MaximizeIcon,
  PlusIcon,
  RefreshIcon,
  RestoreIcon,
  SplitDownIcon,
  SplitRightIcon,
} from '../ui/icons';
import type { LayoutNode } from '@shared/tmux';

/** The size tmux gives a pane (its layout cell), for the active pane's label. */
function leafOf(node: LayoutNode | null, paneId: string): Extract<LayoutNode, { type: 'leaf' }> | null {
  if (!node) return null;
  if (node.type === 'leaf') return node.paneId === paneId ? node : null;
  for (const child of node.children) {
    const hit = leafOf(child, paneId);
    if (hit) return hit;
  }
  return null;
}

/**
 * Control-mode terminal surface (flag-gated alternative to the session-per-tab
 * panel). The per-project `tmux -CC` session is the source of truth: tmux windows
 * render as tabs and panes as splits, each pane bound to its own registry-owned
 * xterm. State is namespaced per project and never reset on switch, so revisiting
 * a project shows its windows instantly. Reserved windows (`persistent`, `run-1`)
 * and windows without a layout yet are hidden from the tab strip.
 */
/** pushClientSize that ignores a hidden (zero-size) host; the visible transition
 *  re-fires the host ResizeObserver, which pushes once (lastSentSize dedupes). */
function pushClientSizeIfVisible(host: HTMLElement | null): void {
  if (isHostVisible(host)) pushClientSize(host);
}

export function ControlTerminalPanel({
  hideTabStrip = false,
}: {
  /** Hosted by the unified workspace: its strip replaces this panel's own tab headers. */
  hideTabStrip?: boolean;
} = {}): JSX.Element {
  const activeId = useProjectsStore((s) => s.activeId);
  // Hosted by the unified workspace: where this panel's pane actions go (the strip), else null.
  const stripSlot = useStripActionsSlot();
  const isOpen = useTmuxStore((s) => selectActiveView(s).isOpen);
  const openError = useTmuxStore((s) => selectActiveView(s).openError);
  const providerConnected = useSessionStore(isConnected(activeId));
  const providerDisconnected = useSessionStore(isDisconnected(activeId));
  const providerReconnecting = useSessionStore((s) => (activeId ? s.statuses[activeId]?.state === 'reconnecting' : false));
  const windowOrder = useTmuxStore((s) => selectActiveView(s).windowOrder);
  const windows = useTmuxStore((s) => selectActiveView(s).windows);
  const panes = useTmuxStore((s) => selectActiveView(s).panes);
  const storeActivePaneId = useTmuxStore((s) => selectActiveView(s).activePaneId);
  const storeActiveWindowId = useTmuxStore((s) => selectActiveView(s).activeWindowId);
  // Pause-mode (gated): whether the active pane is currently paused by tmux flow
  // control. Drives the resume effect below. Always false unless pause-mode is on.
  const activePanePaused = useTmuxStore((s) => {
    const v = selectActiveView(s);
    return v.activePaneId ? (v.panes[v.activePaneId]?.paused ?? false) : false;
  });
  const [selectedWindow, setSelectedWindow] = useState<string | null>(null);
  const [activePaneId, setActivePaneId] = useState<string | null>(null);
  // Inline tab rename: the window id being edited (null = none) + its draft text.
  const [editingWindow, setEditingWindow] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [closingWindow, setClosingWindow] = useState<{ id: string; label: string } | null>(null);
  const [bridgeMissing, setBridgeMissing] = useState(false);
  // The pane id created by the most recent split, captured deterministically
  // from the `split-window -P -F '#{pane_id}'` reply. The active-pane
  // resolution effect PREFERS this id (so the new pane gets visual + keyboard
  // focus) once it actually appears in the window's layout, then clears it.
  // Without this, resolution can run before the new pane is in `layout` and
  // falls back to the old pane — the new split gets visual focus but input
  // focus stays on the original (FR4).
  const pendingActivePaneRef = useRef<string | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  /** Pending rAF id for the focus-on-(re)open effect; cancelled on cleanup. */
  const focusRafRef = useRef(0);

  // Acquire the control session for the active project once it's connected.
  // Teardown on disconnect is owned by panelDataSync (session-scoped: it fires
  // for ANY project's connected->disconnected/failed transition, not just the
  // active one — see teardownControlSession in controlSession.ts and
  // local_repo_explorer-j4p3). This effect only ever ACQUIRES; it must not
  // duplicate that teardown, since a component-local effect keyed on
  // `activeId` cannot observe a BACKGROUNDED project's disconnect (it is not
  // the active one; and with the blocking `projectsStore.activate()` activeId
  // changes only after the reconnect succeeded). The non-blocking `navigate()`
  // (step 4, P4.5) flips activeId first: this effect then waits on
  // `providerConnected` and acquires once the project is connected.
  //
  // useLayoutEffect (not useEffect), local_repo_explorer-tesz: `activeId`
  // (this store) and `selectActiveView`'s data (tmuxStore's OWN, separate
  // `activeProjectId`) update at different times — this effect's
  // `acquireControlSession` call is what moves the latter into agreement via
  // its synchronous `setActiveProject`. A plain `useEffect` runs AFTER the
  // browser paints, so the mismatched frame — the NEW project's identity
  // paired with the OLD project's windows/tabs/layout — was genuinely
  // visible for one frame on every switch (a flicker; content itself was
  // still correctly sourced per-project once local_repo_explorer-0255
  // landed, so this is a rendering-selection fix, not a correctness one).
  // `useLayoutEffect` runs synchronously in the commit phase before paint,
  // so the correction lands before the browser ever draws the mismatch.
  useLayoutEffect(() => {
    if (!activeId || !providerConnected) return;
    // Invalidate cell-size cache on each project switch so pushClientSize
    // re-measures from the newly active project's panes.
    paneRegistry.invalidateCellSize();
    if (!controlBridgeReady()) {
      setBridgeMissing(true);
      return;
    }
    acquireControlSession(activeId);
    return () => releaseControlSession();
  }, [activeId, providerConnected]);

  // Pause-mode (gated): when tmux flow control pauses the active/visible pane,
  // resume it so the foreground pane never stays stalled; background panes stay
  // paused (the intended memory bound) until activated, which re-runs this. No-op
  // unless pause-mode is enabled — panes only ever carry `paused` then.
  useEffect(() => {
    if (!activeId || !activePanePaused) return;
    const pid = useTmuxStore.getState().byProject[activeId]?.activePaneId;
    if (pid) useTmuxStore.getState().resumePane(activeId, pid);
  }, [activeId, storeActivePaneId, activePanePaused]);

  // Ctrl+` (handled in CockpitWorkspace) asks us to focus the active pane.
  useEffect(() => {
    const onFocus = (): void => paneRegistry.focusEntry(activeId, activePaneIdRef.current);
    window.addEventListener(FOCUS_TERMINAL_EVENT, onFocus);
    return () => window.removeEventListener(FOCUS_TERMINAL_EVENT, onFocus);
  }, [activeId]);

  // Report the panel size so tmux lays out windows/panes. The push is rAF-
  // throttled so a fast drag-resize collapses to at most one IPC per frame, but
  // the LAST event in a sequence still triggers a trailing push one frame after
  // the burst ends. A window-level `resize` listener is the backstop for
  // transitions (macOS green-button fullscreen) that don't always settle the
  // host RO on the final size.
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !isOpen) return;
    let rafId: number | null = null;
    // ResizeObserver.observe() always fires its callback once immediately with
    // the CURRENT size (not a change) — that first firing is a baseline report,
    // not a real resize, so it must not queue every background tab. Without
    // this, every mount of this effect (including a Dockview panel remount when
    // the Terminal panel is closed and reopened, which does not touch tmuxStore
    // state at all) would spuriously mark every visited background tab pending,
    // paying an unneeded hardRecoverTab/nudgePaneRows the next time it's
    // focused — wasted traffic and, for normal-screen panes, a visible
    // clear+rewrite flash on a tab that was never actually stale.
    //
    // The baseline is the last size seen while VISIBLE and is KEPT while the host is
    // hidden: a resize that happened under an agent tab shows up on re-show as a size
    // different from the baseline (a real resize: queue the other tabs), while a re-show
    // at the same size is not one.
    let lastVisibleSize: { w: number; h: number } | null = null;
    const push = (): void => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = null;
        // A hidden (display:none) host reports 0x0: that is not a resize. Skip the
        // push and the refresh queue, and do not consume the first-observation
        // baseline; the visible transition re-fires the observer.
        if (!isHostVisible(host)) return;
        const prevSize = lastVisibleSize;
        lastVisibleSize = { w: host.clientWidth, h: host.clientHeight };
        pushClientSize(host);
        // A refresh queued while the host was hidden (a reattach under an agent
        // tab) runs now that it shows; the tab-focus effect cannot, since the
        // current window did not change.
        const shownPid = activeIdRef.current;
        const shownWin = currentWindowRef.current;
        if (shownPid && shownWin && takePendingWindowRefresh(shownPid, shownWin)) {
          void paneRegistry.hardRecoverTab(shownPid, shownWin).catch(() => {});
          nudgeClientSize(host, shownWin);
          nudgePaneRows(shownPid, shownWin);
        }
        // Baseline (first visible observation) or
        // an unchanged size: not a resize, nothing to queue.
        if (!prevSize || (prevSize.w === lastVisibleSize.w && prevSize.h === lastVisibleSize.h)) {
          return;
        }
        // The client resize only actually redraws the ACTIVE window (tmux only
        // SIGWINCHes panes on a real size change, and nudgeClientSize/nudgePaneRows
        // target one window). Every other visible tab's geometry is now stale until
        // it's visited — queue it for a refresh on focus instead of nudging it now
        // (queuing is a Set add: a whole resize drag collapses to one pending entry
        // per window). See queueRefreshForOtherVisibleTabs / takePendingWindowRefresh.
        const pid = activeIdRef.current;
        if (pid) queueRefreshForOtherVisibleTabs(pid, currentWindowRef.current);
      });
    };
    const ro = new ResizeObserver(push);
    ro.observe(host);
    window.addEventListener('resize', push);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      ro.disconnect();
      window.removeEventListener('resize', push);
    };
  }, [isOpen]);

  // On first cold start, the ResizeObserver above fires before any pane has
  // rendered + fit, so getCellSize() returns null and clientCells falls back
  // to the 8x17 default — wrong for any non-default font, so tmux reports a
  // pane width that exceeds what xterm actually renders and the prompt
  // wraps until the user manually resizes. Re-push once the first pane fit
  // populates the real cell metric.
  useEffect(() => {
    return paneRegistry.onCellSizeReady(() => {
      const host = hostRef.current;
      if (host) requestAnimationFrame(() => pushClientSizeIfVisible(host));
    });
  }, []);

  // Restore keyboard focus to the active pane whenever the control session
  // (re)opens OR the active project changes. After a disconnect→reconnect the
  // session is rebuilt (FR4) and after a project switch the panel stays mounted
  // (isOpen unchanged) — in both cases the prior focus is lost and, without
  // this, the user must click the terminal to type. Keyed on activeId too so a
  // switch-back refocuses the project's active pane. Deferred two frames so the
  // (re)built panes have mounted + laid out and the per-project active-pane
  // resolution effect below has settled `activePaneIdRef` before we focus.
  useEffect(() => {
    if (!isOpen) return;
    const r1 = requestAnimationFrame(() => {
      // Never from the All projects area: a project switch leaves the keyboard there.
      const r2 = requestAnimationFrame(() => {
        if (mayTakeFocusAutomatically()) paneRegistry.focusEntry(activeIdRef.current, activePaneIdRef.current);
      });
      focusRafRef.current = r2;
    });
    focusRafRef.current = r1;
    return () => {
      if (focusRafRef.current) cancelAnimationFrame(focusRafRef.current);
    };
  }, [isOpen, activeId]);

  // Font setting changes don't resize the panel, but they DO change the cell
  // size — re-push the client size in tmux cells so the pane width matches the
  // new font (otherwise lines wrap because tmux still believes the old cell
  // size). Double rAF gives each pane's appearance effect time to refit first,
  // so getCellSize() reads the new metrics.
  const fontFamily = useSettingsStore((s) => s.settings.fontFamily);
  const fontSize = useSettingsStore((s) => s.settings.fontSize);
  // Read the byobu toggle into a ref so the once-attached key listener (FA-3)
  // sees the live value without re-binding when the setting flips.
  const byobuKeybindings = useSettingsStore((s) => s.settings.byobuKeybindings);
  const byobuRef = useRef(byobuKeybindings);
  byobuRef.current = byobuKeybindings;
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !isOpen) return;
    const id1 = requestAnimationFrame(() => {
      const id2 = requestAnimationFrame(() => pushClientSizeIfVisible(host));
      // Cancel-safety: only the outer id is observable here; the inner runs at
      // most one frame later.
      void id2;
    });
    return () => cancelAnimationFrame(id1);
    // activeId is included so a PROJECT SWITCH re-pushes the client size: on
    // switch the host pixel size and isOpen are unchanged, so neither the host
    // ResizeObserver nor the font effect fires, and tmux would otherwise keep the
    // previous project's pane width while the reattached xterm fits to the current
    // window — a width mismatch that corrupts the display until a manual resize.
    // The double-rAF lets the reattached panes fit (term.cols ready) before
    // clientCells reads them.
  }, [isOpen, fontFamily, fontSize, activeId]);

  // A font change re-fits EVERY pane's cell size, but the effect above only
  // re-pushes the client size (and thus only visibly re-renders) the ACTIVE
  // window. Queue every other visible tab for a refresh on focus — deliberately
  // NOT keyed on `activeId` (unlike the effect above): a plain project switch
  // must not queue that project's background tabs, only a genuine font change.
  // Every dependency-array effect also fires once on mount (and Dockview
  // remounts this whole component when the Terminal panel is closed and
  // reopened, without touching fontFamily/fontSize at all) — that first firing
  // isn't a font CHANGE, so it must not queue anything either; skip it via a
  // ref that only ever flips once, mirroring the resize effect's `lastVisibleSize` baseline.
  const skippedFirstFontEffect = useRef(false);
  useEffect(() => {
    if (!skippedFirstFontEffect.current) {
      skippedFirstFontEffect.current = true;
      return;
    }
    const pid = activeIdRef.current;
    if (!pid) return;
    queueRefreshForOtherVisibleTabs(pid, currentWindowRef.current);
  }, [fontFamily, fontSize]);

  // The one definition of "real, visible tab" — see filterVisibleTabs.
  const tabWindows = filterVisibleTabs(windowOrder, windows);
  const currentWindow =
    selectedWindow && tabWindows.includes(selectedWindow)
      ? selectedWindow
      : (tabWindows[0] ?? null);
  // `layout` stays the FULL layout (drives pane-id resolution + persistence);
  // `renderLayout` is the zoom-aware view tmux reports (a single pane when
  // zoomed). Zoom can be toggled from inside the app or externally — both arrive
  // via %layout-change, so the view always follows tmux (FR1.2).
  const currentWin = currentWindow ? windows[currentWindow] : undefined;
  const layout = currentWin?.layout ?? null;
  const isZoomed = currentWin?.isZoomed ?? false;
  const renderLayout = currentWin?.visibleLayout ?? layout;
  // What a force close ends: every pane of that tab (at least one).
  const closingPanes = closingWindow
    ? Math.max(1, paneIds(windows[closingWindow.id]?.layout ?? null).length)
    : 0;
  // Show the zoom toggle whenever the window is splittable (>1 pane) or already
  // zoomed (so the lone visible pane still offers an unzoom button — FR1.3).
  const showZoom = paneIds(layout).length > 1 || isZoomed;

  // Track the visible window's active pane. tmux emits two distinct
  // notifications depending on what changed:
  //   - %window-pane-changed: active PANE within a window changed
  //     (split-window, select-pane, click) — drives via storeActivePaneId.
  //   - %session-window-changed: active WINDOW changed (new-window,
  //     select-window) — drives via storeActiveWindowId. Pure window
  //     switches do NOT emit %window-pane-changed.
  // Both windowing notifications can arrive BEFORE the corresponding
  // layout-change, so the effect re-runs on layout/panes/tabWindows
  // updates too — whichever input completes last finishes the focus shift.
  //
  // useLayoutEffect (not useEffect), local_repo_explorer-tesz: `selectedWindow`/
  // `activePaneId` are local state, not namespaced per project, so on a
  // switch they briefly hold the PREVIOUS project's window/pane id until
  // this effect corrects them. Paired with the acquire effect above (also
  // now a layout effect), both corrections settle in the same pre-paint
  // commit pass, so the browser never draws the intermediate (wrong tab
  // highlighted / wrong-project layout) frame — see that effect's comment
  // for the full mechanism.
  useLayoutEffect(() => {
    // First: figure out which window should be visible. The pane's owning
    // window (from store.panes, set by layout-change) wins when known;
    // otherwise fall back to storeActiveWindowId (the case where the
    // active pane id isn't tracked, e.g. just after %session-window-changed
    // before %window-pane-changed for the new window's first pane fires).
    const targetWindow =
      (storeActivePaneId && panes[storeActivePaneId]?.windowId) || storeActiveWindowId;
    if (targetWindow && targetWindow !== currentWindow && tabWindows.includes(targetWindow)) {
      setSelectedWindow(targetWindow);
    }
    // Second: pick the active pane within the (possibly just-switched)
    // window. A just-created split's pane id (captured from the split reply)
    // wins as soon as it appears in the layout — this closes the race where
    // resolution ran before the new pane was laid out and fell back to the old
    // pane, leaving input focus on the original split (FR4). Otherwise prefer
    // tmux's choice, then the current local selection if still in the layout,
    // else fall back to first.
    setActivePaneId((cur) => {
      const pending = pendingActivePaneRef.current;
      if (pending && paneIds(layout).includes(pending)) {
        pendingActivePaneRef.current = null;
        return pending;
      }
      if (storeActivePaneId && paneIds(layout).includes(storeActivePaneId)) {
        return storeActivePaneId;
      }
      if (cur && paneIds(layout).includes(cur)) return cur;
      // Per-project memory: prefer the pane that was active last time this
      // project was open (survives app restart, when tmux state isn't in the
      // store yet), but only if it still exists in the layout.
      const remembered = readFocus('pane', activeId);
      if (remembered && paneIds(layout).includes(remembered)) return remembered;
      return firstPaneId(layout);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, storeActivePaneId, storeActiveWindowId, panes, tabWindows.length, activeId]);

  const activePaneIdRef = useRef<string | null>(activePaneId);
  activePaneIdRef.current = activePaneId;
  const currentWindowRef = useRef<string | null>(currentWindow);
  currentWindowRef.current = currentWindow;
  // Read in effects that run once / on a narrow dep set, so they never re-sync a
  // stale project after a switch.
  const activeIdRef = useRef<string | null>(activeId);
  activeIdRef.current = activeId;

  // Restore live pane displays after a control-channel (re)attach. A SILENT
  // `-CC` reattach (network/keepalive blip, sleep/wake) keeps the project
  // `connected`, so no status transition fires and nothing else re-seeds the
  // panes or forces tmux to re-emit. controlSession fires `subscribeReinit`
  // after the authoritative window sync for a fresh channel epoch; mirror the
  // toolbar HARD refresh (re-seed normal-screen panes from capture-pane so
  // content missed during the drop is recovered + a per-window resize
  // round-trip that SIGWINCHes the apps; alt-screen TUIs are gated to
  // repaint-only inside hardRecoverTab, no runaway scroll) for the tab ON
  // SCREEN right now — same as before this change. Every OTHER visible tab is
  // only QUEUED (see queueRefreshForOtherWindows in controlSession.ts): hard-
  // refreshing every background tab eagerly and concurrently was tried and
  // reverted — it raced tmux's own `%layout-change`/`%window-add` catch-up
  // stream after a reattach and could reseed a tab against layout that was
  // already stale by the time its capture-pane reply landed. The queued
  // refresh instead runs once — and only once — a background tab actually
  // becomes visible (the queued-refresh-on-focus effect below). Subscribed
  // once; reads live state via refs / a fresh store read. Deferred a frame so
  // any panes mounted by the just-synced layout are acquired into the
  // registry first.
  useEffect(() => {
    return subscribeReinit((projectId) => {
      if (projectId !== activeIdRef.current) return; // only the visible project has mounted panes
      requestAnimationFrame(() => {
        const pid = activeIdRef.current;
        if (!pid || pid !== projectId) return;
        const win = currentWindowRef.current;
        if (win && !isHostVisible(hostRef.current)) {
          // A hidden host (an agent tab is showing) measures 0x0: pushing a size
          // or re-seeding now would act on no real geometry. Queue the window;
          // the host-visible observation below runs it once the terminal shows.
          queueWindowRefresh(pid, win);
        } else if (win) {
          void paneRegistry.hardRecoverTab(pid, win).catch(() => {});
          nudgeClientSize(hostRef.current, win);
          nudgePaneRows(pid, win);
        }
        const tabs = visibleTabWindowIds(pid);
        queueRefreshForOtherWindows(pid, tabs, win);
        logDiagnostic(
          'info',
          'control-terminal',
          `reattach-reseed project=${pid} window=${win ?? 'none'} ` +
            `queued=${tabs.filter((id) => id !== win).join(',') || 'none'} trigger=channel-reattach`,
        );
      });
    });
  }, []);

  // Run any refresh queued for the tab that just became visible — either a
  // background tab that was queued at reattach time (above), or one queued
  // after a host resize / font change (both queue every OTHER window; see
  // controlSession.ts). Lazy on purpose: this is the ONLY place a queued
  // refresh actually executes, and it only ever touches the ONE window that
  // just became current, so it can never race a concurrent refresh of another
  // tab. A no-op (`takePendingWindowRefresh` returns false) for the overwhelming
  // majority of tab switches, where nothing was queued.
  useEffect(() => {
    if (!activeId || !currentWindow) return;
    // A hidden host (an agent tab in front) cannot be refreshed or sized: leave the
    // entry queued; the host-visible observation above consumes it on show.
    if (!isHostVisible(hostRef.current)) return;
    if (!takePendingWindowRefresh(activeId, currentWindow)) return;
    const pid = activeId;
    const win = currentWindow;
    void paneRegistry.hardRecoverTab(pid, win).catch(() => {});
    // Pass `win` explicitly — the STORE's activeWindowId may still lag behind
    // this LOCAL currentWindow change (tmux's %session-window-changed reply
    // for the select-window this tab click issued can still be in flight).
    nudgeClientSize(hostRef.current, win);
    nudgePaneRows(pid, win);
    logDiagnostic(
      'info',
      'control-terminal',
      `focus-reseed project=${pid} window=${win} trigger=queued-refresh`,
    );
  }, [activeId, currentWindow]);

  // Persist the active pane per project so it can be restored on switch-back /
  // after an app restart. Guarded on layout membership: during a project switch
  // there is a brief window where `activeId` is the new project but
  // `activePaneId` is still the previous project's pane — writing then would
  // store a stale id under the new project's key. Only persist once the pane id
  // belongs to the current project's layout.
  useEffect(() => {
    if (activeId && activePaneId && paneIds(layout).includes(activePaneId)) {
      writeFocus('pane', activeId, activePaneId);
    }
  }, [activeId, activePaneId, layout]);

  // After a structural command (new-window, split-window, select-window,
  // auto-recovery), re-report size and re-sync window/layout state. Focus
  // follows automatically via the %window-pane-changed mirror effect below
  // — tmux selects the new pane on split/new-window by default and emits
  // the event, which the reducer captures into store.activePaneId.
  // Zoom (`resize-pane -Z`) is NON-structural for sizing: host pixels are
  // unchanged, and a client-size push on a zoomed window makes tmux
  // unzoom+resize+rezoom, redrawing every TUI at the wrong geometry
  // (local_repo_explorer-6ywh). It still re-syncs window/layout state.
  const afterStructural = (opts?: { push?: boolean }): void => {
    if (opts?.push !== false) pushClientSizeIfVisible(hostRef.current);
    const pid = activeIdRef.current;
    if (pid) void syncFromTmux(pid);
  };
  const isZoomToggle = (args: string): boolean => /^resize-pane\s+-Z(\s|$)/.test(args);
  const cmd = (args: string): void => {
    const push = !isZoomToggle(args);
    void useTmuxStore
      .getState()
      .commandOnScreen(args)
      .then(() => afterStructural({ push }))
      .catch(() => {});
  };
  // Open a new terminal tab via the single dir-named creation seam (the title
  // defaults to the directory basename and stays put — automatic-rename is off).
  // `projectId` is passed by the strip-driven path (explicit addressing); the panel's own + stays ambient.
  const newWindow = (directory?: string, projectId?: string): void => {
    void createTerminalWindow(projectId ?? ON_SCREEN, directory)
      .then(() => afterStructural())
      .catch(() => {});
  };
  const target = activePaneId ?? '';

  // The unified strip's control-mode adapter runs these (same verbs as this panel's own
  // tab headers: local selection + afterStructural push/sync). Latest closure via a ref.
  const tabActionsRef = useRef<ControlTabActions>({
    select: () => {},
    create: () => {},
    rename: () => {},
    close: () => {},
  });
  tabActionsRef.current = {
    select: (id) => {
      setSelectedWindow(id);
      cmd(`select-window -t ${id}`);
    },
    create: (directory, projectId) => newWindow(directory, projectId),
    rename: (id, name) => cmd(renameWindowCmd(id, escapeFormat(name.trim()))),
    close: (id) => cmd(killWindowCmd(id)),
  };
  useEffect(() => {
    if (!activeId) return;
    return registerControlTabActions(activeId, {
      select: (id) => tabActionsRef.current.select(id),
      create: (directory) => tabActionsRef.current.create(directory, activeId),
      rename: (id, n) => tabActionsRef.current.rename(id, n),
      close: (id) => tabActionsRef.current.close(id),
    });
  }, [activeId]);

  // Three-tier in-place tab refresh. Both click modes repaint every pane from
  // xterm's OWN buffer (no remount) and force a real client resize round-trip
  // (`nudgeClientSize`) so tmux actually re-emits %output and SIGWINCHes the
  // apps — a same-size push is a tmux no-op, which is why a plain repaint rarely
  // fixed reflow/size desync. The size round-trip starts SYNCHRONOUSLY so it
  // targets the project active at CLICK time. `nudgePaneRows(projectId,
  // windowId)` runs immediately after as the third tier — a per-pane
  // absolute-height resize-pane round-trip — because tmux's layout algorithm
  // propagates a same-axis ±1 row/col client resize to only the FIRST child of
  // a split, so a stacked (top/bottom) split's non-first panes never received
  // the SIGWINCH that makes them visually redraw until this tier was added.
  // The immediately-after placement is load-bearing: rAF callbacks run in
  // registration order and the command channel is FIFO, so it guarantees the
  // per-pane commands execute only after the client-level shrink+restore
  // completes. `hard` (shift-click) additionally re-seeds normal-screen panes
  // from capture-pane for deep desync; alternate-screen panes are left to the
  // resize round-trips' redraw (re-seeding a live TUI would runaway-scroll —
  // gated inside hardRecoverTab), now backed by tier 3's per-pane SIGWINCH too,
  // not just tier 2's (which reaches only the first pane). Emits a structured
  // diagnostic entry — no buffer/screen dump. Full mechanism: see CLAUDE.md
  // "Control-mode tab refresh is three-tier".
  const refreshActiveTab = (hard: boolean): void => {
    const projectId = activeId;
    const windowId = currentWindow;
    if (!projectId || !windowId) return;
    const ids = paneIds(layout);
    if (hard) {
      void paneRegistry.hardRecoverTab(projectId, windowId).catch(() => {});
    } else {
      paneRegistry.recoverTab(projectId, windowId);
    }
    nudgeClientSize(hostRef.current, windowId);
    nudgePaneRows(projectId, windowId);
    const sizes = ids.map((id) => {
      const s = paneRegistry.getPaneTermSize(projectId, id);
      return s ? `${id}:${s.cols}x${s.rows}` : `${id}:?`;
    });
    const mode = hard ? 'hard-refresh' : 'manual-refresh';
    logDiagnostic(
      'info',
      'control-terminal',
      `${mode} project=${projectId} window=${windowId} active=${target || '-'} ` +
        `panes=[${sizes.join(',')}] layout=${ids.join('|')} trigger=${mode}`,
    );
  };

  // If the user closes the last terminal tab, the persistent holder keeps tmux
  // alive — open a fresh terminal. Gated on having had a terminal so it does not
  // race the initial window (ensureWindows owns initial creation).
  const ensuringRef = useRef(false);
  const hadTerminalsRef = useRef(false);
  useEffect(() => {
    if (!isOpen) {
      ensuringRef.current = false;
      hadTerminalsRef.current = false;
      return;
    }
    if (tabWindows.length > 0) {
      hadTerminalsRef.current = true;
      ensuringRef.current = false;
    } else if (hadTerminalsRef.current && !ensuringRef.current) {
      // Effect-driven (the last tab closed), so it names the project this panel shows rather than
      // the on-screen seam: by the time it runs, another project may be on screen in main.
      const pid = activeIdRef.current;
      if (!pid) return;
      ensuringRef.current = true;
      void createTerminalWindow(pid)
        .then(() => afterStructural())
        .catch(() => {});
    }
  }, [isOpen, tabWindows.length]);

  // Keyboard shortcuts: ⌘T new tab · ⌘D vertical split · ⌘⇧D horizontal split ·
  // ⌘⌥arrow move between splits · ⌘⇧[ / ⌘⇧] previous/next tab.
  // Split and capture the new pane id from the reply (`-P -F '#{pane_id}'`),
  // recording it as the pending-active pane so the resolution effect moves
  // BOTH visual and keyboard focus to it once it lands in the layout (FR4).
  // One definition for the ⌘D / ⇧⌘D chords and the strip's Split buttons.
  const splitPane = (dir: 'h' | 'v', tgt: string): void => {
    void useTmuxStore
      .getState()
      .commandOnScreen(`split-window -${dir} -t ${tgt} -P -F '#{pane_id}'`)
      .then((r) => {
        const newId = r.lines[0]?.trim();
        if (newId) pendingActivePaneRef.current = newId;
        afterStructural();
      })
      .catch(() => {});
  };
  const splitPaneRef = useRef(splitPane);
  splitPaneRef.current = splitPane;
  useEffect(() => {
    const splitPane = (dir: 'h' | 'v', tgt: string): void => splitPaneRef.current(dir, tgt);
    const navPane = (flag: 'L' | 'R' | 'U' | 'D'): void => {
      void useTmuxStore
        .getState()
        .commandOnScreen(`select-pane -${flag}`)
        .then(async () => {
          try {
            const r = await useTmuxStore.getState().commandOnScreen('display-message -p "#{pane_id}"');
            const id = r.lines[0]?.trim();
            if (id) setActivePaneId(id);
          } catch {
            /* ignore */
          }
        })
        .catch(() => {});
    };
    const navTab = (dir: -1 | 1): void => {
      // The unified strip's order (terminal and agent tabs) when the workspace hosts this panel.
      if (cycleUnifiedTab(activeIdRef.current, dir)) return;
      const tabs = visibleTabWindowIds(activeIdRef.current ?? '');
      const idx = currentWindowRef.current ? tabs.indexOf(currentWindowRef.current) : -1;
      if (idx < 0 || tabs.length === 0) return;
      const next = tabs[(idx + dir + tabs.length) % tabs.length];
      if (next) {
        setSelectedWindow(next);
        void useTmuxStore
          .getState()
          .commandOnScreen(`select-window -t ${next}`)
          .then(() => afterStructural())
          .catch(() => {});
      }
    };
    const onKey = (e: KeyboardEvent): void => {
      if (!isTerminalKeyboardTarget(e.target)) return;
      if (!e.metaKey) return;
      const tgt = activePaneIdRef.current ?? '';
      if (e.altKey) {
        const dir = { ArrowLeft: 'L', ArrowRight: 'R', ArrowUp: 'U', ArrowDown: 'D' }[e.key];
        if (dir) {
          e.preventDefault();
          navPane(dir as 'L' | 'R' | 'U' | 'D');
        }
        return;
      }
      if (e.shiftKey && (e.code === 'BracketLeft' || e.code === 'BracketRight')) {
        e.preventDefault();
        navTab(e.code === 'BracketLeft' ? -1 : 1);
        return;
      }
      const k = e.key.toLowerCase();
      if (k === 't' && !e.shiftKey) {
        e.preventDefault();
        // A held key opens one tab, not one per repeat (as matchTabShortcut).
        if (e.repeat) return;
        // The unified strip opens it in the launching tab's directory.
        if (createUnifiedTerminal(activeIdRef.current)) return;
        void createTerminalWindow(ON_SCREEN)
          .then(() => afterStructural())
          .catch(() => {});
      } else if (k === 'd' && !e.shiftKey && tgt) {
        e.preventDefault();
        splitPane('h', tgt);
      } else if (k === 'd' && e.shiftKey && tgt) {
        e.preventDefault();
        splitPane('v', tgt);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // Byobu/screen-style keybindings (opt-in, FA-3). Attached ONCE; gated live on
  // byobuRef so toggling the setting takes effect without re-binding. Captured
  // before xterm (capture phase + stopImmediatePropagation) so the Ctrl+a prefix
  // byte never reaches the pane program. Coexists with the ⌘ shortcuts above.
  useEffect(() => {
    let armed = false; // Ctrl+a prefix pending
    let armTimer: ReturnType<typeof setTimeout> | null = null;
    const disarm = (): void => {
      armed = false;
      if (armTimer) {
        clearTimeout(armTimer);
        armTimer = null;
      }
    };
    const arm = (): void => {
      armed = true;
      if (armTimer) clearTimeout(armTimer);
      // Auto-disarm after 2s (screen behaviour).
      armTimer = setTimeout(() => {
        armed = false;
        armTimer = null;
      }, 2000);
    };
    const run = (args: string): void => {
      const push = !isZoomToggle(args);
      void useTmuxStore
        .getState()
        .commandOnScreen(args)
        .then(() => afterStructural({ push }))
        .catch(() => {});
    };
    // Move active-window selection by `dir`, wrapping (mirrors the ⌘⇧[ / ] nav).
    const navTab = (dir: -1 | 1): void => {
      // The unified strip's order (terminal and agent tabs) when the workspace hosts this panel.
      if (cycleUnifiedTab(activeIdRef.current, dir)) return;
      const tabs = visibleTabWindowIds(activeIdRef.current ?? '');
      const idx = currentWindowRef.current ? tabs.indexOf(currentWindowRef.current) : -1;
      if (idx < 0 || tabs.length === 0) return;
      const next = tabs[(idx + dir + tabs.length) % tabs.length];
      if (next) {
        setSelectedWindow(next);
        run(`select-window -t ${next}`);
      }
    };
    const onByobuKey = (e: KeyboardEvent): void => {
      if (!isTerminalKeyboardTarget(e.target)) {
        disarm();
        return;
      }
      if (!byobuRef.current) return;
      const projectId = activeIdRef.current;
      if (!projectId) return;
      const tgt = activePaneIdRef.current;
      // Shift+Arrow → pane navigation (no prefix). Only when no other modifier
      // is held so it doesn't clash with text selection shortcuts.
      if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const dir = { ArrowLeft: 'L', ArrowRight: 'R', ArrowUp: 'U', ArrowDown: 'D' }[e.key];
        if (dir) {
          e.preventDefault();
          e.stopImmediatePropagation();
          run(`select-pane -${dir}`);
        }
        return;
      }
      // Armed: this keystroke is the suffix after Ctrl+a. Always consume it.
      if (armed) {
        e.preventDefault();
        e.stopImmediatePropagation();
        disarm();
        const k = e.key.toLowerCase();
        if (k === 'z' && tgt) run(`resize-pane -Z -t ${tgt}`);
        else if (k === 'n') navTab(1);
        else if (k === 'p') navTab(-1);
        else if (k === 'a' && tgt) {
          // Readline escape hatch: send a literal Ctrl+a (0x01) to the shell so
          // beginning-of-line stays reachable while Ctrl+a is the prefix.
          void useTmuxStore
            .getState()
            .sendInput(projectId, tgt, '\x01')
            .catch(() => {});
        }
        // Any other suffix is swallowed silently (screen behaviour).
        return;
      }
      // Arm on a bare Ctrl+a (no other modifiers).
      if (
        e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        !e.shiftKey &&
        (e.key === 'a' || e.code === 'KeyA')
      ) {
        e.preventDefault();
        e.stopImmediatePropagation();
        arm();
      }
    };
    const onFocusIn = (e: FocusEvent): void => {
      if (!isTerminalKeyboardTarget(e.target)) disarm();
    };
    window.addEventListener('keydown', onByobuKey, true);
    window.addEventListener('focusin', onFocusIn, true);
    return () => {
      window.removeEventListener('keydown', onByobuKey, true);
      window.removeEventListener('focusin', onFocusIn, true);
      disarm();
    };
  }, []);

  if (!activeId) {
    return <NoProjectState detail="Open a project to start a terminal." />;
  }
  if (bridgeMissing) {
    return (
      <StateBlock
        kind="error"
        title="Restart required"
        detail="Restart the app (or the dev server) to enable tmux control mode — the preload bridge changed and cannot hot-reload."
      />
    );
  }
  if (providerDisconnected) {
    return <OfflineState projectId={activeId} what="its terminal" />;
  }
  if (openError && providerReconnecting) {
    // The control channel dropped and main is reattaching on its own: not a failure yet.
    return <StateBlock kind="loading" title="Reconnecting to the terminal…" />;
  }
  if (openError) {
    // openError is set only by an open main refused or a local session that ended; main logs both.
    return (
      <TerminalFailedState reason={openError} logged projectId={activeId} onRetry={() => acquireControlSession(activeId)} />
    );
  }

  // Pane actions (docs/design/ui-ux-revamp.md, "Window strip and terminal"): the same verbs as the
  // chords and the pane's own zoom button, with the same handlers. Hosted by the unified workspace they
  // sit at the right end of its tab strip; standalone they stay in this panel's header row.
  const mac = isMacPlatform();
  const splitDisabled = !target ? 'No pane is active yet.' : null;
  const zoomDisabled = !target || !showZoom ? 'Only one pane: nothing to zoom.' : null;
  const refreshDisabled = !layout;
  const paneActions = (
    <>
      <IconButton
        label={splitDisabled ?? (mac ? 'Split right (⌘D)' : 'Split right')}
        size="sm"
        disabled={splitDisabled !== null}
        {...(mac ? { 'aria-keyshortcuts': 'Meta+D' } : {})}
        onClick={() => splitPane('h', target)}
      >
        <SplitRightIcon />
      </IconButton>
      <IconButton
        label={splitDisabled ?? (mac ? 'Split down (⇧⌘D)' : 'Split down')}
        size="sm"
        disabled={splitDisabled !== null}
        {...(mac ? { 'aria-keyshortcuts': 'Meta+Shift+D' } : {})}
        onClick={() => splitPane('v', target)}
      >
        <SplitDownIcon />
      </IconButton>
      <IconButton
        label={zoomDisabled ?? (isZoomed ? 'Unzoom pane' : 'Zoom pane')}
        size="sm"
        disabled={zoomDisabled !== null}
        aria-pressed={isZoomed}
        onClick={() => cmd(`resize-pane -Z -t ${target}`)}
      >
        {isZoomed ? <RestoreIcon /> : <MaximizeIcon />}
      </IconButton>
      {/* Refresh keeps click (redraw) and shift-click (reload from tmux); the menu names both. */}
      <span className="flex items-center" data-refresh-control>
        <IconButton
          label="Refresh tab (shift-click to reload from tmux)"
          size="sm"
          disabled={refreshDisabled}
          className="rounded-r-none"
          onClick={(e) => refreshActiveTab(e.shiftKey)}
        >
          <RefreshIcon />
        </IconButton>
        <DropdownMenu
          label="Refresh"
          returnFocus
          trigger={
            <IconButton label="Refresh options" size="sm" disabled={refreshDisabled} className="w-[16px] rounded-l-none">
              <ChevronDownIcon size={12} />
            </IconButton>
          }
          items={[
            {
              label: 'Redraw this tab',
              description: 'Repaints and nudges the size so programs redraw. Safe for full-screen programs.',
              shortcut: 'Click',
              onSelect: () => refreshActiveTab(false),
            },
            {
              label: 'Reload from tmux',
              description: 'Also re-reads the scrollback of shell panes. Full-screen programs are only redrawn.',
              shortcut: '⇧ Click',
              onSelect: () => refreshActiveTab(true),
            },
          ]}
        />
      </span>
      <IconButton label="Kill pane" size="sm" disabled={!target} onClick={() => cmd(`kill-pane -t ${target}`)}>
        <CloseIcon />
      </IconButton>
    </>
  );
  // The active pane of a split carries a line along its top edge and a floating label (an overlay: it takes
  // no rows, so the size reported to tmux is unchanged). A single or zoomed pane needs no marking.
  const shownPanes = paneIds(renderLayout);
  const activeLeaf = activePaneId && shownPanes.length > 1 ? leafOf(renderLayout, activePaneId) : null;
  const activeLabel = activeLeaf
    ? `pane ${paneIds(layout).indexOf(activeLeaf.paneId) + 1} of ${paneIds(layout).length} · ${activeLeaf.w}×${activeLeaf.h}`
    : null;
  const inStrip = hideTabStrip && stripSlot !== null;

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg" data-terminal-shortcut-scope>
      {inStrip && stripSlot ? <StripPaneActions slot={stripSlot}>{paneActions}</StripPaneActions> : null}
      {inStrip ? null : (
        <TabbedPanelHeader
          tabs={
            hideTabStrip ? null : (
              <>
                {tabWindows.map((id, i) => {
                  const w = windows[id];
                  const name = w?.name;
                  // The title is the tmux WINDOW NAME — stable (automatic-rename off),
                  // defaulted to the directory basename at creation, and user-settable
                  // by double-click. Fall back to the 1-based index when unnamed. The
                  // live SCREEN-title displayName is now hover-only (tooltip), so the
                  // tab no longer drifts to the last command.
                  const label = name && name !== id ? name : String(i + 1);
                  const titleAttr = [
                    id,
                    name && name !== id ? name : null,
                    w?.displayName && w.displayName !== name ? w.displayName : null,
                  ]
                    .filter(Boolean)
                    .join(' · ');
                  const commitRename = (): void => {
                    const next = editDraft.trim();
                    // tmux format-expands rename-window args; escape `#` as `##` so a
                    // literal `#` in the user's title isn't read as a format directive.
                    if (next && next !== name) cmd(renameWindowCmd(id, escapeFormat(next)));
                    setEditingWindow(null);
                  };
                  return editingWindow === id ? (
                    <input
                      key={id}
                      autoFocus
                      value={editDraft}
                      onChange={(e) => setEditDraft(e.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') commitRename();
                        else if (e.key === 'Escape') setEditingWindow(null);
                        e.stopPropagation();
                      }}
                      className="w-24 border-t-2 border-accent bg-bg px-2.5 py-1 text-[13px] text-fg outline-none"
                    />
                  ) : (
                    <div
                      key={id}
                      title={titleAttr}
                      onClick={() => {
                        setSelectedWindow(id);
                        // Select in tmux so split/pane navigation targets this window.
                        cmd(`select-window -t ${id}`);
                      }}
                      onDoubleClick={() => {
                        setEditDraft(name && name !== id ? name : '');
                        setEditingWindow(id);
                      }}
                      className={cn(
                        'group flex cursor-pointer items-center gap-1 border-t-2 py-1 pl-2.5 pr-1 text-[13px]',
                        id === currentWindow
                          ? 'border-accent bg-bg text-fg'
                          : 'border-transparent text-dim hover:bg-elev hover:text-fg',
                      )}
                    >
                      {label}
                      <button
                        type="button"
                        aria-label={`Force close tab ${label}`}
                        title="Force close (kills every pane in this tab)"
                        onClick={(e) => {
                          e.stopPropagation();
                          setClosingWindow({ id, label });
                        }}
                        className={cn(
                          'flex h-4 w-4 items-center justify-center rounded-sm leading-none outline-none',
                          'hover:bg-elev hover:text-removed focus-ring',
                          id === currentWindow ? 'opacity-60' : 'opacity-0',
                          'group-hover:opacity-100',
                        )}
                      >
                        <CloseIcon size={12} />
                      </button>
                    </div>
                  );
                })}
                <IconButton label="New tmux window" size="sm" onClick={() => newWindow()}>
                  <PlusIcon />
                </IconButton>
              </>
            )
          }
          actions={paneActions}
        />
      )}
      <div ref={hostRef} className="relative min-h-0 flex-1">
        {renderLayout ? (
          <PaneTree
            projectId={activeId}
            node={renderLayout}
            activePaneId={activePaneId}
            onFocusPane={(id) => {
              setActivePaneId(id);
              // Tell tmux too so its active-pane state matches the click;
              // the resulting %window-pane-changed is a no-op via the
              // mirror effect since storeActivePaneId already equals id.
              void useTmuxStore
                .getState()
                .commandOnScreen(`select-pane -t ${id}`)
                .catch(() => {});
            }}
            showZoom={showZoom}
            isZoomed={isZoomed}
            onZoomPane={(id) => cmd(`resize-pane -Z -t ${id}`)}
            activeLabel={activeLabel}
          />
        ) : (
          <StateBlock kind="loading" title={isOpen ? 'Opening a terminal…' : 'Connecting to tmux…'} />
        )}
      </div>
      <ConfirmDialog
        open={closingWindow != null}
        onOpenChange={(open) => {
          if (!open) setClosingWindow(null);
        }}
        title={`Force close “${closingWindow?.label ?? ''}”?`}
        keepLabel="Keep tab"
        confirmLabel="End its panes and close"
        onConfirm={() => {
          if (closingWindow) cmd(killWindowCmd(closingWindow.id));
          setClosingWindow(null);
        }}
      >
        <p>
          {closingPanes === 1
            ? 'This ends the pane in this tab and the program running in it.'
            : `This ends the ${closingPanes} panes in this tab and the programs running in them.`}{' '}
          Unsaved work in them is lost, and this cannot be undone.
        </p>
        {tabWindows.length <= 1 && (
          <p className="mt-[8px] text-dim">A new tab opens on its own, because this is the last one.</p>
        )}
      </ConfirmDialog>
    </div>
  );
}
