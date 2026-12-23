// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MuxTopologySnapshot } from '@shared/providers/types';

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  return {
    agentCockpit: {
      terminal: {
        list: vi.fn().mockResolvedValue([]),
        close: vi.fn().mockResolvedValue(undefined),
      },
      muxSessions: { topology: vi.fn() },
    },
    useProjectsStore: create(() => ({
      activeId: 'a' as string | null,
      projects: [
        { id: 'a', connection: { kind: 'local', rootPath: '/home/u/alpha/' } },
        {
          id: 'b',
          connection: { kind: 'remote', host: 'h', user: 'u', port: 22, remotePath: '/srv/beta' },
        },
      ],
    })),
    useSessionStore: create(() => ({
      statuses: {} as Record<string, { state: string }>,
    })),
  };
});

const registry = vi.hoisted(() => ({
  openOutcome: vi.fn(),
  openGeneration: vi.fn(),
  dispose: vi.fn(),
  setTerminalDirectory: vi.fn(),
  clearTerminalDirectory: vi.fn(),
  setTerminalHarness: vi.fn(),
  clearTerminalHarness: vi.fn(),
}));
vi.mock('../terminal/terminalRegistry', () => registry);
const ctl = vi.hoisted(() => {
  const initialized = new Set<string>();
  const listeners = new Set<() => void>();
  return {
    initialized,
    set(projectId: string, on: boolean): void {
      if (on) initialized.add(projectId);
      else initialized.delete(projectId);
      for (const l of [...listeners]) l();
    },
    listeners,
  };
});
vi.mock('../tmux/controlSession', async () => {
  const actual =
    await vi.importActual<typeof import('../tmux/controlSession')>('../tmux/controlSession');
  return {
    ...actual,
    createTerminalWindow: vi.fn().mockResolvedValue('@9'),
    isControlSessionInitialized: (id: string) => ctl.initialized.has(id),
    subscribeControlInitialized: (fn: () => void) => {
      ctl.listeners.add(fn);
      return () => ctl.listeners.delete(fn);
    },
  };
});

import { agentCockpit, useProjectsStore, useSessionStore } from '../providerClient';
import { emptyView, useTmuxStore } from '../tmux/tmuxStore';
import { useTerminalsStore } from '../terminal/terminalsStore';
import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { registerControlTabActions } from '../tmux/controlTabActions';
import { registerMuxTabActions } from '../terminal/muxTabActions';
import { tabLabelsStorageKey, useTerminalTabLabelsStore } from './terminalTabLabelsStore';
import { composeStrip } from './workspaceTabsStore';
import { shownTerminalWindow } from '../terminal/muxTopologyModel';
import {
  controlModeTabsSource,
  muxTabsSource,
  NotWiredError,
  sessionTabsSource,
  terminalTabsSource,
  WindowUnknownError,
} from './terminalTabsSource';

const leaf = { type: 'leaf', paneId: '%0', w: 80, h: 24, x: 0, y: 0 } as const;

function connect(projectId: string, state = 'connected'): void {
  useSessionStore.setState((s: { statuses: Record<string, { state: string }> }) => ({
    statuses: { ...s.statuses, [projectId]: { state } },
  }));
}

function tmuxView(projectId: string, opts: { sessionId: string | null; isOpen: boolean }): void {
  useTmuxStore.setState((s) => ({
    byProject: {
      ...s.byProject,
      [projectId]: {
        ...emptyView(),
        isOpen: opts.isOpen,
        sessionId: opts.sessionId,
        windowOrder: ['@1', '@2', '@3', '@4'],
        windows: {
          '@1': {
            windowId: '@1',
            name: 'alpha',
            layout: leaf,
            isZoomed: false,
            visibleLayout: null,
          },
          '@2': { windowId: '@2', name: '@2', layout: leaf, isZoomed: false, visibleLayout: null },
          '@3': {
            windowId: '@3',
            name: 'persistent',
            layout: leaf,
            isZoomed: false,
            visibleLayout: null,
          },
          '@4': {
            windowId: '@4',
            name: 'creating',
            layout: null,
            isZoomed: false,
            visibleLayout: null,
          },
        },
        activeWindowId: '@2',
      },
    },
  }));
}

