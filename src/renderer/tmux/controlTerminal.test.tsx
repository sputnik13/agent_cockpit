// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const tmuxHandlers = new Set<(e: { projectId: string; notification: unknown }) => void>();
  const tmuxControl = {
    open: vi.fn().mockResolvedValue('agent-cockpit-test'),
    close: vi.fn().mockResolvedValue(undefined),
    command: vi.fn().mockResolvedValue({ num: 1, error: false, lines: [] }),
    // The on-screen seam (a single-shot user action): recorded as `command` with no project, so one log holds
    // every tmux command in send order; the spy itself proves which ones took the seam.
    commandOnScreen: vi.fn((args: string): unknown => tmuxControl.command(args, undefined)),
    input: vi.fn().mockResolvedValue(undefined),
    resize: vi.fn().mockResolvedValue(undefined),
    capturePane: vi.fn().mockResolvedValue([]),
  };
  const events = {
    onTmux: (h: (e: { projectId: string; notification: unknown }) => void) => {
      tmuxHandlers.add(h);
      return () => tmuxHandlers.delete(h);
    },
    onAgent: () => () => {},
  };
  const fake = { tmuxControl, events, openDiagnostics: vi.fn().mockResolvedValue(undefined), emitTmux: (e: unknown) => tmuxHandlers.forEach((h) => h(e as never)) };
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
  w.api = fake;
  w.matchMedia ??= (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  });
  w.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  return fake;
});

import { ControlTerminalPanel } from './ControlTerminalPanel';
import { controlTabActionsFor } from './controlTabActions';
import { registerUnifiedCreate, registerUnifiedTabNav } from '../workspace/unifiedTabNav';
import { useTmuxStore, emptyView, selectActiveView, type WindowState } from './tmuxStore';
import { queueWindowRefresh, resetControlSession, takePendingWindowRefresh } from './controlSession';
import * as paneRegistry from './controlPaneRegistry';
import { useProjectsStore, useSessionStore } from '@renderer/providerClient';
import { useSettingsStore } from '../settings/settingsStore';
import { StripActionsSlotProvider } from '../workspace/stripActionsSlot';

const ACTIVE = 'proj-1';
const leaf = (paneId: string): WindowState['layout'] => ({ type: 'leaf', paneId, w: 80, h: 24, x: 0, y: 0 });

/** Replace the active project's view slice (the panel renders the active slice). */
function setActiveSlice(partial: Partial<ReturnType<typeof emptyView>>): void {
  useTmuxStore.setState((st) => ({
    activeProjectId: ACTIVE,
    byProject: { ...st.byProject, [ACTIVE]: { ...emptyView(), isOpen: true, ...partial } },
  }));
}

beforeEach(() => {
  resetControlSession(); // clear the module-level subscription/opened set between tests
  api.tmuxControl.open.mockClear();
  useTmuxStore.getState().reset();
  useTmuxStore.getState().setActiveProject(ACTIVE);
  useProjectsStore.setState({ activeId: ACTIVE });
  // The panel acquire effect now requires providerConnected=true (FR3/FR4).
  // Set the active project to 'connected' so the terminal panel acquires the session.
  useSessionStore.getState().setStatus(ACTIVE, { state: 'connected', since: new Date().toISOString() });
});
afterEach(() => {
  cleanup();
  paneRegistry.disposeAll();
  paneRegistry.stopReaper();
});

