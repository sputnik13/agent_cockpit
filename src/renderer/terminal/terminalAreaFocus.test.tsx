// @vitest-environment jsdom
/**
 * A project switch while the keyboard is in the All projects area leaves it there (docs/design/ui-global-area.md,
 * decision 6). Runs the REAL Cockpit mux and session-per-tab panels and views (TerminalPanel, XtermView): the panel's restored-selection
 * focus (next frame and at 75 ms), the view's mount focus and its focus-on-visible must not take the keyboard from
 * the area. The registry's focus calls are spied (they are the only way either reaches the keyboard); everything else
 * in the registry is real. With the keyboard elsewhere they still fire, and Ctrl+` still does from the area.
 */
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MuxTopologySnapshot } from '@shared/providers/types';

const h = vi.hoisted(() => {
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
  w.matchMedia ??= (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  });
  w.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  return { topology: vi.fn(), selectPane: vi.fn(), focusEntry: vi.fn(), focus: vi.fn() };
});

vi.mock('./terminalRegistry', async (orig) => ({
  ...(await orig<typeof import('./terminalRegistry')>()),
  focusEntry: h.focusEntry,
  focus: h.focus,
}));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  const project = (id: string) => ({ id, connection: { kind: 'local', rootPath: `/${id}` } });
  const useProjectsStore = create(() => ({ activeId: 'p1' as string | null, projects: [project('p1'), project('p2')] }));
  const useSessionStore = create(() => ({
    statuses: { p1: { state: 'connected' }, p2: { state: 'connected' } } as Record<string, { state: string }>,
  }));
  const quiet = new Proxy({}, { get: () => vi.fn().mockResolvedValue(undefined) });
  return {
    agentCockpit: {
      terminal: new Proxy({ list: vi.fn().mockResolvedValue([]) }, { get: (t, k) => (t as never)[k] ?? vi.fn().mockResolvedValue(undefined) }),
      muxSessions: new Proxy({ topology: h.topology, selectPane: h.selectPane }, { get: (t, k) => (t as never)[k] ?? vi.fn().mockResolvedValue(undefined) }),
      events: { onTerminalExit: () => () => {}, onTerminalData: () => () => {} },
      settings: quiet,
    },
    useProjectsStore,
    useSessionStore,
  };
});
vi.mock('../sessions', () => ({ SessionsDialog: () => null }));
vi.mock('../tmux/ControlTerminalPanel', () => ({ ControlTerminalPanel: () => null }));

import { useProjectsStore } from '../providerClient';
import { useSettingsStore } from '../settings';
import { TerminalPanel } from './TerminalPanel';
import { FOCUS_TERMINAL_EVENT, TERMINAL_OPENED_EVENT, stopReaper } from './terminalRegistry';
import { useMuxTopologyStore } from './muxTopologyStore';
import { useTerminalsStore } from './terminalsStore';

const snap = (projectId: string, revision = 1): MuxTopologySnapshot => ({
  epoch: 'e1',
  revision,
  activeSessionId: `s-${projectId}`,
  sessions: [
    {
      sessionId: `s-${projectId}`,
      windowOrder: [`w-${projectId}`],
      activeWindowId: `w-${projectId}`,
      windows: [
        {
          windowId: `w-${projectId}`,
          activePaneId: `pane-${projectId}`,
          zoomedPaneId: null,
          layout: null,
          panes: [{ sessionId: `s-${projectId}`, paneId: `pane-${projectId}`, key: `k-${projectId}`, exited: false, cols: 80, rows: 24, actualCols: 80, actualRows: 24 }],
        },
      ],
    },
  ],
});

const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 150));
  });
};

function mountArea(): HTMLButtonElement {
  const aside = document.createElement('aside');
  aside.setAttribute('data-global-area', '');
  const row = document.createElement('button');
  row.textContent = 'row';
  aside.appendChild(row);
  document.body.appendChild(aside);
  return row;
}

beforeEach(() => {
  h.topology.mockReset().mockImplementation((projectId: string) => Promise.resolve(snap(projectId)));
  h.selectPane.mockReset();
  h.focusEntry.mockReset();
  h.focus.mockReset();
  useMuxTopologyStore.getState().resetAll();
  useProjectsStore.setState({ activeId: 'p1' });
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalBackend: 'cockpit-mux', terminalRenderer: 'dom' } }));
  for (const p of ['p1', 'p2']) useMuxTopologyStore.getState().commit(p, snap(p));
  useTerminalsStore.setState({
    byProject: {
      p1: { keys: ['k-p1'], activeKey: 'k-p1', loaded: true },
      p2: { keys: ['k-p2'], activeKey: 'k-p2', loaded: true },
    },
  });
});
afterEach(() => {
  cleanup();
  stopReaper();
  document.body.innerHTML = '';
});

