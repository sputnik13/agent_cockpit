// @vitest-environment jsdom
/**
 * A right-click on a mux pane selects it (mouse-down) and opens the Ask menu. The daemon's selection reply lands a
 * frame later; its focus move must not pull focus out of the menu that took it meanwhile (UT9 defect A: the menu
 * opened and closed ~15 ms later, traced live to selectPane's rAF focusEntry).
 */
import { act, fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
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

vi.mock('../providerClient', async () =>
  (await import('../testing/muxPanelMocks')).providerClientMock({
    terminal: { newWindow: h.newWindow },
    muxSessions: { topology: h.topology, destroyWindow: h.destroyWindow, selectPane: h.selectPane, selectWindow: h.selectWindow },
  }),
);
vi.mock('./XtermView', () => ({ XtermView: () => null }));
vi.mock('../sessions', () => ({ SessionsDialog: () => null }));

import { mountMuxPanel, setupMuxPanelTest, windowsSnapshot as snap } from '../testing/muxPanelHarness';
import { TerminalPanel } from './TerminalPanel';
import { useMuxTopologyStore } from './muxTopologyStore';
import { useTerminalsStore } from './terminalsStore';

async function mountPanel(windowIds: string[]) {
  const view = await mountMuxPanel(h.topology, windowIds);
  // The mount's own focus assertions (rAF and a 75 ms settle) are not what is under test.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 150));
  });
  h.focusEntry.mockClear();
  return view;
}


setupMuxPanelTest({
  reset: () => {
    h.topology.mockReset();
    h.selectPane.mockReset();
    h.selectWindow.mockReset();
    h.focusEntry.mockReset();
  },
  after: () => {
    document.body.innerHTML = '';
  },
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

/** A keyboard position inside the All projects area, the way the docked list holds it. */
function keyboardInArea(): HTMLButtonElement {
  const aside = document.createElement('aside');
  aside.setAttribute('data-global-area', '');
  const row = document.createElement('button');
  aside.appendChild(row);
  document.body.appendChild(aside);
  row.focus();
  return row;
}

/** The panel with the real tab strip (two windows), so a tab click selects a window. */
async function mountWithTabStrip() {
  const first = snap(1, ['w1', 'w2']);
  h.topology.mockResolvedValue(first);
  useMuxTopologyStore.getState().commit('p1', first);
  useTerminalsStore.setState({ byProject: { p1: { keys: ['k-w1', 'k-w2'], activeKey: 'k-w1', loaded: true } } });
  const view = render(<TerminalPanel />);
  await act(async () => {
    await new Promise((r) => setTimeout(r, 150));
  });
  h.focusEntry.mockClear();
  return view;
}

describe('a selection reply that lands after the body stopped being shown, or the keyboard left the project', () => {
  it('a pane selection whose reply lands after the panel became inactive takes no focus', async () => {
    const view = await mountPanel(['w1']);
    let reply!: (s: MuxTopologySnapshot) => void;
    h.selectPane.mockReturnValue(new Promise<MuxTopologySnapshot>((r) => (reply = r)));
    await act(async () => {
      fireEvent.mouseDown(view.container.querySelector('[data-mux-pane="p-w1"]')!);
      await frames();
    });
    // The unified workspace now shows a window on another host: this home body is hidden.
    view.rerender(<TerminalPanel hideTabStrip active={false} />);
    await act(async () => {
      reply(snap(2, ['w1']));
      await frames();
    });
    expect(h.selectPane).toHaveBeenCalled();
    expect(h.focusEntry).not.toHaveBeenCalled();
  });

  it('a pane selection whose reply lands after the keyboard went to the All projects area takes no focus', async () => {
    const view = await mountPanel(['w1']);
    let reply!: (s: MuxTopologySnapshot) => void;
    h.selectPane.mockReturnValue(new Promise<MuxTopologySnapshot>((r) => (reply = r)));
    await act(async () => {
      fireEvent.mouseDown(view.container.querySelector('[data-mux-pane="p-w1"]')!);
      await frames();
    });
    const row = keyboardInArea();
    await act(async () => {
      reply(snap(2, ['w1']));
      await frames();
    });
    expect(h.focusEntry).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(row);
  });

  it('a window selection (a tab click) focuses the selected pane when nothing intervened', async () => {
    const view = await mountWithTabStrip();
    h.selectWindow.mockResolvedValue(snap(2, ['w1', 'w2']));
    await act(async () => {
      fireEvent.click(view.getByText('Window 2'));
      await frames();
    });
    expect(h.selectWindow).toHaveBeenCalled();
    expect(h.focusEntry).toHaveBeenCalledWith('p1', 'terminal', 'k-w2');
  });

  it('a window selection whose reply lands after the panel became inactive takes no focus', async () => {
    const view = await mountWithTabStrip();
    let reply!: (s: MuxTopologySnapshot) => void;
    h.selectWindow.mockReturnValue(new Promise<MuxTopologySnapshot>((r) => (reply = r)));
    await act(async () => {
      fireEvent.click(view.getByText('Window 2'));
      await frames();
    });
    view.rerender(<TerminalPanel active={false} />);
    await act(async () => {
      reply(snap(3, ['w1', 'w2']));
      await frames();
    });
    expect(h.selectWindow).toHaveBeenCalled();
    expect(h.focusEntry).not.toHaveBeenCalled();
  });

  it('a window selection whose reply lands after the keyboard went to the All projects area takes no focus', async () => {
    const view = await mountWithTabStrip();
    let reply!: (s: MuxTopologySnapshot) => void;
    h.selectWindow.mockReturnValue(new Promise<MuxTopologySnapshot>((r) => (reply = r)));
    await act(async () => {
      fireEvent.click(view.getByText('Window 2'));
      await frames();
    });
    const row = keyboardInArea();
    await act(async () => {
      reply(snap(4, ['w1', 'w2']));
      await frames();
    });
    expect(h.selectWindow).toHaveBeenCalled();
    expect(h.focusEntry).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(row);
  });
});