describe('ControlTerminalPanel states (shared state blocks)', () => {
  it('shows why the terminal could not start, with Retry and Show in Logs', async () => {
    api.tmuxControl.open.mockRejectedValueOnce(new Error('tmux is not available'));
    render(<ControlTerminalPanel />);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The terminal could not start');
    expect(alert).toHaveTextContent('tmux is not available');
    fireEvent.click(screen.getByRole('button', { name: 'Show in Logs' }));
    expect(api.openDiagnostics).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Terminal settings' })).toBeInTheDocument();
    api.tmuxControl.open.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('shows the error when a local control session ends, instead of connecting forever', async () => {
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => api.emitTmux({ projectId: ACTIVE, notification: { type: 'exit', reason: 'server exited' } }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The tmux control session ended: server exited.');
  });

  // Main never forwards a remote `exit` (tmux's %exit precedes the reattach); what the renderer sees of a remote
  // flap is the status sequence and the new channel epoch, in that order. No step may show the failure.
  it('a remote reattach (reconnecting, connected, attached) never shows the failure state', async () => {
    const at = (state: 'reconnecting' | 'connected'): void =>
      act(() => useSessionStore.getState().setStatus(ACTIVE, { state, since: new Date().toISOString() }));
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    at('reconnecting');
    expect(screen.queryByRole('alert')).toBeNull();
    at('connected');
    expect(screen.queryByRole('alert')).toBeNull();
    act(() => api.emitTmux({ projectId: ACTIVE, notification: { type: 'attached', epoch: 2 } }));
    await act(async () => undefined);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('The terminal could not start')).toBeNull();
  });

  it('an open that fails while the link reconnects shows reconnecting, not the failure', async () => {
    useSessionStore.getState().setStatus(ACTIVE, { state: 'reconnecting', since: new Date().toISOString() });
    act(() => useTmuxStore.getState().setOpenError(ACTIVE, 'tmux control channel closed'));
    render(<ControlTerminalPanel />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Reconnecting to the terminal…')).toBeInTheDocument();
  });

  it('a session that ends and then disconnects shows the offline state, and a reconnect opens it again', async () => {
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalledTimes(1));
    act(() => {
      api.emitTmux({ projectId: ACTIVE, notification: { type: 'exit', reason: 'detached' } });
      useSessionStore.getState().setStatus(ACTIVE, { state: 'disconnected', since: new Date().toISOString() });
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Reconnect to see its terminal.');
    act(() => useSessionStore.getState().setStatus(ACTIVE, { state: 'connected', since: new Date().toISOString() }));
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('shows the offline state with Reconnect when the project is disconnected', () => {
    const original = useProjectsStore.getState().reconnect;
    const reconnect = vi.fn().mockResolvedValue(undefined);
    useProjectsStore.setState({ reconnect });
    try {
      useSessionStore.getState().setStatus(ACTIVE, { state: 'disconnected', since: new Date().toISOString() });
      render(<ControlTerminalPanel />);
      expect(screen.getByRole('status')).toHaveTextContent('Reconnect to see its terminal.');
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
      expect(reconnect).toHaveBeenCalledWith(ACTIVE);
    } finally {
      useProjectsStore.setState({ reconnect: original });
    }
  });
});

describe('ControlTerminalPanel', () => {
  it('shows the no-project state when there is no active project', () => {
    useProjectsStore.setState({ activeId: null });
    render(<ControlTerminalPanel />);
    expect(screen.getByText('No project open')).toBeInTheDocument();
  });

  it('opens the control session and subscribes to tmux notifications on mount', async () => {
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalledTimes(1));
    // Before any window arrives it shows the connecting/empty state.
    expect(screen.getByText(/Connecting to tmux|Opening a terminal/)).toBeInTheDocument();
  });

  it('renders a window tab and a pane host when a window has a layout', async () => {
    const { container } = render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());

    act(() => {
      setActiveSlice({
        windowOrder: ['@0'],
        windows: { '@0': { windowId: '@0', name: 'shell', layout: leaf('%0') } },
        activeWindowId: '@0',
        panes: { '%0': { paneId: '%0', windowId: '@0' } },
      });
    });

    expect(screen.getByText('shell')).toBeInTheDocument();
    // The registry-owned xterm container (.ac-term) is reparented into the host.
    await waitFor(() => expect(container.querySelector('.ac-term')).not.toBeNull());
  });

  it('re-seeds the active tab immediately on a silent reattach, and QUEUES the rest for a refresh on focus (attached epoch, no status change)', async () => {
    // jsdom lays nothing out; a reattach only acts on a visible (laid out) host.
    const w = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    const hh = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    const { container } = render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => {
      setActiveSlice({
        // Two real tabs plus a reserved/hidden window — only real tabs are ever
        // eligible for a refresh (eager or queued); the hidden one never is.
        windowOrder: ['@0', '@1', 'persistent'],
        windows: {
          '@0': { windowId: '@0', name: 'shell', layout: leaf('%0') },
          '@1': { windowId: '@1', name: 'other-tab', layout: leaf('%1') },
          persistent: { windowId: 'persistent', name: 'persistent', layout: leaf('%9') },
        },
        activeWindowId: '@0',
        panes: {
          '%0': { paneId: '%0', windowId: '@0' },
          '%1': { paneId: '%1', windowId: '@1' },
          '%9': { paneId: '%9', windowId: 'persistent' },
        },
      });
    });
    await waitFor(() => expect(container.querySelector('.ac-term')).not.toBeNull());

    // list-windows returns a populated session so the reinit's ensureWindows does
    // not bail and fires the reinit notification the panel listens for.
    api.tmuxControl.command.mockImplementation(async (args: string) =>
      args.startsWith('list-windows')
        ? { num: 1, error: false, lines: ['@0 shell', '@1 other-tab', 'persistent persistent'] }
        : { num: 1, error: false, lines: [] },
    );
    const hardSpy = vi.spyOn(paneRegistry, 'hardRecoverTab').mockResolvedValue(undefined);

    // A silent `-CC` reattach announces a fresh channel epoch with NO connection
    // status transition — the case that previously left the display stale.
    act(() => api.emitTmux({ projectId: ACTIVE, notification: { type: 'attached', epoch: 7 } }));

    // The visible tab (@0) is hard-refreshed right away.
    await waitFor(() => expect(hardSpy).toHaveBeenCalledWith(ACTIVE, '@0'));
    // The background tab (@1) is NOT — it's queued, not refreshed eagerly — and
    // the hidden window is never a candidate at all.
    expect(hardSpy).not.toHaveBeenCalledWith(ACTIVE, '@1');
    expect(hardSpy).not.toHaveBeenCalledWith(ACTIVE, 'persistent');

    // Switching to the background tab consumes its queued refresh.
    fireEvent.click(screen.getByText('other-tab'));
    await waitFor(() => expect(hardSpy).toHaveBeenCalledWith(ACTIVE, '@1'));
    expect(hardSpy).not.toHaveBeenCalledWith(ACTIVE, 'persistent');

    hardSpy.mockRestore();
    w.mockRestore();
    hh.mockRestore();
    api.tmuxControl.command.mockReset();
    api.tmuxControl.command.mockResolvedValue({ num: 1, error: false, lines: [] });
  });

  it('a font-size change queues background tabs for a refresh on focus, without touching the active tab', async () => {
    const vw = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    const vh = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => {
      setActiveSlice({
        windowOrder: ['@0', '@1'],
        windows: {
          '@0': { windowId: '@0', name: 'shell', layout: leaf('%0') },
          '@1': { windowId: '@1', name: 'other-tab', layout: leaf('%1') },
        },
        activeWindowId: '@0',
        panes: {
          '%0': { paneId: '%0', windowId: '@0' },
          '%1': { paneId: '%1', windowId: '@1' },
        },
      });
    });
    await waitFor(() => expect(screen.getByText('shell')).toBeInTheDocument());

    const hardSpy = vi.spyOn(paneRegistry, 'hardRecoverTab').mockResolvedValue(undefined);
    const originalFontSize = useSettingsStore.getState().settings.fontSize;

    try {
      act(() => {
        useSettingsStore.setState((s) => ({ settings: { ...s.settings, fontSize: s.settings.fontSize + 1 } }));
      });

      // A font change alone never hard-refreshes anything directly — it only
      // queues background tabs for a refresh once they're actually focused.
      expect(hardSpy).not.toHaveBeenCalled();

      fireEvent.click(screen.getByText('other-tab'));
      await waitFor(() => expect(hardSpy).toHaveBeenCalledWith(ACTIVE, '@1'));
      // The tab that was already active when the font changed was never queued.
      expect(hardSpy).not.toHaveBeenCalledWith(ACTIVE, '@0');
    } finally {
      hardSpy.mockRestore();
      vw.mockRestore();
      vh.mockRestore();
      useSettingsStore.setState((s) => ({ settings: { ...s.settings, fontSize: originalFontSize } }));
    }
  });

  it('remounting the panel with pre-existing tab state (e.g. a Dockview panel close+reopen) never queues a background tab for refresh', async () => {
    // A laid-out host: a hidden (0x0) host would skip the effects under test and make this vacuous.
    const vw = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
    const vh = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600);
    const fitSpy = vi.spyOn(paneRegistry, 'fit').mockImplementation(() => {}); // no xterm render service in jsdom
    const first = render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => {
      setActiveSlice({
        windowOrder: ['@0', '@1'],
        windows: {
          '@0': { windowId: '@0', name: 'shell', layout: leaf('%0') },
          '@1': { windowId: '@1', name: 'other-tab', layout: leaf('%1') },
        },
        activeWindowId: '@0',
        panes: {
          '%0': { paneId: '%0', windowId: '@0' },
          '%1': { paneId: '%1', windowId: '@1' },
        },
      });
    });
    await waitFor(() => expect(screen.getByText('shell')).toBeInTheDocument());
    // Unmount WITHOUT touching tmuxStore — its per-project slice (including
    // both windows above) survives, exactly like a Dockview panel close: only
    // the component tree goes away, not the store.
    first.unmount();

    // Remount. Every dependency-array effect (the font-change queuing effect
    // in particular) fires once on this fresh mount too — with real tab data
    // ALREADY present this time (unlike a truly first mount, where no windows
    // exist yet) — and must still not treat that firing as a real font change.
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(screen.getByText('shell')).toBeInTheDocument());

    const hardSpy = vi.spyOn(paneRegistry, 'hardRecoverTab').mockResolvedValue(undefined);
    fireEvent.click(screen.getByText('other-tab'));
    // Give any stray queued microtask/effect a chance to run before asserting
    // the negative.
    await act(async () => {
      await Promise.resolve();
    });
    expect(hardSpy).not.toHaveBeenCalledWith(ACTIVE, '@1');
    expect(takePendingWindowRefresh(ACTIVE, '@1')).toBe(false);
    hardSpy.mockRestore();
    vw.mockRestore();
    vh.mockRestore();
    fitSpy.mockRestore();
  });

  describe('hidden host (an agent tab in front): refresh rules', () => {
    let size = { w: 800, h: 600 };
    let observers: Array<() => void> = [];
    const OrigRO = (window as unknown as { ResizeObserver: unknown }).ResizeObserver;
    let spies: Array<{ mockRestore(): void }> = [];
    const twoTabs = {
      windowOrder: ['@0', '@1'],
      windows: {
        '@0': { windowId: '@0', name: 'shell', layout: leaf('%0') },
        '@1': { windowId: '@1', name: 'other-tab', layout: leaf('%1') },
      },
      activeWindowId: '@0',
      panes: { '%0': { paneId: '%0', windowId: '@0' }, '%1': { paneId: '%1', windowId: '@1' } },
    };
    // Fire every observer, then let the rAF-throttled push run.
    const observe = async (): Promise<void> => {
      await act(async () => {
        observers.forEach((cb) => cb());
        await new Promise((r) => setTimeout(r, 60));
      });
    };
    beforeEach(() => {
      size = { w: 800, h: 600 };
      observers = [];
      (window as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
        constructor(cb: () => void) {
          observers.push(cb);
        }
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
      };
      spies = [
        vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => size.w),
        vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(() => size.h),
        // jsdom has no xterm render service; a visible host would make the pane fit throw.
        vi.spyOn(paneRegistry, 'fit').mockImplementation(() => {}),
      ];
    });
    afterEach(() => {
      spies.forEach((sp) => sp.mockRestore());
      (window as unknown as { ResizeObserver: unknown }).ResizeObserver = OrigRO;
      vi.restoreAllMocks();
    });

    async function mountTwoTabs(): Promise<void> {
      render(<ControlTerminalPanel />);
      await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
      act(() => setActiveSlice(twoTabs));
      await waitFor(() => expect(screen.getByText('shell')).toBeInTheDocument());
      await observe(); // baseline observation
    }

    it('hidden -> visible at the same size is a new baseline; a real resize while visible queues other tabs', async () => {
      await mountTwoTabs();
      size = { w: 0, h: 0 };
      await observe();
      size = { w: 800, h: 600 };
      await observe();
      expect(takePendingWindowRefresh(ACTIVE, '@1')).toBe(false);
      size = { w: 900, h: 600 };
      await observe();
      expect(takePendingWindowRefresh(ACTIVE, '@1')).toBe(true);
    });

    it('a resize while hidden is a real resize on re-show: it queues the other tabs', async () => {
      await mountTwoTabs();
      size = { w: 0, h: 0 };
      await observe();
      size = { w: 900, h: 600 }; // the window was resized while the agent tab was in front
      await observe();
      expect(takePendingWindowRefresh(ACTIVE, '@1')).toBe(true);
    });

    it('does not run a queued refresh while hidden; runs it exactly once on show', async () => {
      await mountTwoTabs();
      const hardSpy = vi.spyOn(paneRegistry, 'hardRecoverTab').mockResolvedValue(undefined);
      size = { w: 0, h: 0 };
      await observe();
      queueWindowRefresh(ACTIVE, '@1');
      fireEvent.click(screen.getByText('other-tab')); // currentWindow -> @1 while hidden
      act(() => setActiveSlice({ ...twoTabs, activeWindowId: '@1' })); // tmux's select-window reply
      await act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      expect(hardSpy).not.toHaveBeenCalled();
            size = { w: 800, h: 600 };
      await observe();
      expect(hardSpy.mock.calls.filter((c) => c[1] === '@1')).toHaveLength(1);
      expect(takePendingWindowRefresh(ACTIVE, '@1')).toBe(false);
    });
  });

  it('routes notifications to the addressed project and only renders the active one', async () => {
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());

    // A notification for another project lands in that project's slice, not the
    // active view.
    act(() => api.emitTmux({ projectId: 'other', notification: { type: 'window-add', windowId: '@9' } }));
    expect(selectActiveView(useTmuxStore.getState()).windows['@9']).toBeUndefined();
    expect(useTmuxStore.getState().byProject['other']?.windows['@9']).toBeDefined();

    // The active project's notification appears in the active view.
    act(() => api.emitTmux({ projectId: ACTIVE, notification: { type: 'window-add', windowId: '@9' } }));
    expect(selectActiveView(useTmuxStore.getState()).windows['@9']).toBeDefined();
  });

  it('hides the reserved persistent/run-1 windows from the tab strip', async () => {
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => {
      setActiveSlice({
        windowOrder: ['@0', '@1', '@2'],
        windows: {
          '@0': { windowId: '@0', name: 'persistent', layout: leaf('%0') },
          '@1': { windowId: '@1', name: 'run-1', layout: leaf('%1') },
          '@2': { windowId: '@2', name: 'zsh', layout: leaf('%2') },
        },
        panes: {
          '%0': { paneId: '%0', windowId: '@0' },
          '%1': { paneId: '%1', windowId: '@1' },
          '%2': { paneId: '%2', windowId: '@2' },
        },
      });
    });
    expect(screen.queryByText('persistent')).not.toBeInTheDocument();
    expect(screen.queryByText('run-1')).not.toBeInTheDocument();
    expect(screen.getByText('zsh')).toBeInTheDocument();
  });

  it('does not render a window without a layout as a clickable tab (issue: stray "No panes yet" tab)', async () => {
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => {
      setActiveSlice({
        windowOrder: ['@5'],
        windows: { '@5': { windowId: '@5', name: 'mid-creation', layout: null } },
      });
    });
    // No tab for the layout-less window; the empty body is shown instead of a
    // clickable tab that opens an empty body.
    expect(screen.queryByText('mid-creation')).not.toBeInTheDocument();
    expect(screen.getByText('Opening a terminal…')).toBeInTheDocument();
  });
});