async function mountOnP1AndSwitch(keyboardInArea: boolean): Promise<HTMLButtonElement | null> {
  render(<TerminalPanel hideTabStrip />);
  await settle();
  const row = keyboardInArea ? mountArea() : null;
  row?.focus();
  h.focusEntry.mockClear();
  h.focus.mockClear();
  act(() => useProjectsStore.setState({ activeId: 'p2' }));
  await settle();
  return row;
}

describe('Cockpit mux: a project switch with the keyboard in the All projects area', () => {
  it('leaves the keyboard in the area: no panel or view focus fires for the new project', async () => {
    const row = await mountOnP1AndSwitch(true);
    expect(h.focusEntry).not.toHaveBeenCalled();
    expect(h.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(row);
  });

  it("with the keyboard in the project, the switch still focuses the new project's pane (unchanged)", async () => {
    await mountOnP1AndSwitch(false);
    const calls = [...h.focusEntry.mock.calls.map((c) => c[2]), ...h.focus.mock.calls.map((c) => (c[0] as { key?: string }).key)];
    expect(h.focusEntry.mock.calls.length + h.focus.mock.calls.length).toBeGreaterThan(0);
    expect(calls).toContain('k-p2');
  });

  it('Ctrl+` (the focus-terminal request) still moves the keyboard from the area into the pane', async () => {
    await mountOnP1AndSwitch(true);
    act(() => void window.dispatchEvent(new Event(FOCUS_TERMINAL_EVENT)));
    expect(h.focusEntry).toHaveBeenCalledWith('p2', 'terminal', 'k-p2');
  });
});

describe('Cockpit mux: late focus moves after the keyboard went to the All projects area', () => {
  const opened = (): void =>
    void window.dispatchEvent(new CustomEvent(TERMINAL_OPENED_EVENT, { detail: { projectId: 'p2', kind: 'terminal', key: 'k-p2' } }));

  it("a terminal that finishes opening after a switch does not take the keyboard; with the keyboard elsewhere it does", async () => {
    const row = await mountOnP1AndSwitch(true);
    // The fresh topology each open fetches is a newer revision (the view adopts it).
    let revision = 10;
    h.topology.mockImplementation((projectId: string) => Promise.resolve(snap(projectId, ++revision)));
    await act(async () => {
      opened();
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(h.focusEntry).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(row);
    row!.blur();
    await act(async () => {
      opened();
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(h.focusEntry).toHaveBeenCalledWith('p2', 'terminal', 'k-p2');
  });

  it('a pane selection whose reply lands after the keyboard went to the area does not take it back', async () => {
    const view = render(<TerminalPanel hideTabStrip />);
    await settle();
    let reply!: (s: MuxTopologySnapshot) => void;
    h.selectPane.mockReturnValue(new Promise<MuxTopologySnapshot>((r) => (reply = r)));
    await act(async () => {
      fireEvent.mouseDown(view.container.querySelector('[data-mux-pane="pane-p1"]')!);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(h.selectPane).toHaveBeenCalled();
    const row = mountArea();
    row.focus();
    h.focusEntry.mockClear();
    await act(async () => {
      reply(snap('p1', 5));
      await new Promise((r) => setTimeout(r, 60));
    });
    expect(h.focusEntry).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(row);
  });
});

describe('session-per-tab: a project switch with the keyboard in the All projects area', () => {
  beforeEach(() => {
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalBackend: 'session-per-tab' } }));
  });

  it("leaves the keyboard in the area: the new project's view does not focus itself", async () => {
    const row = await mountOnP1AndSwitch(true);
    expect(h.focus).not.toHaveBeenCalled();
    expect(h.focusEntry).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(row);
  });

  it("with the keyboard in the project, the new project's view still focuses itself (unchanged)", async () => {
    await mountOnP1AndSwitch(false);
    expect(h.focus.mock.calls.map((c) => (c[0] as { key?: string }).key)).toContain('k-p2');
  });
});