function muxSnap(epoch: string, revision: number, windowIds: string[]): MuxTopologySnapshot {
  return {
    epoch,
    revision,
    activeSessionId: 's1',
    sessions: [
      {
        sessionId: 's1',
        windowOrder: [...windowIds].reverse(),
        activeWindowId: windowIds[0] ?? null,
        windows: windowIds.map((windowId) => ({
          windowId,
          activePaneId: `p-${windowId}`,
          zoomedPaneId: null,
          layout: null,
          panes: [
            {
              sessionId: `ps-${windowId}`,
              paneId: `p-${windowId}`,
              key: `k-${windowId}`,
              exited: false,
              cols: 80,
              rows: 24,
              actualCols: 80,
              actualRows: 24,
            },
          ],
        })),
      },
    ],
  };
}

beforeEach(() => {
  ctl.initialized.clear();
  // This setup has no usable localStorage, so install a Map-backed fake (as workspaceTabsStore.test.ts does).
  const mem = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null),
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
  } as unknown as Storage;
  useSessionStore.setState({ statuses: {} });
  useProjectsStore.setState({ activeId: 'a' });
  useTmuxStore.setState({ byProject: {} });
  useTerminalsStore.getState().resetAll();
  for (const id of ['a', 'b']) {
    useMuxTopologyStore.getState().evict(id);
    useTerminalTabLabelsStore.getState().evict(id);
  }
  registry.dispose.mockClear();
});

describe('control-mode TerminalTabsSource', () => {
  it('create addresses its own project', async () => {
    const { createTerminalWindow } = await import('../tmux/controlSession');
    await controlModeTabsSource('b').create();
    expect(createTerminalWindow).toHaveBeenCalledWith('b', undefined);
  });

  it('lists visible tmux windows with the window name as label, index fallback', () => {
    connect('a');
    tmuxView('a', { sessionId: '$3', isOpen: true });
    ctl.set('a', true);
    const { tabs, authoritative } = controlModeTabsSource('a').list();
    expect(authoritative).toBe(true);
    expect(tabs.map((t) => [t.key.id, t.label, t.active])).toEqual([
      ['@1', 'alpha', false],
      ['@2', '2', true],
    ]);
    expect(tabs[0]?.key).toEqual({ kind: 'terminal', backend: 'control', epoch: '$3', id: '@1' });
  });

  it('is not authoritative before attach or while disconnected', () => {
    tmuxView('a', { sessionId: null, isOpen: true });
    connect('a');
    expect(controlModeTabsSource('a').authoritative).toBe(false);
    tmuxView('a', { sessionId: '$3', isOpen: true });
    connect('a', 'reconnecting');
    ctl.set('a', true);
    expect(controlModeTabsSource('a').authoritative).toBe(false);
    connect('a');
    expect(controlModeTabsSource('a').authoritative).toBe(true);
    expect(controlModeTabsSource('b').list()).toMatchObject({ tabs: [], authoritative: false });
  });

  it('is not authoritative after attach until the first non-empty window sync (cold start)', () => {
    connect('a');
    tmuxView('a', { sessionId: '$3', isOpen: true });
    const src = controlModeTabsSource('a');
    expect(src.authoritative).toBe(false);
    const seen = vi.fn();
    const off = src.subscribe(seen);
    ctl.set('a', true);
    expect(seen).toHaveBeenCalled();
    expect(src.authoritative).toBe(true);
    off();
  });

  it('addresses tmux commands to its own project and escapes # in renames', async () => {
    const command = vi.fn().mockResolvedValue({ num: 0, error: false, lines: [] });
    useTmuxStore.setState({ command });
    const src = controlModeTabsSource('b');
    await src.select('@1');
    await src.rename('@1', 'a#b');
    await src.close('@1');
    expect(command.mock.calls).toEqual([
      ['select-window -t @1', 'b'],
      [expect.stringContaining('a##b'), 'b'],
      [expect.stringContaining('kill-window'), 'b'],
    ]);
    await expect(src.create()).resolves.toBe('@9');
  });

  it("creates in an explicit directory (new-window -c) and reads a tab's current directory", async () => {
    const { createTerminalWindow } = await import('../tmux/controlSession');
    vi.mocked(createTerminalWindow).mockClear();
    await expect(controlModeTabsSource('b').create('/srv/beta/sub')).resolves.toBe('@9');
    expect(createTerminalWindow).toHaveBeenCalledWith('b', '/srv/beta/sub');
    const command = vi.fn().mockResolvedValue({ num: 0, error: false, lines: ['/srv/beta/api\n'] });
    useTmuxStore.setState({ command });
    await expect(controlModeTabsSource('b').currentDirectory?.('@2')).resolves.toBe(
      '/srv/beta/api',
    );
    expect(command).toHaveBeenCalledWith("display-message -p -t @2 '#{pane_current_path}'", 'b');
    command.mockResolvedValue({ num: 0, error: true, lines: ['no such window'] });
    await expect(controlModeTabsSource('b').currentDirectory?.('@2')).resolves.toBeNull();
  });

  it('hands the directory to the mounted panel verb', async () => {
    const panel = { select: vi.fn(), create: vi.fn(), rename: vi.fn(), close: vi.fn() };
    const off = registerControlTabActions('a', panel);
    await controlModeTabsSource('a').create('/home/u/alpha/sub');
    expect(panel.create).toHaveBeenCalledWith('/home/u/alpha/sub');
    off();
  });
});

