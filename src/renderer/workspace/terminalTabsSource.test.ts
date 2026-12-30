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

import { agentCockpit, useProjectsStore, useSessionStore } from '../providerClient';
import { muxSliceOf, useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { registerMuxTabActions } from '../terminal/muxTabActions';
import { tabLabelsStorageKey, useTerminalTabLabelsStore } from './terminalTabLabelsStore';
import { composeStrip } from './workspaceTabsStore';
import { shownTerminalWindow } from '../terminal/muxTopologyModel';
import { muxTabsSource, NotWiredError, terminalTabsSource, WindowUnknownError } from './terminalTabsSource';
import { installFakeLocalStorage } from '../testing/fakeLocalStorage';
import { muxPane, muxSession, muxSnapshot, muxWindow } from '../testing/muxFixtures';

function connect(projectId: string, state = 'connected'): void {
  useSessionStore.setState((s: { statuses: Record<string, { state: string }> }) => ({
    statuses: { ...s.statuses, [projectId]: { state } },
  }));
}

function muxSnap(epoch: string, revision: number, windowIds: string[]): MuxTopologySnapshot {
  return muxSnapshot({
    epoch,
    revision,
    sessions: [
      muxSession({
        windowOrder: [...windowIds].reverse(),
        windows: windowIds.map((windowId) =>
          muxWindow({
            windowId,
            panes: [muxPane({ sessionId: `ps-${windowId}`, paneId: `p-${windowId}`, key: `k-${windowId}` })],
          }),
        ),
      }),
    ],
  });
}

beforeEach(() => {
  // This setup has no usable localStorage, so install a Map-backed fake (as workspaceTabsStore.test.ts does).
  installFakeLocalStorage();
  useSessionStore.setState({ statuses: {} });
  useProjectsStore.setState({ activeId: 'a' });
  for (const id of ['a', 'b']) {
    useMuxTopologyStore.getState().evict(id);
    useTerminalTabLabelsStore.getState().evict(id);
  }
});

describe('mux TerminalTabsSource', () => {
  it('lists the daemon windows in windowOrder with app-side labels', () => {
    connect('a');
    useMuxTopologyStore.getState().commit('a', muxSnap('e1', 1, ['w1', 'w2']));
    const src = muxTabsSource('a');
    expect(src.list().tabs.map((t) => [t.key.id, t.label, t.active])).toEqual([
      // An unnamed terminal is "shell": never the project folder's name (the folder is the tab's hint).
      ['w2', 'shell', false],
      ['w1', 'shell', true],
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
    expect(muxTabsSource('b').list().tabs[0]!.label).toBe('shell');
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

  it('names an unnamed tab "shell" also when the project directory is unknown', () => {
    connect('zz');
    useMuxTopologyStore.getState().commit('zz', muxSnap('e1', 2, ['w1', 'w2']));
    expect(
      muxTabsSource('zz')
        .list()
        .tabs.map((t) => t.label),
    ).toEqual(['shell', 'shell']);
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

/** A window of the given panes: `t` is a terminal pane, `a` an agent pane (key `agent:<id>`, no pty). */
function agentSnap(
  epoch: string,
  windows: Array<{ id: string; panes: Array<{ kind: 't' | 'a'; id: string; exited?: boolean }> }>,
): MuxTopologySnapshot {
  return muxSnapshot({
    epoch,
    sessions: [
      muxSession({
        windows: windows.map((w) =>
          muxWindow({
            windowId: w.id,
            panes: w.panes.map((p) =>
              muxPane({
                sessionId: `ps-${p.id}`,
                paneId: `p-${p.id}`,
                key: p.kind === 'a' ? `agent:${p.id}` : `k-${p.id}`,
                exited: p.exited ?? false,
                kind: p.kind === 'a' ? 'agent' : 'terminal',
                hostRef: p.kind === 'a' ? `h/${p.id}` : null,
              }),
            ),
          }),
        ),
      }),
    ],
  });
}

describe('the one terminal source', () => {
  it('is the mux adapter: Cockpit mux is the only terminal backend', () => {
    expect(terminalTabsSource('a').backend).toBe('mux');
  });

  it("owns a saved id of an older build's backend (term:control, term:session) and drops it once the mux list is authoritative (T-P5)", () => {
    const saved = ['term:control:1:@1', 'agent:x', 'term:session::t1'];
    const owns = (id: string) => id.startsWith('term:');
    const agents = { keys: [{ kind: 'agent' as const, id: 'x' }], authoritative: true, owns: (id: string) => id.startsWith('agent:') };
    // Not yet authoritative (no snapshot): the saved ids keep their slots.
    connect('a');
    const cold = muxTabsSource('a').list();
    expect(composeStrip(saved, [{ keys: cold.keys, authoritative: cold.authoritative, owns }, agents]).order).toEqual(saved);
    useMuxTopologyStore.getState().commit('a', muxSnap('e1', 1, ['w1']));
    const warm = muxTabsSource('a').list();
    expect(composeStrip(saved, [{ keys: warm.keys, authoritative: warm.authoritative, owns }, agents]).order).toEqual([
      'agent:x',
      'term:mux:e1:w1',
    ]);
  });
});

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

describe('a window whose first pane runs grok (T15)', () => {
  it('is labelled Grok until the user names it, and a rename changes the tab only', async () => {
    connect('a');
    const snap = muxSnap('e1', 1, ['w1']);
    for (const pane of snap.sessions[0]!.windows[0]!.panes) pane.vendor = 'grok';
    useMuxTopologyStore.getState().commit('a', snap);
    expect(muxTabsSource('a').list().tabs[0]!.label).toBe('Grok');
    await muxTabsSource('a').rename('w1', 'build');
    expect(muxTabsSource('a').list().tabs[0]!.label).toBe('build');
  });
});