describe('post-split focus (FR4: new pane gets visual + keyboard focus)', () => {
  const split = (paneA: string, paneB: string): WindowState['layout'] => ({
    type: 'split',
    dir: 'lr',
    w: 80,
    h: 24,
    x: 0,
    y: 0,
    children: [leaf(paneA), leaf(paneB)],
  });

  it('prefers the new split pane id once it appears in the layout, and focuses it', async () => {
    const { Terminal } = await import('@xterm/xterm');
    const focusSpy = vi.spyOn(Terminal.prototype, 'focus');

    const { container } = render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());

    // Start with a single pane laid out.
    act(() => {
      setActiveSlice({
        windowOrder: ['@0'],
        windows: { '@0': { windowId: '@0', name: 'shell', layout: leaf('%0') } },
        activeWindowId: '@0',
        activePaneId: '%0',
        panes: { '%0': { paneId: '%0', windowId: '@0' } },
      });
    });
    await waitFor(() => expect(container.querySelector('.ac-term')).not.toBeNull());
    focusSpy.mockClear();

    // The split reply yields the new pane id deterministically.
    api.tmuxControl.command.mockResolvedValueOnce({ num: 2, error: false, lines: ['%1'] });

    // ⌘D issues split-window -h with -P -F '#{pane_id}'; capture the new pane id.
    await act(async () => {
      container.querySelector('.ac-term')!.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'd', metaKey: true, bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(api.tmuxControl.command).toHaveBeenCalledWith(
      expect.stringContaining("split-window -h -t %0 -P -F '#{pane_id}'"),
      undefined,
    );
    // A chord is a single-shot user action: it goes through the one on-screen seam, never `command` unaddressed.
    expect(api.tmuxControl.commandOnScreen).toHaveBeenCalledWith(
      expect.stringContaining("split-window -h -t %0 -P -F '#{pane_id}'"),
    );

    // Layout-change now reports BOTH panes; the pending id (%1) must win and be
    // focused even though storeActivePaneId still points at the old pane.
    act(() => {
      setActiveSlice({
        windowOrder: ['@0'],
        windows: { '@0': { windowId: '@0', name: 'shell', layout: split('%0', '%1') } },
        activeWindowId: '@0',
        activePaneId: '%0',
        panes: {
          '%0': { paneId: '%0', windowId: '@0' },
          '%1': { paneId: '%1', windowId: '@0' },
        },
      });
    });

    // Visual focus: the new pane's host carries the active ring.
    await waitFor(() => {
      const active = container.querySelector('.ac-term-host[data-active-pane]');
      expect(active).not.toBeNull();
    });
    // Keyboard focus: the new pane's xterm.focus() was invoked.
    await waitFor(() => expect(focusSpy).toHaveBeenCalled());
    focusSpy.mockRestore();
  });

  it('keeps terminal shortcuts out of other controls and disarms Byobu on focus exit', async () => {
    const previousSettings = useSettingsStore.getState().settings;
    useSettingsStore.setState({ settings: { ...previousSettings, byobuKeybindings: true } });
    const { container } = render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => {
      setActiveSlice({
        windowOrder: ['@0'],
        windows: { '@0': { windowId: '@0', name: 'shell', layout: leaf('%0') } },
        activeWindowId: '@0',
        activePaneId: '%0',
        panes: { '%0': { paneId: '%0', windowId: '@0' } },
      });
    });
    await waitFor(() => expect(container.querySelector('.ac-term')).not.toBeNull());
    const terminal = container.querySelector('.ac-term')!;
    expect(terminal).toBeInTheDocument();
    const callsBefore = api.tmuxControl.command.mock.calls.length;
    const prefix = new KeyboardEvent('keydown', {
      key: 'a', code: 'KeyA', ctrlKey: true, bubbles: true, cancelable: true,
    });
    terminal.dispatchEvent(prefix);
    expect(prefix.defaultPrevented).toBe(true);

    const input = document.createElement('input');
    document.body.append(input);
    input.focus();
    const move = new KeyboardEvent('keydown', {
      key: 'ArrowLeft', shiftKey: true, bubbles: true, cancelable: true,
    });
    input.dispatchEvent(move);
    const staleSuffix = new KeyboardEvent('keydown', {
      key: 'z', bubbles: true, cancelable: true,
    });
    input.dispatchEvent(staleSuffix);
    expect(move.defaultPrevented).toBe(false);
    expect(staleSuffix.defaultPrevented).toBe(false);
    expect(api.tmuxControl.command).toHaveBeenCalledTimes(callsBefore);
    input.remove();
    useSettingsStore.setState({ settings: previousSettings });
  });
});