describe('control-mode strip parity with the mounted panel', () => {
  it('runs the panel verbs (same follow-ups) when the panel is mounted, store-only otherwise', async () => {
    const command = vi.fn().mockResolvedValue({ num: 0, error: false, lines: [] });
    useTmuxStore.setState({ command });
    const { createTerminalWindow } = await import('../tmux/controlSession');
    vi.mocked(createTerminalWindow).mockClear();
    const panel = { select: vi.fn(), create: vi.fn(), rename: vi.fn(), close: vi.fn() };
    const off = registerControlTabActions('a', panel);
    const src = controlModeTabsSource('a');
    await src.select('@2');
    await expect(src.create()).resolves.toBeNull();
    await src.rename('@2', 'x');
    await src.close('@1');
    expect(panel.select).toHaveBeenCalledWith('@2');
    expect(panel.create).toHaveBeenCalledTimes(1);
    expect(panel.rename).toHaveBeenCalledWith('@2', 'x');
    expect(panel.close).toHaveBeenCalledWith('@1');
    expect(command).not.toHaveBeenCalled();
    expect(createTerminalWindow).not.toHaveBeenCalled();
    off();
    await src.select('@2');
    await src.close('@1');
    expect(command.mock.calls.map((c) => c[0])).toEqual([
      'select-window -t @2',
      expect.stringContaining('kill-window'),
    ]);
  });
});

