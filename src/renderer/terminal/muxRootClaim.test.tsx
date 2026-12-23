// @vitest-environment jsdom
/**
 * A mux root shell (the first window after the last one closed) claims the project's root slot (`ensuringRoot` plus a
 * reserved key). The claim must be released when that shell's open FAILS and when the open completes while another
 * project is on screen; otherwise every later New terminal is a silent no-op. A failed open also tells the user.
 * The same panel records why a topology read failed (the terminal's start failure), only while the project is connected.
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MuxTopologySnapshot } from '@shared/providers/types';

const h = vi.hoisted(() => ({
  topology: vi.fn(),
  destroyWindow: vi.fn(),
  newWindow: vi.fn(),
  open: vi.fn(),
}));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  const useProjectsStore = create(() => ({ activeId: 'p1' as string | null, projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }] }));
  const useSessionStore = create(() => ({ statuses: { p1: { state: 'connected' } } as Record<string, { state: string }> }));
  const quiet = new Proxy({}, { get: () => vi.fn().mockResolvedValue(undefined) });
  return {
    agentCockpit: {
      terminal: new Proxy({ newWindow: h.newWindow, open: h.open, list: vi.fn().mockResolvedValue([]), scrollback: vi.fn().mockResolvedValue([]) }, { get: (t, k) => (t as never)[k] ?? vi.fn().mockResolvedValue(undefined) }),
      muxSessions: new Proxy({ topology: h.topology, destroyWindow: h.destroyWindow }, { get: (t, k) => (t as never)[k] ?? vi.fn().mockResolvedValue(undefined) }),
      events: { onTerminalExit: () => () => {}, onTerminalData: () => () => {} },
      // window.api shape for code that reads it directly
      settings: quiet,
    },
    useProjectsStore,
    useSessionStore,
  };
});
vi.mock('../sessions', () => ({ SessionsDialog: () => null }));
vi.mock('../tmux/ControlTerminalPanel', () => ({ ControlTerminalPanel: () => null }));

import { useProjectsStore, useSessionStore } from '../providerClient';
import { useSettingsStore } from '../settings';
import { muxTabActionsFor } from '../terminal/muxTabActions';
import { subscribeMuxCreateFailure } from './muxTabActions';
import { muxBookkeeping } from './muxTopologyStore';
import { TerminalPanel } from '../terminal/TerminalPanel';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { useTerminalsStore } from '../terminal/terminalsStore';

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

async function mount(windowIds: string[]) {
  h.topology.mockResolvedValue(snap(1, windowIds));
  useMuxTopologyStore.getState().commit('p1', snap(1, windowIds));
  useTerminalsStore.setState({ byProject: { p1: { keys: windowIds.map((w) => `k-${w}`), activeKey: `k-${windowIds[0]}`, loaded: true } } });
  render(<TerminalPanel hideTabStrip />);
  await act(async () => {});
  const actions = muxTabActionsFor('p1');
  if (!actions) throw new Error('the mux panel did not register its actions');
  return actions;
}

beforeEach(() => {
  h.open.mockReset();
  h.topology.mockReset();
  h.destroyWindow.mockReset();
  h.newWindow.mockReset();
  useMuxTopologyStore.getState().resetAll();
  useProjectsStore.setState({ activeId: 'p1' });
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalBackend: 'cockpit-mux', terminalRenderer: 'dom' } }));
});
afterEach(() => cleanup());



/** Opens that create a root shell (the mounted w1 pane's own re-attach open is not one). */
const rootOpens = (): Array<Record<string, unknown>> =>
  h.open.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((o) => o.createIfMissing === true);

const matchMediaStub = (): void => {
  const w = window as unknown as Record<string, unknown>;
  w.matchMedia ??= (q: string) => ({ matches: false, media: q, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
  w.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} };
};