describe('per-project view (no reset on switch)', () => {
  it('preserves a project’s windows when switching away and back', () => {
    const store = useTmuxStore.getState();
    store.applyNotification('proj-a', { type: 'window-add', windowId: '@1' });
    store.applyNotification('proj-b', { type: 'window-add', windowId: '@2' });

    store.setActiveProject('proj-a');
    expect(selectActiveView(useTmuxStore.getState()).windowOrder).toEqual(['@1']);
    store.setActiveProject('proj-b');
    expect(selectActiveView(useTmuxStore.getState()).windowOrder).toEqual(['@2']);
    store.setActiveProject('proj-a');
    expect(selectActiveView(useTmuxStore.getState()).windowOrder).toEqual(['@1']);
  });
});

// Wiring test for local_repo_explorer-bvni: proves the refresh toolbar button
// actually issues the per-pane row-nudge command triples for a multi-leaf
// split — not just that the isolated nudgePaneRows function is correct in
// unit tests (covered separately in controlSession.test.ts).
describe('refresh button issues the per-pane row-nudge on a multi-pane split (bvni wiring)', () => {
  const tbSplit = (paneA: string, paneB: string): WindowState['layout'] => ({
    type: 'split',
    dir: 'tb',
    w: 80,
    h: 49,
    x: 0,
    y: 0,
    children: [
      { type: 'leaf', paneId: paneA, w: 80, h: 24, x: 0, y: 0 },
      { type: 'leaf', paneId: paneB, w: 80, h: 24, x: 0, y: 25 },
    ],
  });

  it('a normal-click refresh on a TB split sends the resize-pane/run-shell triple for BOTH panes', async () => {
    const { container } = render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());

    act(() => {
      setActiveSlice({
        windowOrder: ['@0'],
        windows: { '@0': { windowId: '@0', name: 'shell', layout: tbSplit('%0', '%1') } },
        activeWindowId: '@0',
        panes: {
          '%0': { paneId: '%0', windowId: '@0' },
          '%1': { paneId: '%1', windowId: '@0' },
        },
      });
    });
    // Both split panes must be mounted (each PaneXterm acquires on mount)
    // before the refresh click, matching real usage.
    await waitFor(() => expect(container.querySelectorAll('.ac-term').length).toBe(2));

    api.tmuxControl.command.mockClear();
    const btn = screen.getByRole('button', { name: /Refresh tab/ });
    fireEvent.click(btn);

    await waitFor(() => {
      const nudgeCmds = api.tmuxControl.command.mock.calls
        .map((c) => c[0] as string)
        .filter((a) => a.startsWith('resize-pane') || a.startsWith('run-shell'));
      expect(nudgeCmds).toEqual([
        'resize-pane -t %0 -y 23',
        'run-shell -d 0.05',
        'resize-pane -t %0 -y 24',
        'resize-pane -t %1 -y 23',
        'run-shell -d 0.05',
        'resize-pane -t %1 -y 24',
      ]);
    });
  });
});