describe('mux TerminalTabsSource', () => {
  it('lists the daemon windows in windowOrder with app-side labels', () => {
    connect('a');
    useMuxTopologyStore.getState().commit('a', muxSnap('e1', 1, ['w1', 'w2']));
    const src = muxTabsSource('a');
    expect(src.list().tabs.map((t) => [t.key.id, t.label, t.active])).toEqual([
      ['w2', 'alpha', false],
      ['w1', 'alpha', true],
    ]);
    expect(src.list().tabs[0]?.key.epoch).toBe('e1');
    expect(src.authoritative).toBe(true);
  });

  it('is not authoritative before the first snapshot, while disconnected, or after a disconnect', () => {
    const src = muxTabsSource('a');
    connect('a');
    expect(src.authoritative).toBe(false);
    useMuxTopologyStore.getState().commit('a', muxSnap('e1', 1, ['w1']));
    connect('a', 'disconnected');
    expect(src.authoritative).toBe(false);
    useMuxTopologyStore.getState().clearForDisconnect('a');
    connect('a');
    expect(src.authoritative).toBe(false);
    expect(src.list().tabs).toHaveLength(1);
  });

  it('epoch change re-keys tabs so a reused window id is a new tab', () => {
    connect('a');
    const { commit } = useMuxTopologyStore.getState();
    commit('a', muxSnap('e1', 5, ['w1']));
    const before = muxTabsSource('a').list().tabs[0]!.id;
    commit('a', muxSnap('e2', 1, ['w1']));
    const after = muxTabsSource('a').list();
    expect(after.tabs[0]!.id).not.toBe(before);
    // composeStrip prunes the stale-epoch key against an authoritative list.
    expect(composeStrip([before], [after]).order).toEqual([after.tabs[0]!.id]);
  });

  it('persists a rename per project; the panel-owned verbs reject while no terminal panel is mounted', async () => {
    connect('a');
    useMuxTopologyStore.getState().commit('a', muxSnap('e1', 1, ['w1']));
    useMuxTopologyStore.getState().commit('b', muxSnap('e1', 1, ['w1']));
    await muxTabsSource('a').rename('w1', '  build  ');
    expect(muxTabsSource('a').list().tabs[0]!.label).toBe('build');
    expect(muxTabsSource('b').list().tabs[0]!.label).toBe('beta');
    expect(JSON.parse(localStorage.getItem(tabLabelsStorageKey('a')) ?? '{}')).toEqual({
      'term:mux:e1:w1': 'build',
    });
    // A fresh store (app restart) reloads the name from storage.
    useTerminalTabLabelsStore.setState({ byProject: {} });
    expect(muxTabsSource('a').list().tabs[0]!.label).toBe('build');
    await expect(muxTabsSource('a').select('w1')).rejects.toBeInstanceOf(NotWiredError);
    await expect(muxTabsSource('a').create()).rejects.toBeInstanceOf(NotWiredError);
    await expect(muxTabsSource('a').create('/x')).rejects.toBeInstanceOf(NotWiredError);
    await expect(muxTabsSource('a').close('w1')).rejects.toBeInstanceOf(NotWiredError);
    // Eviction drops the persisted names.
    useTerminalTabLabelsStore.getState().evict('a');
    expect(localStorage.getItem(tabLabelsStorageKey('a'))).toBeNull();
  });

  it('creates in an explicit directory through the mounted panel', async () => {
    const panel = { select: vi.fn(), create: vi.fn(), close: vi.fn() };
    const off = registerMuxTabActions('a', panel);
    await expect(muxTabsSource('a').create('/home/u/alpha/sub')).resolves.toBeNull();
    expect(panel.create).toHaveBeenCalledWith('/home/u/alpha/sub');
    off();
  });

  it('a harness create waits for the mounted panel, returns the window id it reserved, and rejects with its refusal', async () => {
    const spec = { harness: 'claude' as const, cwd: '/home/u/alpha', resume: 'sess-1' };
    connect('a');
    useMuxTopologyStore.getState().commit('a', muxSnap('e1', 1, ['w1']));
    const panel = { select: vi.fn(), create: vi.fn().mockResolvedValue('k-w1'), close: vi.fn() };
    const off = registerMuxTabActions('a', panel);
    // The pane key resolves to its window id, which is the id of the tab in the saved order.
    await expect(muxTabsSource('a').create('/home/u/alpha', spec)).resolves.toBe('w1');
    expect(muxTabsSource('a').tabIdFor?.('w1')).toBe('term:mux:e1:w1');
    expect(panel.create).toHaveBeenCalledWith('/home/u/alpha', spec);
    panel.create.mockRejectedValue(new Error('daemon refused'));
    await expect(muxTabsSource('a').create('/home/u/alpha', spec)).rejects.toThrow('daemon refused');
    panel.create.mockResolvedValue(null);
    await expect(muxTabsSource('a').create('/home/u/alpha', spec)).rejects.toThrow('not created');
    off();
  });

  it('a harness create whose window the store does not know yet (the project changed mid-create) still names it', async () => {
    const spec = { harness: 'claude' as const, cwd: '/home/u/alpha', resume: 'sess-1' };
    connect('a');
    useMuxTopologyStore.getState().commit('a', muxSnap('e1', 1, ['w1']));
    const panel = { select: vi.fn(), create: vi.fn().mockResolvedValue('k-w2'), close: vi.fn() };
    const off = registerMuxTabActions('a', panel);
    (agentCockpit.muxSessions.topology as ReturnType<typeof vi.fn>).mockResolvedValue(muxSnap('e1', 2, ['w1', 'w2']));
    await expect(muxTabsSource('a').create('/home/u/alpha', spec)).resolves.toBe('w2');
    off();
  });

  it('a harness create that made a window whose id cannot be read rejects as "window unknown", not as "nothing created"', async () => {
    const spec = { harness: 'claude' as const, cwd: '/home/u/alpha', resume: 'sess-1' };
    connect('a');
    useMuxTopologyStore.getState().commit('a', muxSnap('e1', 1, ['w1']));
    const panel = { select: vi.fn(), create: vi.fn().mockResolvedValue('k-w2'), close: vi.fn() };
    const off = registerMuxTabActions('a', panel);
    const topology = agentCockpit.muxSessions.topology as ReturnType<typeof vi.fn>;
    topology.mockRejectedValue(new Error('mux channel closed'));
    await expect(muxTabsSource('a').create('/home/u/alpha', spec)).rejects.toBeInstanceOf(WindowUnknownError);
    topology.mockResolvedValue(muxSnap('e1', 2, ['w1']));
    await expect(muxTabsSource('a').create('/home/u/alpha', spec)).rejects.toBeInstanceOf(WindowUnknownError);
    off();
  });

  it('close resolves only after the daemon destroyed the window, and rejects when it did not', async () => {
    connect('a');
    useMuxTopologyStore.getState().commit('a', muxSnap('e1', 1, ['w1']));
    let finish: () => void = () => {};
    const panel = {
      select: vi.fn(),
      create: vi.fn(),
      close: vi.fn(() => new Promise<void>((r) => (finish = r))),
    };
    const off = registerMuxTabActions('a', panel);
    let done = false;
    const closing = muxTabsSource('a').close('w1').then(() => (done = true));
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 20));
    expect(done).toBe(false); // the destroy has not completed: the source must not claim the window is gone
    finish();
    await closing;
    expect(done).toBe(true);
    panel.close.mockRejectedValue(new Error('destroy failed'));
    await expect(muxTabsSource('a').close('w1')).rejects.toThrow('destroy failed');
    off();
  });

  it('reports how a harness window is doing: running, exited (the process ended), or no longer listed', () => {
    connect('a');
    const snap = muxSnap('e1', 1, ['w1']);
    useMuxTopologyStore.getState().commit('a', snap);
    expect(muxTabsSource('a').health?.('w1')).toEqual({ state: 'running' });
    const exited = muxSnap('e1', 2, ['w1']);
    exited.sessions[0]!.windows[0]!.panes[0]!.exited = true;
    useMuxTopologyStore.getState().commit('a', exited);
    expect(muxTabsSource('a').health?.('w1')).toMatchObject({ state: 'gone' });
    useMuxTopologyStore.getState().commit('a', muxSnap('e1', 3, []));
    expect(muxTabsSource('a').health?.('w1')).toMatchObject({ state: 'gone' });
  });

  it('names an unnamed tab "Tab N" when the project directory is unknown', () => {
    connect('zz');
    useMuxTopologyStore.getState().commit('zz', muxSnap('e1', 2, ['w1', 'w2']));
    expect(
      muxTabsSource('zz')
        .list()
        .tabs.map((t) => t.label),
    ).toEqual(['Tab 1', 'Tab 2']);
  });

  it('notifies subscribers on topology and label changes', () => {
    const listener = vi.fn();
    const off = muxTabsSource('a').subscribe(listener);
    useMuxTopologyStore.getState().commit('a', muxSnap('e1', 1, ['w1']));
    useTerminalTabLabelsStore.getState().rename('a', 'term:mux:e1:w1', 'x');
    expect(listener).toHaveBeenCalledTimes(2);
    off();
    useTerminalTabLabelsStore.getState().rename('a', 'term:mux:e1:w1', 'y');
    expect(listener).toHaveBeenCalledTimes(2);
    expect(muxSliceOf(useMuxTopologyStore.getState(), 'a').loaded).toBe(true);
  });
});

