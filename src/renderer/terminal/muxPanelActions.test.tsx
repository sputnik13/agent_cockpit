// @vitest-environment jsdom
/**
 * The mounted mux panel's daemon transactions as the unified strip drives them (muxTabActions): `close` must settle
 * only when the daemon has destroyed the window and reject when it did not, and a harness `create` must name the
 * window it made even when the project changed while the daemon was creating it.
 */
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MuxTopologySnapshot } from '@shared/providers/types';

const h = vi.hoisted(() => ({
  topology: vi.fn(),
  destroyWindow: vi.fn(),
  newWindow: vi.fn(),
}));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  const useProjectsStore = create(() => ({ activeId: 'p1' as string | null, projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }] }));
  const useSessionStore = create(() => ({ statuses: { p1: { state: 'connected' } } as Record<string, { state: string }> }));
  const quiet = new Proxy({}, { get: () => vi.fn().mockResolvedValue(undefined) });
  return {
    agentCockpit: {
      terminal: new Proxy({ newWindow: h.newWindow, list: vi.fn().mockResolvedValue([]) }, { get: (t, k) => (t as never)[k] ?? vi.fn().mockResolvedValue(undefined) }),
      muxSessions: new Proxy({ topology: h.topology, destroyWindow: h.destroyWindow }, { get: (t, k) => (t as never)[k] ?? vi.fn().mockResolvedValue(undefined) }),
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
import { muxTabActionsFor } from './muxTabActions';
import { registerUnifiedClose } from '../workspace/unifiedTabNav';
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
  h.topology.mockReset();
  h.destroyWindow.mockReset();
  h.newWindow.mockReset();
  useMuxTopologyStore.getState().resetAll();
  useProjectsStore.setState({ activeId: 'p1' });
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalBackend: 'cockpit-mux', terminalRenderer: 'dom' } }));
});
afterEach(() => cleanup());