describe('zoom is non-structural and remount-safe (local_repo_explorer-6ywh)', () => {
  const tbSplit = (): WindowState['layout'] => ({
    type: 'split',
    dir: 'tb',
    w: 80,
    h: 49,
    x: 0,
    y: 0,
    children: [
      { type: 'leaf', paneId: '%0', w: 80, h: 24, x: 0, y: 0 },
      { type: 'leaf', paneId: '%1', w: 80, h: 24, x: 0, y: 25 },
    ],
  });
  const slice = (): Partial<ReturnType<typeof emptyView>> => ({
    windowOrder: ['@0'],
    windows: { '@0': { windowId: '@0', name: 'shell', layout: tbSplit() } },
    activeWindowId: '@0',
    panes: { '%0': { paneId: '%0', windowId: '@0' }, '%1': { paneId: '%1', windowId: '@0' } },
  });

  it('clicking Zoom sends resize-pane -Z and a re-sync but no client-size push', async () => {
    const { container } = render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(slice()));
    await waitFor(() => expect(container.querySelectorAll('.ac-term').length).toBe(2));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });

    api.tmuxControl.command.mockClear();
    api.tmuxControl.resize.mockClear();
    // Forget the last-sent size so the client-size dedupe cannot mask a push.
    resetControlSession('proj-1');
    fireEvent.click(screen.getAllByRole('button', { name: 'Zoom pane' })[0]!);
    await waitFor(() => {
      const cmds = api.tmuxControl.command.mock.calls.map((c) => c[0] as string);
      expect(cmds.some((a) => a.startsWith('resize-pane -Z'))).toBe(true);
      expect(cmds.some((a) => a.startsWith('list-windows'))).toBe(true); // syncFromTmux still runs
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(api.tmuxControl.resize).not.toHaveBeenCalled();
  });

  it('remounting a pane whose renderer already has the current font/theme does not applyAppearance', async () => {
    const apply = vi.spyOn(paneRegistry, 'applyAppearance');
    const { container, unmount } = render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(slice()));
    await waitFor(() => expect(container.querySelectorAll('.ac-term').length).toBe(2));
    apply.mockClear();
    unmount(); // panes detach (registry keeps the entries)
    const again = render(<ControlTerminalPanel />);
    await waitFor(() => expect(again.container.querySelectorAll('.ac-term').length).toBe(2));
    expect(apply).not.toHaveBeenCalled();
  });

  it('a real font-size change still applies appearance to mounted panes', async () => {
    const apply = vi.spyOn(paneRegistry, 'applyAppearance');
    const { container } = render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(slice()));
    await waitFor(() => expect(container.querySelectorAll('.ac-term').length).toBe(2));
    apply.mockClear();
    const size = useSettingsStore.getState().settings.fontSize;
    act(() => {
      useSettingsStore.setState((st) => ({ settings: { ...st.settings, fontSize: size + 2 } }));
    });
    await waitFor(() => expect(apply).toHaveBeenCalled());
    act(() => {
      useSettingsStore.setState((st) => ({ settings: { ...st.settings, fontSize: size } }));
    });
  });

  // The appearance key is the scheme IN FORCE: keyed on the legacy `theme` two dark schemes look the same, keyed
  // on `colorScheme` alone a system switch under "Match the system" looks like no change.
  describe('the appearance key follows the scheme in force', () => {
    const w = window as unknown as { matchMedia: (q: string) => unknown };
    const priorMatchMedia = w.matchMedia;
    const priorSettings = useSettingsStore.getState().settings;
    let systemDark = true;
    const systemListeners = new Set<() => void>();
    beforeEach(() => {
      systemDark = true;
      systemListeners.clear();
      w.matchMedia = (q: string) => ({
        get matches() {
          return q.includes('dark') ? systemDark : !systemDark;
        },
        media: q,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: (_: string, l: () => void) => systemListeners.add(l),
        removeEventListener: (_: string, l: () => void) => systemListeners.delete(l),
      });
    });
    afterEach(() => {
      w.matchMedia = priorMatchMedia;
      useSettingsStore.setState({ settings: priorSettings });
    });
    const setSettings = (patch: Partial<typeof priorSettings>): void =>
      act(() => {
        useSettingsStore.setState((st) => ({ settings: { ...st.settings, ...patch } }));
      });
    const mountSplit = async () => {
      const view = render(<ControlTerminalPanel />);
      await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
      act(() => setActiveSlice(slice()));
      await waitFor(() => expect(view.container.querySelectorAll('.ac-term').length).toBe(2));
      return view;
    };

    it('a change between two dark schemes applies appearance', async () => {
      setSettings({ colorScheme: 'nord', theme: 'solarized-dark', matchSystemScheme: false });
      const apply = vi.spyOn(paneRegistry, 'applyAppearance');
      await mountSplit();
      apply.mockClear();
      setSettings({ colorScheme: 'graphite' });
      await waitFor(() => expect(apply).toHaveBeenCalled());
      expect(apply.mock.calls.every(([entry]) => entry.appearanceKey.startsWith('graphite|'))).toBe(true);
    });

    it('a system switch under Match the system applies appearance', async () => {
      setSettings({ matchSystemScheme: true, lightScheme: 'github-light', darkScheme: 'nord' });
      const apply = vi.spyOn(paneRegistry, 'applyAppearance');
      await mountSplit();
      apply.mockClear();
      act(() => {
        systemDark = false;
        for (const l of systemListeners) l();
      });
      await waitFor(() => expect(apply).toHaveBeenCalled());
      expect(apply.mock.calls.every(([entry]) => entry.appearanceKey.startsWith('github-light|'))).toBe(true);
    });

    it('a remount in an unchanged non-default scheme does not apply appearance', async () => {
      setSettings({ colorScheme: 'nord', matchSystemScheme: false });
      const apply = vi.spyOn(paneRegistry, 'applyAppearance');
      const { unmount } = await mountSplit();
      apply.mockClear();
      unmount();
      const again = render(<ControlTerminalPanel />);
      await waitFor(() => expect(again.container.querySelectorAll('.ac-term').length).toBe(2));
      expect(apply).not.toHaveBeenCalled();
    });
  });
});

