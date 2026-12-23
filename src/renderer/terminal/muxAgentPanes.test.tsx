// @vitest-environment jsdom
/**
 * Agent panes in the cockpit-mux terminal panel (docs/design/mux-agent-panes.md): an agent pane sits in a
 * terminal window's split and shows its body in that pane's pixels (no size read or sent for it); an agent-only
 * window is not a terminal window; closing a window around an agent pane is refused (the agent is closed first,
 * app-first); a new terminal never uses an agent pane as its source.
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MuxTopologySnapshot } from '@shared/providers/types';

const h = vi.hoisted(() => ({
  topology: vi.fn(),
  destroyWindow: vi.fn(),
  destroy: vi.fn(),
  leafMounts: [] as string[],
  newWindow: vi.fn(),
  sizeCalls: [] as string[],
  xterm: [] as string[],
}));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  const useProjectsStore = create(() => ({ activeId: 'p1' as string | null, projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }] }));
  const useSessionStore = create(() => ({ statuses: { p1: { state: 'connected' } } as Record<string, { state: string }> }));
  const watched = (base: Record<string, unknown>) =>
    new Proxy(base, {
      get: (t, k) => {
        if (typeof k === 'string' && /resize|size/i.test(k)) return (...a: unknown[]) => (h.sizeCalls.push(k), Promise.resolve(a[0]));
        return t[k as string] ?? vi.fn().mockResolvedValue(undefined);
      },
    });
  return {
    agentCockpit: {
      terminal: watched({ newWindow: h.newWindow, list: vi.fn().mockResolvedValue([]) }),
      muxSessions: watched({ topology: h.topology, destroyWindow: h.destroyWindow, destroy: h.destroy }),
      events: { onTerminalExit: () => () => {}, onTerminalData: () => () => {} },
    },
    useProjectsStore,
    useSessionStore,
  };
});
vi.mock('./XtermView', () => ({
  XtermView: ({ terminalKey }: { terminalKey: string }) => {
    h.xterm.push(terminalKey);
    return <div data-xterm={terminalKey} />;
  },
}));
vi.mock('../agent/AgentPaneLeaf', async () => {
  const { useEffect } = await import('react');
  return {
    AgentPaneLeaf: ({ agentId, active }: { agentId: string; active: boolean }) => {
      useEffect(() => void h.leafMounts.push(agentId), [agentId]);
      return <div data-testid={`leaf-${agentId}`} data-active={String(active)} />;
    },
  };
});
vi.mock('../sessions', () => ({ SessionsDialog: () => null }));
vi.mock('../tmux/ControlTerminalPanel', () => ({ ControlTerminalPanel: () => null }));

import { useProjectsStore } from '../providerClient';
import { useSettingsStore } from '../settings';
import { muxTabActionsFor, subscribeMuxCreateFailure } from './muxTabActions';
import { InSplitAgentHost } from '../agent/agentPaneHosts';
import { TerminalPanel } from './TerminalPanel';
import { useMuxTopologyStore } from './muxTopologyStore';
import { useAgentPanesStore } from '../agent/agentPanesStore';
import { useTerminalsStore } from './terminalsStore';

const pane = (paneId: string, key: string, kind: 'terminal' | 'agent') => ({
  sessionId: `ps-${paneId}`,
  paneId,
  key,
  exited: false,
  cols: 80,
  rows: 24,
  actualCols: 80,
  actualRows: 24,
  kind,
  hostRef: kind === 'agent' ? 'h/x' : null,
});

/** w1: terminal `kt` beside agent a1 (the agent is the active pane). w2: agent a2 alone. */
const snap = (revision = 1): MuxTopologySnapshot =>
  ({
    epoch: 'e1',
    revision,
    activeSessionId: 's1',
    sessions: [
      {
        sessionId: 's1',
        windowOrder: ['w1', 'w2'],
        activeWindowId: 'w1',
        windows: [
          {
            windowId: 'w1',
            activePaneId: 'pa1',
            zoomedPaneId: null,
            layout: {
              paneId: null,
              direction: 'horizontal',
              ratio: 0.5,
              first: { paneId: 'pt', direction: null, ratio: null, first: null, second: null },
              second: { paneId: 'pa1', direction: null, ratio: null, first: null, second: null },
            },
            panes: [pane('pt', 'kt', 'terminal'), pane('pa1', 'agent:a1', 'agent')],
          },
          {
            windowId: 'w2',
            activePaneId: 'pa2',
            zoomedPaneId: null,
            layout: { paneId: 'pa2', direction: null, ratio: null, first: null, second: null },
            panes: [pane('pa2', 'agent:a2', 'agent')],
          },
        ],
      },
    ],
  }) as unknown as MuxTopologySnapshot;