describe('MuxTabActions.close', () => {
  it('settles only after the daemon destroyed the window', async () => {
    const actions = await mount(['w1', 'w2']);
    let finish!: (s: MuxTopologySnapshot) => void;
    h.destroyWindow.mockReturnValue(new Promise<MuxTopologySnapshot>((r) => (finish = r)));
    let done = false;
    const closing = actions.close('w2').then(() => (done = true));
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    expect(h.destroyWindow).toHaveBeenCalled();
    expect(done).toBe(false); // the daemon has not finished: the window is not confirmed gone
    await act(async () => {
      finish(snap(2, ['w1']));
      await closing;
    });
    expect(done).toBe(true);
  });

  it('rejects when the daemon destroy fails, instead of only logging it', async () => {
    const actions = await mount(['w1', 'w2']);
    h.destroyWindow.mockRejectedValue(new Error('destroy refused'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(actions.close('w2')).rejects.toThrow('destroy refused');
    spy.mockRestore();
  });

  it('a window the panel does not know and the daemon does not list is already gone: resolves, destroys nothing', async () => {
    const actions = await mount(['w1']);
    await expect(actions.close('nope')).resolves.toBeUndefined();
    expect(h.destroyWindow).not.toHaveBeenCalled();
  });

  it('a window the daemon lists but the panel has not committed yet rejects (never reported as gone)', async () => {
    const actions = await mount(['w1']);
    h.topology.mockResolvedValue(snap(2, ['w1', 'w2']));
    await expect(actions.close('w2')).rejects.toThrow('try again');
    expect(h.destroyWindow).not.toHaveBeenCalled();
  });
});

describe('closing the last mux window (U12, UT17)', () => {
  const keysOf = (): string[] => useTerminalsStore.getState().byProject.p1?.keys ?? [];

  it('leaves the project with no window: nothing respawns it, also after the topology is read again', async () => {
    const actions = await mount(['w1']);
    // The close reads the topology first (still one window), destroys it, and later reads see none.
    h.destroyWindow.mockImplementation(async () => {
      h.topology.mockResolvedValue(snap(2, []));
      return snap(2, []);
    });
    await act(async () => {
      await actions.close('w1');
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(keysOf()).toEqual([]);
    expect(h.newWindow).not.toHaveBeenCalled();
    // A topology refresh that follows the key removal (the panel re-reads on every key change) stays empty.
    h.topology.mockResolvedValue(snap(3, [])); // a newer revision, so the panel commits it and looks at it again
    await act(async () => {
      useTerminalsStore.setState({ byProject: { p1: { keys: [], activeKey: null, loaded: true } } });
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(keysOf()).toEqual([]);
    // ...and the user can still start one: a window appears (the earlier "not respawned" check alone is vacuous).
    await act(async () => {
      await muxTabActionsFor('p1')!.create();
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(keysOf().length).toBe(1);
  });

  it('create after the last window closed starts a root shell (the empty state New terminal, primary+T)', async () => {
    const actions = await mount(['w1']);
    h.destroyWindow.mockImplementation(async () => {
      h.topology.mockResolvedValue(snap(2, []));
      return snap(2, []);
    });
    await act(async () => {
      await actions.close('w1');
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(keysOf()).toEqual([]);
    let created: string | null = null;
    await act(async () => {
      created = await actions.create();
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(created).not.toBeNull();
    expect(keysOf()).toEqual([created]);
    // A harness window needs a window to start from: it is still refused, never a half-made root.
    let second: string | null = 'unset';
    await act(async () => {
      second = await actions.create('/repo', { harness: 'claude', cwd: '/repo', resume: 's' });
    });
    expect(second).toBeNull();
  });

  it('a first look whose empty topology was already committed by someone else starts no shell', async () => {
    // A refresh committed the same empty snapshot first, so this panel's own read is "unchanged" (commit is false).
    h.topology.mockResolvedValue(snap(1, []));
    useMuxTopologyStore.getState().commit('p1', snap(1, []));
    useTerminalsStore.setState({ byProject: { p1: { keys: [], activeKey: null, loaded: true } } });
    render(<TerminalPanel hideTabStrip />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 120));
    });
    expect(keysOf().length).toBe(0);
  });

  it('starts no shell for a project opened with no window: the cockpit mux needs none to stay alive', async () => {
    h.topology.mockResolvedValue(snap(1, []));
    useTerminalsStore.setState({ byProject: { p1: { keys: [], activeKey: null, loaded: true } } });
    render(<TerminalPanel hideTabStrip />);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(keysOf().length).toBe(0);
  });
});

describe('MuxTabActions.create with a harness', () => {
  const spec = { harness: 'claude' as const, cwd: '/repo', resume: 'sess-1' };

  it('resolves to the new pane key', async () => {
    const actions = await mount(['w1']);
    h.newWindow.mockResolvedValue('k-w2');
    h.topology.mockResolvedValue(snap(2, ['w1', 'w2']));
    await expect(actions.create('/repo', spec)).resolves.toBe('k-w2');
  });

  it('still names the window when the project changed while the daemon created it', async () => {
    const actions = await mount(['w1']);
    let created!: (id: string) => void;
    h.newWindow.mockReturnValue(new Promise<string>((r) => (created = r)));
    const creating = actions.create('/repo', spec);
    await act(async () => {
      useProjectsStore.setState({ activeId: 'p2' }); // the user switched away; the window now exists in p1's daemon
      created('k-w2');
    });
    await expect(creating).resolves.toBe('k-w2');
  });

  it('still names the window when the topology cannot be read after the daemon created it', async () => {
    const actions = await mount(['w1']);
    h.newWindow.mockResolvedValue('k-w2');
    h.topology.mockRejectedValue(new Error('mux channel closed'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(actions.create('/repo', spec)).resolves.toBe('k-w2');
    spy.mockRestore();
  });

  it('rejects with the daemon refusal and creates nothing', async () => {
    const actions = await mount(['w1']);
    h.newWindow.mockRejectedValue(new Error('consent required'));
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(actions.create('/repo', spec)).rejects.toThrow('consent required');
    spy.mockRestore();
  });
});

describe('the mux ⌘W shortcut', () => {
  function pressCmdW(): void {
    const scope = document.createElement('div');
    scope.setAttribute('data-terminal-shortcut-scope', '');
    document.body.appendChild(scope);
    scope.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }));
    scope.remove();
  }

  it('hands a harness window to the workspace (which asks first) and closes nothing itself', async () => {
    await mount(['w1', 'w2']);
    h.destroyWindow.mockResolvedValue(snap(2, ['w2']));
    const asked: string[] = [];
    const off = registerUnifiedClose('p1', (windowId) => (asked.push(windowId), true));
    await act(async () => pressCmdW());
    off();
    expect(asked).toEqual(['w1']);
    expect(h.destroyWindow).not.toHaveBeenCalled();
  });

  it('a window the workspace does not claim closes as before', async () => {
    await mount(['w1', 'w2']);
    h.destroyWindow.mockResolvedValue(snap(2, ['w2']));
    const off = registerUnifiedClose('p1', () => false);
    await act(async () => pressCmdW());
    off();
    expect(h.destroyWindow).toHaveBeenCalled();
  });
});