// Harness panels are a separate panel: a terminal pane is always an xterm, read
// from no pane marker, and the terminal panel offers no agent action.
describe('local project: a terminal pane mounts at once', () => {
  it('mounts the xterm without reading a pane marker and shows no agent action', async () => {
    const priorProjects = useProjectsStore.getState().projects;
    useProjectsStore.setState({
      projects: [{ id: ACTIVE, label: 'p', kind: 'local', connection: { kind: 'local', rootPath: '/repo' } }] as never,
    });
    try {
      const { container } = render(<ControlTerminalPanel />);
      await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
      act(() => {
        setActiveSlice({
          windowOrder: ['@0'],
          windows: { '@0': { windowId: '@0', name: 'shell', layout: leaf('%0') } },
          activeWindowId: '@0',
          panes: { '%0': { paneId: '%0', windowId: '@0' } },
        });
      });
      expect(container.querySelector('.ac-term')).not.toBeNull();
      const calls = api.tmuxControl.command.mock.calls.map((c) => String(c[0]));
      expect(calls.some((c) => c.includes('@cockpit_agent') || c.startsWith('list-panes -s'))).toBe(false);
      expect(screen.queryByRole('button', { name: 'Agent (experimental)' })).toBeNull();
    } finally {
      useProjectsStore.setState({ projects: priorProjects });
    }
  });
});

