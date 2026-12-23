// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const tmuxControl = {
    open: vi.fn().mockResolvedValue('agent-cockpit-test'),
    close: vi.fn().mockResolvedValue(undefined),
    command: vi.fn().mockResolvedValue({ num: 1, error: false, lines: [] }),
    input: vi.fn().mockResolvedValue(undefined),
    resize: vi.fn().mockResolvedValue(undefined),
    capturePane: vi.fn().mockResolvedValue([]),
  };
  const events = { onTmux: () => () => {}, onAgent: () => () => {} };
  const fake = { tmuxControl, events };
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
  w.api = fake;
  w.matchMedia ??= (q: string) => ({
    matches: false, media: q, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  });
  return fake;
});

// ResizeObserver that lets the test fire the observer callback on demand.
const roCallbacks: Array<() => void> = [];
class FakeRO {
  constructor(cb: () => void) {
    roCallbacks.push(cb);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = FakeRO;
(window as unknown as { ResizeObserver: unknown }).ResizeObserver = FakeRO;

// The host is the only element whose layout box the panel reads here; drive it
// from one switch (display:none => 0x0).
let hostVisible = true;
Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => (hostVisible ? 800 : 0) });
Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => (hostVisible ? 600 : 0) });

import { ControlTerminalPanel } from './ControlTerminalPanel';
import { useTmuxStore, emptyView, type WindowState } from './tmuxStore';
import { resetControlSession } from './controlSession';
import * as paneRegistry from './controlPaneRegistry';
import * as session from './controlSession';
import { useProjectsStore, useSessionStore } from '@renderer/providerClient';

const ACTIVE = 'proj-hidden';
const leaf = (paneId: string): WindowState['layout'] => ({ type: 'leaf', paneId, w: 80, h: 24, x: 0, y: 0 });

function setSlice(): void {
  useTmuxStore.setState((st) => ({
    activeProjectId: ACTIVE,
    byProject: {
      ...st.byProject,
      [ACTIVE]: {
        ...emptyView(),
        isOpen: true,
        windowOrder: ['@0', '@1'],
        windows: {
          '@0': { windowId: '@0', name: 'shell', layout: leaf('%0') },
          '@1': { windowId: '@1', name: 'other', layout: leaf('%1') },
        },
        activeWindowId: '@0',
        panes: { '%0': { paneId: '%0', windowId: '@0' }, '%1': { paneId: '%1', windowId: '@1' } },
      },
    },
  }));
}

const frames = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 60));
  });
};
const fireRO = async (): Promise<void> => {
  await act(async () => {
    roCallbacks.forEach((cb) => cb());
  });
  await frames();
};

beforeEach(() => {
  hostVisible = true;
  roCallbacks.length = 0;
  resetControlSession();
  useTmuxStore.getState().reset();
  useTmuxStore.getState().setActiveProject(ACTIVE);
  useProjectsStore.setState({ activeId: ACTIVE });
  useSessionStore.getState().setStatus(ACTIVE, { state: 'connected', since: new Date().toISOString() });
  vi.spyOn(paneRegistry, 'getPaneTermSize').mockReturnValue({ cols: 100, rows: 30 });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  paneRegistry.disposeAll();
  paneRegistry.stopReaper();
});

describe('hidden terminal host never reports a client size or queues a refresh', () => {
  it('hidden: RO observation and cell-size-ready push nothing and queue nothing', async () => {
    const queue = vi.spyOn(session, 'queueRefreshForOtherVisibleTabs');
    hostVisible = false;
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(setSlice);
    await frames();
    api.tmuxControl.resize.mockClear();
    await fireRO();
    await fireRO(); // would be a "real resize" if the baseline were consumed
    expect(api.tmuxControl.resize).not.toHaveBeenCalled();
    expect(queue).not.toHaveBeenCalled();
  });

  it('visible: the host observer pushes the size', async () => {
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(setSlice);
    await frames();
    await fireRO(); // initial pushes + this one dedupe (lastSentSize) to a single send
    expect(api.tmuxControl.resize).toHaveBeenCalledTimes(1);
    expect(api.tmuxControl.resize).toHaveBeenCalledWith(100, 30, ACTIVE);
  });

  it('becoming visible produces exactly one push, no matter how many observations follow', async () => {
    hostVisible = false;
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(setSlice);
    await frames();
    api.tmuxControl.resize.mockClear();
    await fireRO();
    expect(api.tmuxControl.resize).not.toHaveBeenCalled();
    hostVisible = true;
    await fireRO();
    await fireRO();
    expect(api.tmuxControl.resize).toHaveBeenCalledTimes(1);
  });

  it('a reattach while hidden pushes and re-seeds nothing, queues the window, and refreshes it when shown', async () => {
    let reinit: ((projectId: string) => void) | null = null;
    vi.spyOn(session, 'subscribeReinit').mockImplementation((fn) => {
      reinit = fn;
      return () => {};
    });
    const hard = vi.spyOn(paneRegistry, 'hardRecoverTab').mockResolvedValue(undefined);
    const nudgeClient = vi.spyOn(session, 'nudgeClientSize');
    const nudgeRows = vi.spyOn(session, 'nudgePaneRows');
    hostVisible = false;
    render(<ControlTerminalPanel />);
    await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
    act(setSlice);
    await frames();
    api.tmuxControl.resize.mockClear();
    act(() => reinit?.(ACTIVE));
    await frames();
    expect(hard).not.toHaveBeenCalled();
    expect(nudgeClient).not.toHaveBeenCalled();
    expect(nudgeRows).not.toHaveBeenCalled();
    expect(api.tmuxControl.resize).not.toHaveBeenCalled();
    // The terminal is shown again: the queued refresh runs for the current window, once.
    hostVisible = true;
    await fireRO();
    expect(hard).toHaveBeenCalledTimes(1);
    expect(hard).toHaveBeenCalledWith(ACTIVE, '@0');
    await fireRO();
    expect(hard).toHaveBeenCalledTimes(1);
  });
});
