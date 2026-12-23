// @vitest-environment jsdom
/**
 * A project switch while the keyboard is in the All projects area leaves it there (docs/design/ui-global-area.md,
 * decision 6). Runs the REAL control-mode panel and panes (ControlTerminalPanel, PaneXterm, the pane registry, a real
 * xterm): the panel's focus-on-(re)open/switch effect, a pane's mount focus and its becoming-active focus must not
 * take the keyboard from the area; with the keyboard elsewhere they still do, and Ctrl+` still does from the area.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const tmuxHandlers = new Set<(e: { projectId: string; notification: unknown }) => void>();
  const tmuxControl = {
    open: vi.fn().mockResolvedValue('agent-cockpit-test'),
    close: vi.fn().mockResolvedValue(undefined),
    command: vi.fn().mockResolvedValue({ num: 1, error: false, lines: [] }),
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
  const fake = { tmuxControl, events, openDiagnostics: vi.fn().mockResolvedValue(undefined) };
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
import { useTmuxStore, emptyView, type WindowState } from './tmuxStore';
import { resetControlSession } from './controlSession';
import * as paneRegistry from './controlPaneRegistry';
import { FOCUS_TERMINAL_EVENT } from '../terminal/terminalRegistry';
import { useProjectsStore, useSessionStore } from '@renderer/providerClient';

const leaf = (paneId: string): WindowState['layout'] => ({ type: 'leaf', paneId, w: 80, h: 24, x: 0, y: 0 });

function setSlice(projectId: string, windowId: string, paneId: string): void {
  useTmuxStore.setState((st) => ({
    byProject: {
      ...st.byProject,
      [projectId]: {
        ...emptyView(),
        isOpen: true,
        windowOrder: [windowId],
        windows: { [windowId]: { windowId, name: 'shell', layout: leaf(paneId) } },
        activeWindowId: windowId,
        activePaneId: paneId,
        panes: { [paneId]: { paneId, windowId } },
      },
    },
  }));
}

const frames = async (n = 4): Promise<void> => {
  for (let i = 0; i < n; i += 1) {
    await act(async () => {
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
    });
  }
};

/** The All projects area as the window body renders it: a landmark holding a focusable list row. */
function mountArea(): HTMLButtonElement {
  const aside = document.createElement('aside');
  aside.setAttribute('data-global-area', '');
  const row = document.createElement('button');
  row.textContent = 'row';
  aside.appendChild(row);
  document.body.appendChild(aside);
  return row;
}

const now = (): string => new Date().toISOString();

beforeEach(() => {
  resetControlSession();
  api.tmuxControl.open.mockClear();
  useTmuxStore.getState().reset();
  useTmuxStore.getState().setActiveProject('p1');
  useProjectsStore.setState({ activeId: 'p1' });
  useSessionStore.getState().setStatus('p1', { state: 'connected', since: now() });
  useSessionStore.getState().setStatus('p2', { state: 'connected', since: now() });
});
afterEach(() => {
  cleanup();
  paneRegistry.disposeAll();
  paneRegistry.stopReaper();
  document.body.innerHTML = '';
  vi.restoreAllMocks();
});

async function mountOnP1(): Promise<{ container: HTMLElement; focus: ReturnType<typeof vi.spyOn> }> {
  const { Terminal } = await import('@xterm/xterm');
  const focus = vi.spyOn(Terminal.prototype, 'focus');
  const view = render(<ControlTerminalPanel />);
  await waitFor(() => expect(api.tmuxControl.open).toHaveBeenCalled());
  act(() => setSlice('p1', '@0', '%0'));
  await waitFor(() => expect(view.container.querySelector('.ac-term')).not.toBeNull());
  await frames();
  return { container: view.container, focus };
}

/** Switch to p2, whose session and pane are ready, and let every deferred focus effect run. */
async function switchToP2(): Promise<void> {
  act(() => setSlice('p2', '@5', '%5'));
  act(() => useProjectsStore.setState({ activeId: 'p2' }));
  await waitFor(() => expect(useTmuxStore.getState().activeProjectId).toBe('p2'));
  await frames(6);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 100));
  });
}

describe('control mode: a project switch with the keyboard in the All projects area', () => {
  it('leaves the keyboard in the area: no panel, pane-mount or pane-active focus fires', async () => {
    const { focus } = await mountOnP1();
    const row = mountArea();
    row.focus();
    focus.mockClear();
    await switchToP2();
    expect(document.activeElement).toBe(row);
    expect(focus).not.toHaveBeenCalled();
  });

  it('with the keyboard in the project, the switch still focuses the new project\'s pane (unchanged)', async () => {
    const { focus } = await mountOnP1();
    focus.mockClear();
    await switchToP2();
    expect(focus).toHaveBeenCalled();
  });

  it('a pane becoming active (tmux selects another pane) does not take the keyboard from the area', async () => {
    const { container, focus } = await mountOnP1();
    // Two panes side by side; the second becomes active.
    act(() =>
      useTmuxStore.setState((st) => ({
        byProject: {
          ...st.byProject,
          p1: {
            ...st.byProject.p1!,
            windows: {
              '@0': {
                windowId: '@0',
                name: 'shell',
                layout: { type: 'split', dir: 'lr', w: 80, h: 24, x: 0, y: 0, children: [leaf('%0'), leaf('%1')] },
              },
            },
            panes: { '%0': { paneId: '%0', windowId: '@0' }, '%1': { paneId: '%1', windowId: '@0' } },
          },
        },
      })),
    );
    await waitFor(() => expect(container.querySelectorAll('.ac-term-host')).toHaveLength(2));
    await frames();
    const row = mountArea();
    row.focus();
    focus.mockClear();
    act(() => useTmuxStore.setState((st) => ({ byProject: { ...st.byProject, p1: { ...st.byProject.p1!, activePaneId: '%1' } } })));
    await frames();
    expect(document.activeElement).toBe(row);
    expect(focus).not.toHaveBeenCalled();
  });

  it('Ctrl+` (the focus-terminal request) still moves the keyboard from the area into the pane', async () => {
    const { focus } = await mountOnP1();
    const row = mountArea();
    row.focus();
    focus.mockClear();
    act(() => void window.dispatchEvent(new Event(FOCUS_TERMINAL_EVENT)));
    expect(focus).toHaveBeenCalled();
  });
});