describe('unified strip hooks', () => {
  const twoWindows = {
    windowOrder: ['@0', '@1'],
    windows: {
      '@0': { windowId: '@0', name: 'one', layout: leaf('%0') },
      '@1': { windowId: '@1', name: 'two', layout: leaf('%1') },
    },
    activeWindowId: '@0',
    activePaneId: '%0',
    panes: { '%0': { paneId: '%0', windowId: '@0' }, '%1': { paneId: '%1', windowId: '@1' } },
  } as Partial<ReturnType<typeof emptyView>>;

  it('registers the panel verbs: select shows the window and issues select-window; unmount unregisters', async () => {
    const { container, unmount } = render(<ControlTerminalPanel hideTabStrip />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(twoWindows));
    await waitFor(() => expect(container.querySelector('.ac-term')).not.toBeNull());
    const actions = controlTabActionsFor(ACTIVE)!;
    expect(actions).toBeDefined();
    act(() => actions.select('@1'));
    expect(api.tmuxControl.command).toHaveBeenCalledWith('select-window -t @1', undefined);
    act(() => actions.close('@0'));
    expect(api.tmuxControl.command).toHaveBeenCalledWith(expect.stringContaining('kill-window'), undefined);
    unmount();
    expect(controlTabActionsFor(ACTIVE)).toBeUndefined();
  });

  it('the strip-driven create addresses its own project explicitly (not the ambient active one)', async () => {
    const { container } = render(<ControlTerminalPanel hideTabStrip />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(twoWindows));
    await waitFor(() => expect(container.querySelector('.ac-term')).not.toBeNull());
    api.tmuxControl.command.mockClear();
    act(() => controlTabActionsFor(ACTIVE)!.create('/w/C#'));
    await waitFor(() => expect(api.tmuxControl.command).toHaveBeenCalled());
    const newWindowCall = api.tmuxControl.command.mock.calls.find((c) => String(c[0]).startsWith('new-window'));
    expect(newWindowCall).toEqual([expect.stringContaining("-c '/w/C##'"), ACTIVE]);
  });

  it('delegates next/previous-tab shortcuts (command key and byobu prefix) to the unified order', async () => {
    const previousSettings = useSettingsStore.getState().settings;
    useSettingsStore.setState({ settings: { ...previousSettings, byobuKeybindings: true } });
    const cycle = vi.fn();
    const off = registerUnifiedTabNav(ACTIVE, cycle);
    const { container } = render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(twoWindows));
    await waitFor(() => expect(container.querySelector('.ac-term')).not.toBeNull());
    const term = container.querySelector('.ac-term')!;
    const key = (init: KeyboardEventInit) =>
      term.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));
    const before = api.tmuxControl.command.mock.calls.length;
    key({ metaKey: true, shiftKey: true, code: 'BracketRight', key: '}' });
    expect(cycle).toHaveBeenLastCalledWith(1);
    key({ ctrlKey: true, key: 'a', code: 'KeyA' });
    key({ key: 'p' });
    expect(cycle).toHaveBeenLastCalledWith(-1);
    expect(api.tmuxControl.command.mock.calls.length).toBe(before);
    off();
    useSettingsStore.setState({ settings: previousSettings });
  });

  it('delegates the command-T new-tab shortcut to the unified create (launching directory), else creates its own', async () => {
    const create = vi.fn();
    const off = registerUnifiedCreate(ACTIVE, create);
    const { container } = render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(twoWindows));
    await waitFor(() => expect(container.querySelector('.ac-term')).not.toBeNull());
    const term = container.querySelector('.ac-term')!;
    const key = () =>
      term.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, metaKey: true, key: 't', code: 'KeyT' }));
    const newWindows = () =>
      api.tmuxControl.command.mock.calls.filter((c) => String(c[0]).startsWith('new-window')).length;
    const before = newWindows();
    key();
    expect(create).toHaveBeenCalledTimes(1);
    expect(newWindows()).toBe(before);
    off();
    key();
    await waitFor(() => expect(newWindows()).toBe(before + 1));
  });

  it('a held command-T opens one tab: key repeat is ignored', async () => {
    const create = vi.fn();
    const off = registerUnifiedCreate(ACTIVE, create);
    const { container } = render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(twoWindows));
    await waitFor(() => expect(container.querySelector('.ac-term')).not.toBeNull());
    const term = container.querySelector('.ac-term')!;
    const key = (repeat: boolean) =>
      term.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, metaKey: true, key: 't', code: 'KeyT', repeat }));
    key(false);
    key(true);
    key(true);
    expect(create).toHaveBeenCalledTimes(1);
    off();
  });
});