describe('session-per-tab TerminalTabsSource', () => {
  it('reports how a harness terminal opened: starting, running, failed (with why), ended, or no longer listed', () => {
    useTerminalsStore.setState({ byProject: { a: { keys: ['t1'], activeKey: 't1', loaded: true } } });
    const src = sessionTabsSource('a');
    registry.openOutcome.mockReturnValue(undefined);
    expect(src.health?.('t1')).toEqual({ state: 'starting' });
    registry.openOutcome.mockReturnValue({ state: 'open' });
    expect(src.health?.('t1')).toEqual({ state: 'running' });
    registry.openOutcome.mockReturnValue({ state: 'failed', detail: 'consent required' });
    expect(src.health?.('t1')).toEqual({ state: 'failed', detail: 'consent required' });
    registry.openOutcome.mockReturnValue({ state: 'ended' });
    expect(src.health?.('t1')).toMatchObject({ state: 'gone' });
    registry.openOutcome.mockReturnValue({ state: 'open' });
    expect(src.health?.('t9')).toMatchObject({ state: 'gone' });
    expect(src.tabIdFor?.('t1')).toBe('term:session::t1');
  });

  it('reports the creation token of a session-per-tab key, so a reused key is told apart', () => {
    useTerminalsStore.setState({ byProject: { a: { keys: ['t1'], activeKey: 't1', loaded: true } } });
    const src = sessionTabsSource('a');
    registry.openOutcome.mockReturnValue({ state: 'open' });
    registry.openGeneration.mockReturnValue(7);
    expect(src.health?.('t1')).toEqual({ state: 'running', token: 7 });
    registry.openGeneration.mockReturnValue(8);
    expect(src.health?.('t1')).toEqual({ state: 'running', token: 8 });
    registry.openGeneration.mockReturnValue(undefined);
  });

  it('lists the project keys with labels, authoritative only when loaded and connected', async () => {
    const src = sessionTabsSource('a');
    connect('a');
    expect(src.authoritative).toBe(false);
    useTerminalsStore.setState({
      byProject: { a: { keys: ['t1', 't2'], activeKey: 't2', loaded: true } },
    });
    expect(src.list()).toMatchObject({ authoritative: true });
    expect(src.list().tabs.map((t) => [t.key.id, t.label, t.active])).toEqual([
      ['t1', 'alpha', false],
      ['t2', 'alpha', true],
    ]);
    await src.rename('t2', 'logs');
    expect(src.list().tabs[1]!.label).toBe('logs');
    useTerminalsStore.getState().clearForDisconnect('a');
    expect(src.authoritative).toBe(false);
    expect(sessionTabsSource('b').list().tabs).toEqual([]);
  });

  it('selects in its own project; create/close address the visible project only', async () => {
    useTerminalsStore.setState({
      byProject: {
        a: { keys: ['t1'], activeKey: 't1', loaded: true },
        b: { keys: ['t1', 't2'], activeKey: 't1', loaded: true },
      },
    });
    await sessionTabsSource('b').select('t2');
    expect(useTerminalsStore.getState().byProject.b?.activeKey).toBe('t2');
    expect(useTerminalsStore.getState().byProject.a?.activeKey).toBe('t1');
    await expect(sessionTabsSource('b').create()).rejects.toBeInstanceOf(NotWiredError);
    await expect(sessionTabsSource('a').create()).resolves.toBe('t2');
    expect(registry.setTerminalDirectory).not.toHaveBeenCalled();
    await sessionTabsSource('a').close('t2');
    expect(registry.dispose).toHaveBeenCalledWith('a', 'terminal', 't2');
    expect(useTerminalsStore.getState().byProject.a?.keys).toEqual(['t1']);
  });

  it('creates in an explicit directory: the first open of the new terminal starts there', async () => {
    useTerminalsStore.setState({
      byProject: { a: { keys: ['t1'], activeKey: 't1', loaded: true } },
    });
    await expect(sessionTabsSource('a').create('/home/u/alpha/sub')).resolves.toBe('t2');
    expect(registry.setTerminalDirectory).toHaveBeenCalledWith('a', 't2', '/home/u/alpha/sub');
  });

  it('a harness create hands the spec to the new terminal key', async () => {
    useTerminalsStore.setState({ byProject: { a: { keys: ['t1'], activeKey: 't1', loaded: true } } });
    const spec = { harness: 'codex' as const, cwd: '/home/u/alpha', resume: 'thread-1' };
    await expect(sessionTabsSource('a').create('/home/u/alpha', spec)).resolves.toBe('t2');
    expect(registry.setTerminalHarness).toHaveBeenCalledWith('a', 't2', spec);
  });

  it('control-mode never creates a harness window', async () => {
    await expect(
      controlModeTabsSource('a').create('/x', { harness: 'claude', cwd: '/x', resume: 'sess-1' }),
    ).rejects.toBeInstanceOf(NotWiredError);
  });

  it('exposes no live directory (the renderer has none for session-per-tab or mux tabs)', () => {
    expect(sessionTabsSource('a').currentDirectory).toBeUndefined();
    expect(muxTabsSource('a').currentDirectory).toBeUndefined();
  });

  it('picks the adapter for the backend setting', () => {
    expect(terminalTabsSource('control-mode', 'a').backend).toBe('control');
    expect(terminalTabsSource('cockpit-mux', 'a').backend).toBe('mux');
    expect(terminalTabsSource('session-per-tab', 'a').backend).toBe('session');
  });
});

