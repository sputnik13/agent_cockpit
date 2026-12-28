// @vitest-environment jsdom
/**
 * The Cockpit mux panel's restored-selection focus (next frame and at 75 ms) follows WHICH pane is selected, never a
 * topology read whose only change is geometry. Leaving a maximized group (Show in Content after a declined
 * `cockpit open`) or resizing the window resizes the pane; the next read carries new `cols`/`rows` and replaces the
 * window object, and re-running the focus then took the keyboard back from the panel the user had just focused.
 * Runs the REAL TerminalPanel and XtermView; only the registry's focus calls are spied (the only way either reaches
 * the keyboard).
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MuxTopologySnapshot } from '@shared/providers/types';

const h = vi.hoisted(() => ({ topology: vi.fn(), focusEntry: vi.fn(), focus: vi.fn() }));

vi.mock('./terminalRegistry', async (orig) => ({
  ...(await orig<typeof import('./terminalRegistry')>()),
  focusEntry: h.focusEntry,
  focus: h.focus,
}));

vi.mock('../providerClient', async () =>
  (await import('../testing/muxPanelMocks')).providerClientMock({
    projects: [{ id: 'p1', rootPath: '/p1' }],
    muxSessions: { topology: h.topology },
  }),
);
vi.mock('../sessions', () => ({ SessionsDialog: () => null }));

import { useSettingsStore } from '../settings';
import { installTerminalDomStubs } from '../testing/muxPanelMocks';
import { TerminalPanel } from './TerminalPanel';
import { stopReaper } from './terminalRegistry';
import { useMuxTopologyStore } from './muxTopologyStore';
import { useTerminalsStore } from './terminalsStore';
import { muxPane, muxSession, muxSnapshot, muxWindow } from '../testing/muxFixtures';

installTerminalDomStubs();

/** One window with two panes; `active` is the selected one, both sized `cols` x `rows`. */
const snap = (revision: number, cols: number, rows: number, active = 'pane-a'): MuxTopologySnapshot =>
  muxSnapshot({
    epoch: 'e1',
    revision,
    sessions: [
      muxSession({
        sessionId: 's1',
        windows: [
          muxWindow({
            windowId: 'w1',
            activePaneId: active,
            panes: [
              muxPane({ paneId: 'pane-a', key: 'k-a', cols, rows, actualCols: cols, actualRows: rows }),
              muxPane({ paneId: 'pane-b', key: 'k-b', cols, rows, actualCols: cols, actualRows: rows }),
            ],
          }),
        ],
      }),
    ],
  });

// The frame and the 75 ms reassert have both fired.
const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 150));
  });
};

/** Keyboard in another panel, as after Show in Content: a focusable control outside the terminal. */
function focusElsewhere(): HTMLButtonElement {
  const other = document.createElement('button');
  other.textContent = 'content';
  document.body.appendChild(other);
  other.focus();
  return other;
}

const focusedKeys = (): string[] => [
  ...h.focusEntry.mock.calls.map((c) => c[2] as string),
  ...h.focus.mock.calls.map((c) => (c[0] as { key?: string }).key ?? '?'),
];

beforeEach(() => {
  h.topology.mockReset().mockImplementation(() => Promise.resolve(useMuxTopologyStore.getState().byProject['p1']!.snapshot));
  h.focusEntry.mockReset();
  h.focus.mockReset();
  useMuxTopologyStore.getState().resetAll();
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalRenderer: 'dom' } }));
  useMuxTopologyStore.getState().commit('p1', snap(1, 80, 24));
  // The panel's own activation (an empty terminal list then leaves the mux tabs alone).
  useTerminalsStore.setState({ projectId: 'p1', byProject: { p1: { keys: ['k-a', 'k-b'], activeKey: 'k-a', loaded: true } } });
});
afterEach(() => {
  cleanup();
  stopReaper();
  document.body.innerHTML = '';
});

describe('Cockpit mux: the restored-selection focus follows the selected pane, not its geometry', () => {
  it('a read whose only change is the panes’ size takes no focus from another panel', async () => {
    render(<TerminalPanel hideTabStrip />);
    await settle();
    const other = focusElsewhere();
    h.focusEntry.mockClear();
    h.focus.mockClear();

    // The pane was resized (the group left the maximized state): same selection, new geometry.
    act(() => void useMuxTopologyStore.getState().commit('p1', snap(2, 120, 40)));
    await settle();

    expect(focusedKeys()).toEqual([]);
    expect(document.activeElement).toBe(other);
  });

  it('a read that selects another pane still moves the keyboard to it (unchanged)', async () => {
    render(<TerminalPanel hideTabStrip />);
    await settle();
    focusElsewhere();
    h.focusEntry.mockClear();
    h.focus.mockClear();

    act(() => void useMuxTopologyStore.getState().commit('p1', snap(2, 80, 24, 'pane-b')));
    await settle();

    expect(focusedKeys()).toContain('k-b');
  });
});