/** The panel, with the workspace's one body for each agent the report places in a split (here `placed`). */
async function mount(placed: string[] = ['a1']) {
  h.topology.mockResolvedValue(snap());
  useMuxTopologyStore.getState().commit('p1', snap());
  useTerminalsStore.setState({ byProject: { p1: { keys: ['kt'], activeKey: 'kt', loaded: true } } });
  const view = render(
    <>
      <TerminalPanel hideTabStrip />
      {placed.map((id) => (
        <InSplitAgentHost key={id} projectId="p1" agentId={id} />
      ))}
    </>,
  );
  await act(async () => {});
  return { view, actions: muxTabActionsFor('p1')! };
}

/** w1 with its agent pane zoomed (a pane-tree restructure: the agent's leaf moves to the root). */
const zoomed = (revision: number): MuxTopologySnapshot => {
  const s = snap(revision);
  s.sessions[0]!.windows[0]!.zoomedPaneId = 'pa1';
  return s;
};

beforeEach(() => {
  h.topology.mockReset();
  h.destroyWindow.mockReset();
  h.destroy.mockReset().mockResolvedValue(undefined);
  h.leafMounts.length = 0;
  h.newWindow.mockReset().mockResolvedValue('kn');
  h.sizeCalls.length = 0;
  h.xterm.length = 0;
  useMuxTopologyStore.getState().resetAll();
  useProjectsStore.setState({ activeId: 'p1' });
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalBackend: 'cockpit-mux', terminalRenderer: 'dom' } }));
});
afterEach(() => cleanup());

describe('placement', () => {
  it('an agent pane shows its body inside the window split, beside the terminal pane', async () => {
    const { view } = await mount();
    const agentPane = view.container.querySelector('[data-mux-pane="pa1"]')!;
    expect(agentPane.querySelector('[data-testid="leaf-a1"]')).not.toBeNull();
    // The active pane of the visible window: the body is told it is active.
    expect(agentPane.querySelector('[data-testid="leaf-a1"]')!.getAttribute('data-active')).toBe('true');
    expect(view.container.querySelector('[data-mux-pane="pt"] [data-xterm="kt"]')).not.toBeNull();
    // No terminal view is mounted for the agent pane.
    expect(h.xterm).not.toContain('agent:a1');
  });

  it('an agent pane the report does not place mounts no body in the split (its own tab has it): never two', async () => {
    const { view } = await mount([]);
    const agentPane = view.container.querySelector('[data-mux-pane="pa1"]')!;
    expect(agentPane).not.toBeNull();
    expect(view.container.querySelectorAll('[data-testid="leaf-a1"]')).toHaveLength(0);
    expect(h.leafMounts).toEqual([]);
  });

  it('zoom, unzoom and a restructure move the one body: it is mounted once and never twice', async () => {
    const { view } = await mount();
    expect(h.leafMounts).toEqual(['a1']);
    await act(async () => void useMuxTopologyStore.getState().commit('p1', zoomed(2)));
    // Zoomed: the agent's leaf is now the window's root, and the same body is in it.
    expect(view.container.querySelector('[data-mux-pane="pt"]')).toBeNull();
    expect(view.container.querySelectorAll('[data-testid="leaf-a1"]')).toHaveLength(1);
    expect(view.container.querySelector('[data-mux-pane="pa1"] [data-testid="leaf-a1"]')).not.toBeNull();
    await act(async () => void useMuxTopologyStore.getState().commit('p1', snap(3)));
    expect(view.container.querySelector('[data-mux-pane="pa1"] [data-testid="leaf-a1"]')).not.toBeNull();
    expect(view.container.querySelectorAll('[data-testid="leaf-a1"]')).toHaveLength(1);
    expect(h.leafMounts).toEqual(['a1']);
    expect(h.sizeCalls).toEqual([]);
  });

  it('an agent-only window is the agent tab, not a terminal window: this panel mounts nothing for it', async () => {
    const { view } = await mount();
    expect(view.container.querySelector('[data-testid="leaf-a2"]')).toBeNull();
    expect(view.container.querySelector('[data-mux-pane="pa2"]')).toBeNull();
  });

  it('hidden-host: nothing sends a size (client, pane or split) for an agent pane on mount', async () => {
    await mount();
    expect(h.sizeCalls).toEqual([]);
  });
});

