// @vitest-environment jsdom
/**
 * A right-click on a mux pane selects it (mouse-down) and opens the Ask menu. The daemon's selection reply lands a
 * frame later; its focus move must not pull focus out of the menu that took it meanwhile (UT9 defect A: the menu
 * opened and closed ~15 ms later, traced live to selectPane's rAF focusEntry).
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MuxTopologySnapshot } from '@shared/providers/types';

const h = vi.hoisted(() => ({
  topology: vi.fn(),
  destroyWindow: vi.fn(),
  newWindow: vi.fn(),
  selectPane: vi.fn(),
  selectWindow: vi.fn(),
  focusEntry: vi.fn(),
}));

vi.mock('./terminalRegistry', async (orig) => ({ ...(await orig<typeof import('./terminalRegistry')>()), focusEntry: h.focusEntry }));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  const useProjectsStore = create(() => ({ activeId: 'p1' as string | null, projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }] }));
  const useSessionStore = create(() => ({ statuses: { p1: { state: 'connected' } } as Record<string, { state: string }> }));
  const quiet = new Proxy({}, { get: () => vi.fn().mockResolvedValue(undefined) });
  return {
    agentCockpit: {
      terminal: new Proxy({ newWindow: h.newWindow, list: vi.fn().mockResolvedValue([]) }, { get: (t, k) => (t as never)[k] ?? vi.fn().mockResolvedValue(undefined) }),
      muxSessions: new Proxy({ topology: h.topology, destroyWindow: h.destroyWindow, selectPane: h.selectPane, selectWindow: h.selectWindow }, { get: (t, k) => (t as never)[k] ?? vi.fn().mockResolvedValue(undefined) }),
      events: { onTerminalExit: () => () => {}, onTerminalData: () => () => {} },
      settings: quiet,
    },
    useProjectsStore,
    useSessionStore,
  };
});
vi.mock('./XtermView', () => ({ XtermView: () => null }));
vi.mock('../sessions', () => ({ SessionsDialog: () => null }));
vi.mock('../tmux/ControlTerminalPanel', () => ({ ControlTerminalPanel: () => null }));

import { useProjectsStore } from '../providerClient';
import { useSettingsStore } from '../settings';
import { TerminalPanel } from './TerminalPanel';
import { useMuxTopologyStore } from './muxTopologyStore';
import { useTerminalsStore } from './terminalsStore';

const snap = (revision: number, windowIds: string[]): MuxTopologySnapshot => ({
  epoch: 'e1',
  revision,
  activeSessionId: 's1',
  sessions: windowIds.length
    ? [
        {
          sessionId: 's1',
          windowOrder: windowIds,
          activeWindowId: windowIds[0]!,
          windows: windowIds.map((windowId) => ({
            windowId,
            activePaneId: `p-${windowId}`,
            zoomedPaneId: null,
            layout: null,
            panes: [{ sessionId: 's1', paneId: `p-${windowId}`, key: `k-${windowId}`, exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24 }],
          })),
        },
      ]
    : [],
});

async function mountPanel(windowIds: string[]) {
  h.topology.mockResolvedValue(snap(1, windowIds));
  useMuxTopologyStore.getState().commit('p1', snap(1, windowIds));
  useTerminalsStore.setState({ byProject: { p1: { keys: windowIds.map((w) => `k-${w}`), activeKey: `k-${windowIds[0]}`, loaded: true } } });
  const view = render(<TerminalPanel hideTabStrip />);
  await act(async () => {});
  // The mount's own focus assertions (rAF and a 75 ms settle) are not what is under test.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 150));
  });
  h.focusEntry.mockClear();
  return view;
}


beforeEach(() => {
  h.topology.mockReset();
  h.selectPane.mockReset();
  h.selectWindow.mockReset();
  h.focusEntry.mockReset();
  useMuxTopologyStore.getState().resetAll();
  useProjectsStore.setState({ activeId: 'p1' });
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalBackend: 'cockpit-mux', terminalRenderer: 'dom' } }));
});
afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

/** A menu as Radix renders it: role=menu content that holds focus. */
function openMenu(): HTMLElement {
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  menu.tabIndex = -1;
  document.body.appendChild(menu);
  menu.focus();
  return menu;
}

const frames = (): Promise<void> => new Promise((r) => setTimeout(r, 60));

describe('focus after an asynchronous mux pane selection', () => {
  it('moves into the selected pane when nothing else took focus', async () => {
    const view = await mountPanel(['w1']);
    h.selectPane.mockResolvedValue(snap(2, ['w1']));
    await act(async () => {
      fireEvent.mouseDown(view.container.querySelector('[data-mux-pane="p-w1"]')!);
      await frames();
    });
    expect(h.selectPane).toHaveBeenCalled();
    expect(h.focusEntry).toHaveBeenCalledWith('p1', 'terminal', 'k-w1');
  });

  it('does not take focus back from a menu opened while the selection was in flight (right-click Ask menu)', async () => {
    const view = await mountPanel(['w1']);
    let reply!: (s: MuxTopologySnapshot) => void;
    h.selectPane.mockReturnValue(new Promise<MuxTopologySnapshot>((r) => (reply = r)));
    await act(async () => {
      fireEvent.mouseDown(view.container.querySelector('[data-mux-pane="p-w1"]')!, { button: 2 });
      await frames();
    });
    const menu = openMenu();
    await act(async () => {
      reply(snap(2, ['w1']));
      await frames();
    });
    expect(h.focusEntry).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(menu);
  });
});