/** A window of the given panes: `t` is a terminal pane, `a` an agent pane (key `agent:<id>`, no pty). */
function agentSnap(
  epoch: string,
  windows: Array<{ id: string; panes: Array<{ kind: 't' | 'a'; id: string; exited?: boolean }> }>,
): MuxTopologySnapshot {
  return {
    epoch,
    revision: 1,
    activeSessionId: 's1',
    sessions: [
      {
        sessionId: 's1',
        windowOrder: windows.map((w) => w.id),
        activeWindowId: windows[0]?.id ?? null,
        windows: windows.map((w) => ({
          windowId: w.id,
          activePaneId: `p-${w.panes[0]!.id}`,
          zoomedPaneId: null,
          layout: null,
          panes: w.panes.map((p) => ({
            sessionId: `ps-${p.id}`,
            paneId: `p-${p.id}`,
            key: p.kind === 'a' ? `agent:${p.id}` : `k-${p.id}`,
            exited: p.exited ?? false,
            cols: 80,
            rows: 24,
            actualCols: 80,
            actualRows: 24,
            kind: p.kind === 'a' ? ('agent' as const) : ('terminal' as const),
            hostRef: p.kind === 'a' ? `h/${p.id}` : null,
          })),
        })),
      },
    ],
  } as MuxTopologySnapshot;
}