/** The last window closes (the daemon's own topology goes empty, as the real destroy does). */
async function closeLastWindow(actions: Awaited<ReturnType<typeof mount>>): Promise<void> {
  h.destroyWindow.mockImplementation(async () => {
    h.topology.mockResolvedValue(snap(2, []));
    return snap(2, []);
  });
  await act(async () => {
    await actions.close('w1');
    await new Promise((r) => setTimeout(r, 120));
  });
}

describe('mux root after the last window closed', () => {
  it('a root whose open fails releases the claim, tells the user, and the next create starts a root again', async () => {
    matchMediaStub();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const failures: string[] = [];
    const off = subscribeMuxCreateFailure((p, m) => failures.push(`${p}: ${m}`));
    const actions = await mount(['w1']);
    h.open.mockRejectedValue(new Error('mux daemon unavailable'));
    await closeLastWindow(actions);
    let first: unknown;
    await act(async () => {
      first = await actions.create();
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(typeof first).toBe('string');
    expect(rootOpens()).toHaveLength(1);
    const book = muxBookkeeping('p1');
    expect(book.ensuringRoot).toBe(false);
    expect(book.pendingKeys.size).toBe(0);
    expect(failures).toEqual(['p1: The terminal could not be started: mux daemon unavailable']);
    // The dead tab is not left behind either.
    expect(useTerminalsStore.getState().byProject.p1?.keys ?? []).toEqual([]);
    // The daemon is back: pressing New terminal again starts a root shell.
    h.open.mockClear();
    h.open.mockResolvedValue(undefined);
    let second: unknown = null;
    await act(async () => {
      second = await actions.create();
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(typeof second).toBe('string');
    expect(rootOpens()).toHaveLength(1);
    off();
  });

  it('a root that finishes opening while another project is on screen still releases the claim', async () => {
    matchMediaStub();
    const actions = await mount(['w1']);
    await closeLastWindow(actions);
    let finish!: () => void;
    h.open.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    let key: unknown;
    await act(async () => {
      key = await actions.create();
      await new Promise((r) => setTimeout(r, 100));
    });
    expect(typeof key).toBe('string');
    const book = muxBookkeeping('p1');
    expect(book.ensuringRoot).toBe(true);
    // The user switches to another project while the shell is still starting; p1's panel is no longer the shown one.
    useProjectsStore.setState({ activeId: 'p2' });
    await act(async () => {
      finish();
      await new Promise((r) => setTimeout(r, 100));
    });
    expect(book.ensuringRoot).toBe(false);
    expect(book.pendingKeys.size).toBe(0);
  });

  it('the root shell opens in the requested directory (the active worktree), not the project root', async () => {
    matchMediaStub();
    const actions = await mount(['w1']);
    await closeLastWindow(actions);
    h.open.mockResolvedValue(undefined);
    await act(async () => {
      await actions.create('/repo/.worktrees/feature');
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(rootOpens()).toHaveLength(1);
    expect(rootOpens()[0]).toMatchObject({ kind: 'terminal', cwd: '/repo/.worktrees/feature' });
  });
});

describe('mux topology read failures', () => {
  const panel = async (): Promise<void> => {
    matchMediaStub();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useTerminalsStore.setState({ byProject: {} });
    h.topology.mockRejectedValue(new Error("Error invoking remote method 'mux:topology': Error: cockpit-mux could not start"));
    render(<TerminalPanel hideTabStrip />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 650)); // the first read and one poll
    });
  };

  it('records why the mux could not be read while the project is connected', async () => {
    await panel();
    expect(useMuxTopologyStore.getState().loadError.p1).toBe('cockpit-mux could not start');
  });

  it('records nothing while the project is not connected (the link is down, not the mux)', async () => {
    const statuses = useSessionStore.getState().statuses;
    useSessionStore.setState({ statuses: { ...statuses, p1: { state: 'reconnecting' } } });
    try {
      await panel();
      expect(useMuxTopologyStore.getState().loadError.p1).toBeUndefined();
    } finally {
      useSessionStore.setState({ statuses });
    }
  });
});