// docs/design/ui-ux-revamp.md, package 14: hosted by the unified workspace, the pane actions render in the
// strip's slot (no toolbar row over the panes), with the same handlers as the chords and the old toolbar.
describe('pane actions in the strip, refresh menu and the active-pane mark (package 14)', () => {
  const tbSplit = (): WindowState['layout'] => ({
    type: 'split',
    dir: 'tb',
    w: 80,
    h: 49,
    x: 0,
    y: 0,
    children: [
      { type: 'leaf', paneId: '%0', w: 80, h: 24, x: 0, y: 0 },
      { type: 'leaf', paneId: '%1', w: 80, h: 24, x: 0, y: 25 },
    ],
  });
  const split = (): Partial<ReturnType<typeof emptyView>> => ({
    windowOrder: ['@0'],
    windows: { '@0': { windowId: '@0', name: 'shell', layout: tbSplit() } },
    activeWindowId: '@0',
    activePaneId: '%1',
    panes: { '%0': { paneId: '%0', windowId: '@0' }, '%1': { paneId: '%1', windowId: '@0' } },
  });
  let slot: HTMLElement;
  beforeEach(() => {
    slot = document.createElement('div');
    document.body.append(slot);
  });
  afterEach(() => slot.remove());
  const renderHosted = () =>
    render(
      <StripActionsSlotProvider value={slot}>
        <ControlTerminalPanel hideTabStrip />
      </StripActionsSlotProvider>,
    );

  it('renders its pane actions into the strip slot and no toolbar row of its own', async () => {
    const { container } = renderHosted();
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(split()));
    await waitFor(() => expect(container.querySelectorAll('.ac-term').length).toBe(2));
    const group = within(slot).getByRole('group', { name: 'Pane actions' });
    for (const name of [/^Split right/, /^Split down/, 'Zoom pane', /^Refresh tab/, 'Refresh options', 'Kill pane']) {
      expect(within(group).getByRole('button', { name })).toBeInTheDocument();
    }
    // Nothing of it is left inside the panel itself.
    expect(within(container).queryByRole('button', { name: /^Refresh tab/ })).toBeNull();
    expect(within(container).queryByRole('button', { name: 'Kill pane' })).toBeNull();
  });

  it('Zoom in the strip sends resize-pane -Z on the active pane and a re-sync, but no client-size push', async () => {
    const { container } = renderHosted();
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(split()));
    await waitFor(() => expect(container.querySelectorAll('.ac-term').length).toBe(2));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    api.tmuxControl.command.mockClear();
    api.tmuxControl.resize.mockClear();
    // Forget the last-sent size so the client-size dedupe cannot mask a push.
    resetControlSession('proj-1');
    const zoom = within(within(slot).getByRole('group', { name: 'Pane actions' })).getByRole('button', {
      name: 'Zoom pane',
    });
    fireEvent.click(zoom);
    await waitFor(() => {
      const cmds = api.tmuxControl.command.mock.calls.map((c) => c[0] as string);
      expect(cmds).toContain('resize-pane -Z -t %1');
      expect(cmds.some((a) => a.startsWith('list-windows'))).toBe(true);
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(api.tmuxControl.resize).not.toHaveBeenCalled();
  });

  it('Split right and Split down send the chords’ split commands on the active pane', async () => {
    const { container } = renderHosted();
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(split()));
    await waitFor(() => expect(container.querySelectorAll('.ac-term').length).toBe(2));
    api.tmuxControl.command.mockClear();
    fireEvent.click(within(slot).getByRole('button', { name: /^Split right/ }));
    fireEvent.click(within(slot).getByRole('button', { name: /^Split down/ }));
    await waitFor(() => {
      const cmds = api.tmuxControl.command.mock.calls.map((c) => c[0] as string);
      expect(cmds).toContain("split-window -h -t %1 -P -F '#{pane_id}'");
      expect(cmds).toContain("split-window -v -t %1 -P -F '#{pane_id}'");
    });
  });

  it('the refresh menu names the two refreshes and runs the click and shift-click paths', async () => {
    const recover = vi.spyOn(paneRegistry, 'recoverTab');
    const hard = vi.spyOn(paneRegistry, 'hardRecoverTab');
    const { container } = renderHosted();
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(split()));
    await waitFor(() => expect(container.querySelectorAll('.ac-term').length).toBe(2));

    const openMenu = (): void => {
      const trigger = within(slot).getByRole('button', { name: 'Refresh options' });
      fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    };
    openMenu();
    const redraw = await screen.findByRole('menuitem', { name: 'Redraw this tab' });
    expect(redraw).toHaveAccessibleDescription(/Safe for full-screen programs/);
    fireEvent.click(redraw);
    expect(recover).toHaveBeenCalledWith(ACTIVE, '@0');
    expect(hard).not.toHaveBeenCalled();

    openMenu();
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Reload from tmux' }));
    expect(hard).toHaveBeenCalledWith(ACTIVE, '@0');

    // The button keeps click = redraw, shift-click = reload.
    recover.mockClear();
    hard.mockClear();
    fireEvent.click(within(slot).getByRole('button', { name: /^Refresh tab/ }), { shiftKey: true });
    expect(hard).toHaveBeenCalledWith(ACTIVE, '@0');
    expect(recover).not.toHaveBeenCalled();
    recover.mockRestore();
    hard.mockRestore();
  });

  it('marks the active pane of a split with a top line and a label, as an overlay; a single pane is unmarked', async () => {
    const { container } = renderHosted();
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(() => setActiveSlice(split()));
    await waitFor(() => expect(container.querySelectorAll('[data-active-pane]').length).toBe(1));
    const marked = container.querySelector('[data-active-pane]')!;
    const label = marked.querySelector('[data-pane-label]')!;
    expect(label).toHaveTextContent('pane 2 of 2 · 80×24');
    // Overlays: absolutely placed and never hit-testable, so they take no rows from the terminal.
    expect(label.className).toMatch(/\babsolute\b/);
    expect(label.className).toMatch(/pointer-events-none/);
    expect(marked.querySelector('[data-pane-line]')!.className).toMatch(/\babsolute\b/);

    act(() =>
      setActiveSlice({
        windowOrder: ['@0'],
        windows: { '@0': { windowId: '@0', name: 'shell', layout: leaf('%0') } },
        activeWindowId: '@0',
        activePaneId: '%0',
        panes: { '%0': { paneId: '%0', windowId: '@0' } },
      }),
    );
    await waitFor(() => expect(container.querySelectorAll('.ac-term').length).toBe(1));
    expect(container.querySelector('[data-active-pane]')).toBeNull();
  });
});