describe('mux TerminalTabsSource with agent panes (MAP14 strip half, MAP15)', () => {
  it('an agent-only window is the agent tab, never a terminal tab; terminal and split windows are', () => {
    connect('a');
    useMuxTopologyStore.getState().commit(
      'a',
      agentSnap('e1', [
        { id: 'w1', panes: [{ kind: 't', id: 't1' }] },
        { id: 'w2', panes: [{ kind: 'a', id: 'ag1' }] },
        { id: 'w3', panes: [{ kind: 't', id: 't3' }, { kind: 'a', id: 'ag3' }] },
      ]),
    );
    expect(muxTabsSource('a').list().tabs.map((t) => t.key.id)).toEqual(['w1', 'w3']);
  });

  it('a window holding only an agent pane is not "gone: the process exited"', () => {
    connect('a');
    useMuxTopologyStore.getState().commit(
      'a',
      agentSnap('e1', [
        { id: 'w2', panes: [{ kind: 'a', id: 'ag1', exited: true }] },
        { id: 'w3', panes: [{ kind: 't', id: 't3' }, { kind: 'a', id: 'ag3' }] },
      ]),
    );
    expect(muxTabsSource('a').health!('w2')).toEqual({ state: 'running' });
    expect(muxTabsSource('a').health!('w3')).toEqual({ state: 'running' });
  });

  it('a window whose every TERMINAL pane exited is still gone, an agent pane beside it or not', () => {
    connect('a');
    useMuxTopologyStore.getState().commit(
      'a',
      agentSnap('e1', [{ id: 'w3', panes: [{ kind: 't', id: 't3', exited: true }, { kind: 'a', id: 'ag3' }] }]),
    );
    expect(muxTabsSource('a').health!('w3')).toEqual({ state: 'gone', detail: 'the process exited' });
  });

  it('a daemon epoch change re-keys terminal tabs only: agent keys carry no epoch, so names and order hold (MAP15)', () => {
    connect('a');
    const { commit } = useMuxTopologyStore.getState();
    const windows = [
      { id: 'w1', panes: [{ kind: 't' as const, id: 't1' }] },
      { id: 'w2', panes: [{ kind: 'a' as const, id: 'ag1' }] },
    ];
    commit('a', agentSnap('e1', windows));
    useTerminalTabLabelsStore.getState().rename('a', 'agent:ag1', 'reviewer');
    const before = muxTabsSource('a').list();
    const savedOrder = ['agent:ag2', 'agent:ag1', before.tabs[0]!.id];
    // The daemon is killed and relaunched: a new epoch, the same windows.
    commit('a', agentSnap('e2', windows));
    const after = muxTabsSource('a').list();
    const agentKeys = [{ kind: 'agent' as const, id: 'ag2' }, { kind: 'agent' as const, id: 'ag1' }];
    const { order } = composeStrip(savedOrder, [
      { keys: after.keys, authoritative: after.authoritative, owns: (id) => id.startsWith('term:') },
      { keys: agentKeys, authoritative: true, owns: (id) => id.startsWith('agent:') },
    ]);
    // The agents keep their relative order; the terminal's key is the only one that changed.
    expect(order.filter((id) => id.startsWith('agent:'))).toEqual(['agent:ag2', 'agent:ag1']);
    expect(order.every((id) => !id.startsWith('agent:') || !id.includes('e1') && !id.includes('e2'))).toBe(true);
    expect(order.find((id) => id.startsWith('term:'))).toContain('e2');
    expect(useTerminalTabLabelsStore.getState().byProject['a']?.['agent:ag1']).toBe('reviewer');
  });

  it('the daemon\'s active window is agent-only: the active terminal tab is the window the terminal body shows', () => {
    connect('a');
    const snap = agentSnap('e1', [
      { id: 'w1', panes: [{ kind: 't', id: 't1' }] },
      { id: 'w2', panes: [{ kind: 't', id: 't2' }] },
      { id: 'w3', panes: [{ kind: 'a', id: 'ag1' }] },
    ]);
    snap.sessions[0]!.activeWindowId = 'w3';
    useMuxTopologyStore.getState().commit('a', snap);
    const tabs = muxTabsSource('a').list().tabs;
    expect(tabs.filter((t) => t.active).map((t) => t.key.id)).toEqual([shownTerminalWindow(snap.sessions[0])!.windowId]);
    expect(tabs.find((t) => t.active)?.key.id).toBe('w1');
  });

  it('a daemon restart keeps the saved slot and name of each terminal tab whose window survived (MAP15)', () => {
    connect('a');
    const { commit } = useMuxTopologyStore.getState();
    const windows = [
      { id: 'window-1', panes: [{ kind: 't' as const, id: 't1' }] },
      { id: 'window-2', panes: [{ kind: 't' as const, id: 't2' }] },
      { id: 'window-3', panes: [{ kind: 'a' as const, id: 'ag1' }] },
    ];
    commit('a', agentSnap('e1', windows));
    const old = muxTabsSource('a').list().tabs.map((t) => t.id);
    // The user's order: window-2, the agent, window-1; window-2 renamed.
    const savedOrder = [old[1]!, 'agent:ag1', old[0]!];
    commit('a', agentSnap('e2', windows));
    const after = muxTabsSource('a').list();
    const { order, rebased } = composeStrip(savedOrder, [
      { keys: after.keys, authoritative: true, owns: (id) => id.startsWith('term:'), rebase: after.rebase! },
      { keys: [{ kind: 'agent', id: 'ag1' }], authoritative: true, owns: (id) => id.startsWith('agent:') },
    ]);
    expect(order).toEqual(['term:mux:e2:window-2', 'agent:ag1', 'term:mux:e2:window-1']);
    expect(rebased).toEqual([
      [old[1], 'term:mux:e2:window-2'],
      [old[0], 'term:mux:e2:window-1'],
    ]);
    // A current-epoch id, a window that is gone, and another backend's id are not rebased.
    expect(after.rebase!('term:mux:e2:window-1')).toBeNull();
    expect(after.rebase!('term:mux:e1:window-9')).toBeNull();
    expect(after.rebase!('term:session:e1:window-1')).toBeNull();
  });
});