describe('structural operations with an agent pane in the window', () => {
  it('closing the window around an agent pane is refused: the agent is closed first (app-first), the daemon destroys nothing', async () => {
    const { actions } = await mount();
    await expect(actions.close('w1')).rejects.toThrow('agent');
    expect(h.destroyWindow).not.toHaveBeenCalled();
    expect(h.destroy).not.toHaveBeenCalled();
  });

  it('a window whose only agent pane has no session in this app says where to remove it (Sessions), never "close the tab"', async () => {
    const { actions } = await mount();
    // main's report answered and lists no agent of this profile; no agent tab exists here.
    useAgentPanesStore.setState({
      byProject: { p1: { projectId: 'p1', supported: true, canCreate: true, created: [], panes: [] } },
      pending: {},
    } as never);
    try {
      await expect(actions.close('w1')).rejects.toThrow('Remove the pane from Sessions');
      expect(h.destroyWindow).not.toHaveBeenCalled();
      expect(h.destroy).not.toHaveBeenCalled();
    } finally {
      useAgentPanesStore.setState({ byProject: {}, pending: {} });
    }
  });

  it('the refusal is decided on a fresh topology: a window whose agent pane is gone meanwhile closes', async () => {
    const { actions } = await mount();
    const fresh = snap(2);
    const w1 = fresh.sessions[0]!.windows[0]!;
    w1.panes = w1.panes.filter((p) => p.kind !== 'agent');
    w1.layout = { paneId: 'pt', direction: null, ratio: null, first: null, second: null };
    w1.activePaneId = 'pt';
    h.topology.mockResolvedValue(fresh);
    h.destroyWindow.mockResolvedValue(snap(3));
    await actions.close('w1');
    expect(h.destroyWindow).toHaveBeenCalledWith('p1', 's1', 'w1');
  });

  it('a mixed window whose shell exited: closing it removes just the exited terminal pane, never the agent', async () => {
    const { actions } = await mount();
    const exited = snap(2);
    exited.sessions[0]!.windows[0]!.panes[0]!.exited = true;
    h.topology.mockResolvedValue(exited);
    await actions.close('w1');
    expect(h.destroy).toHaveBeenCalledTimes(1);
    expect(h.destroy).toHaveBeenCalledWith('p1', 'ps-pt');
    expect(h.destroyWindow).not.toHaveBeenCalled();
  });

  it('⌘W on a window holding a live agent pane says why nothing closed (never silent)', async () => {
    const { view } = await mount();
    const failures: string[] = [];
    const off = subscribeMuxCreateFailure((p, m) => failures.push(`${p}: ${m}`));
    try {
      const target = view.container.querySelector('[data-mux-pane="pt"] [data-xterm="kt"]')!;
      target.classList.add('ac-term');
      const isMac = navigator.platform.toUpperCase().includes('MAC');
      await act(async () => {
        target.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', metaKey: isMac, ctrlKey: !isMac, bubbles: true }));
      });
      await act(async () => {});
      expect(failures).toEqual(['p1: This window holds an agent session. Close the agent tab first, then the window.']);
      expect(h.destroyWindow).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  it('a new terminal window starts from the window\'s terminal pane even when the agent pane is the active one', async () => {
    const { actions } = await mount();
    await actions.create('/repo');
    expect(h.newWindow).toHaveBeenCalledTimes(1);
    expect(h.newWindow.mock.calls[0]![0]).toBe('kt');
  });
});
