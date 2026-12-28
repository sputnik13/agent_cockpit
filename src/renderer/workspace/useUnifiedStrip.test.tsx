// @vitest-environment jsdom
/** Unified strip model and component: composition, close rules, rename, reorder, per-project scope. */
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalTabsSource, TerminalTab } from './terminalTabsSource';

const h = vi.hoisted(() => ({
  lists: {} as Record<string, { backend: string; ids: string[]; authoritative: boolean; names: Record<string, string>; activeId?: string; boom?: string; rebase?: Record<string, string> }>,
  listeners: new Set<() => void>(),
  agentClose: vi.fn().mockResolvedValue(undefined),
  agentRename: vi.fn().mockResolvedValue(undefined),
  sources: [] as Array<Record<string, ReturnType<typeof vi.fn>>>,
  health: null as null | ((keyId: string) => { state: 'starting' | 'running' | 'failed' | 'gone'; detail?: string }),
  selectPane: vi.fn(),
}));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  const useSessionStore = create(() => ({
    statuses: { p1: { state: 'connected' }, p2: { state: 'connected' } } as Record<string, { state: string }>,
  }));
  return { agentCockpit: { agent: { close: h.agentClose, rename: h.agentRename, list: vi.fn() }, muxSessions: { selectPane: h.selectPane } }, useSessionStore, usePresenceStore: useSessionStore };
});

vi.mock('./terminalTabsSource', () => ({
  terminalTabsSource: (projectId: string): TerminalTabsSource => {
    const be = 'mux' as const;
    const fns = { select: vi.fn().mockResolvedValue(undefined), create: vi.fn().mockResolvedValue(null), rename: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined) };
    h.sources.push(fns);
    return {
      backend: be,
      projectId,
      get authoritative() {
        return h.lists[projectId]?.authoritative ?? true;
      },
      list() {
        const l = h.lists[projectId] ?? { ids: [], authoritative: true, names: {} };
        if (l.boom) throw new Error(l.boom);
        const tabs: TerminalTab[] = l.ids.map((id, i) => {
          const key = { kind: 'terminal' as const, backend: be, epoch: 'e', id };
          return { key, id: `term:${be}:e:${id}`, label: l.names[id] ?? `T${i}`, active: l.activeId ? l.activeId === id : i === 0 };
        });
        const rebase = l.rebase;
        return {
          tabs,
          keys: tabs.map((t) => t.key),
          authoritative: l.authoritative,
          ...(rebase ? { rebase: (id: string) => rebase[id] ?? null } : {}),
        };
      },
      ...fns,
      tabIdFor: (keyId: string) => `term:${be}:e:${keyId}`,
      health: (keyId: string) => (h.health ? h.health(keyId) : { state: 'running' as const }),
      subscribe: (l) => {
        h.listeners.add(l);
        return () => h.listeners.delete(l);
      },
    };
  },
}));

import { useHarnessStore } from '../agent/harnessStore';
import { agentSlotKey, useAgentStore } from '../agent/agentStore';
import { useAgentWindowsStore } from '../agent/agentWindowsStore';
import { useAttentionStore } from '../agent/attentionStore';
import { applyAgentPanesReport, useAgentPanesStore } from '../agent/agentPanesStore';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { useTerminalFoldersStore } from '../windows/terminalFoldersStore';
import { useTerminalTabLabelsStore } from './terminalTabLabelsStore';
import { useWorktreeStore } from '../worktree/worktreeStore';
import { keyAt, localProject, seedProjects } from '../testing/locationFixtures';
import { useWorkspaceTabsStore, tabsStorageKey } from './workspaceTabsStore';
import { useUnifiedStrip } from './useUnifiedStrip';
import { UnifiedTabStrip } from './UnifiedTabStrip';
import { installFakeLocalStorage } from '../testing/fakeLocalStorage';
import { muxPane, muxSession, muxSnapshot, muxWindow } from '../testing/muxFixtures';

const agent = (agentId: string, title: string) =>
  useHarnessStore.getState().addTab('p1', { agentId, title, harness: 'claude', sessionId: null }, false);
/** The agent's pane was shown in this window (its slot is open, so main holds the session). */
const opened = (projectId: string, agentId: string) =>
  useAgentStore.setState((s) => ({ bySlot: { ...s.bySlot, [agentSlotKey(projectId, agentId)]: { agentId } as never } }));

beforeEach(() => {
  cleanup();
  installFakeLocalStorage();
  useWorkspaceTabsStore.setState({ byProject: {} });
  useHarnessStore.setState({ byProject: {} });
  useAgentWindowsStore.setState({ byProject: {} });
  h.lists = { p1: { backend: 'x', ids: ['@1', '@2'], authoritative: true, names: { '@1': 'web' } } };
  h.sources.length = 0;
  h.agentClose.mockClear();
  h.agentRename.mockReset().mockResolvedValue(undefined);
  useAgentStore.setState({ bySlot: {} });
  useTerminalTabLabelsStore.setState({ byProject: {} });
  useTerminalFoldersStore.setState({ byProject: {} });
  h.health = null;
});

describe('useUnifiedStrip', () => {
  it('composes both types by saved order, appends unknown live tabs, labels agents by session name', () => {
    agent('a1', 'Fix login');
    useWorkspaceTabsStore.getState().setOrder('p1', ['agent:a1', 'term:mux:e:@2']);
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.tabs.map((t) => [t.id, t.label, t.type])).toEqual([
      ['agent:a1', 'Fix login', 'agent'],
      ['term:mux:e:@2', 'T1', 'terminal'],
      ['term:mux:e:@1', 'web', 'terminal'],
    ]);
    expect(JSON.parse(localStorage.getItem(tabsStorageKey('p1'))!).order).toEqual([
      'agent:a1', 'term:mux:e:@2', 'term:mux:e:@1',
    ]);
  });

  it('never refuses a terminal close; closes agents too', async () => {
    agent('a1', 'A');
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => expect(await result.current.close('term:mux:e:@1')).toBe(true));
    h.lists.p1!.ids = ['@2'];
    act(() => h.listeners.forEach((l) => l()));
    await act(async () => expect(await result.current.close('term:mux:e:@2')).toBe(true));
    expect(h.sources.at(-1)!.close).toHaveBeenCalledWith('@2');
    await act(async () => expect(await result.current.close('agent:a1')).toBe(true));
    expect(h.agentClose).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' });
    expect(useHarnessStore.getState().byProject.p1!.tabs).toEqual([]);
  });

  it('a terminal the backend made but the list has not shown is ended by its backend key; a foreign id ends nothing (resolves false)', async () => {
    h.lists.p1!.ids = ['w1'];
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => expect(await result.current.close('term:mux:e:w9')).toBe(true));
    expect(h.sources.at(-1)!.close).toHaveBeenCalledWith('w9');
    h.sources.at(-1)!.close!.mockClear();
    // A saved id of an older build's backend (`term:control:`) is not this source's: it ends nothing.
    await act(async () => expect(await result.current.close('term:control:e:@1')).toBe(false));
    await act(async () => expect(await result.current.close('agent:nope')).toBe(false));
    expect(h.sources.at(-1)!.close).not.toHaveBeenCalled();
    expect(h.agentClose).not.toHaveBeenCalledWith({ projectId: 'p1', agentId: 'nope' });
  });

  it('allows an empty strip on mux', async () => {
    h.lists.p1!.ids = ['w1'];
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => expect(await result.current.close('term:mux:e:w1')).toBe(true));
  });

  it('renames an agent tab: the label is the user\'s name, kept per project, and survives a remount (U6, UT17)', async () => {
    agent('a1', 'Agent');
    opened('p1', 'a1');
    const { result, unmount } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => result.current.rename('agent:a1', '  Fix login  '));
    expect(result.current.tabs.find((t) => t.id === 'agent:a1')!.label).toBe('Fix login');
    // No terminal source call: an agent tab is not a terminal tab.
    expect(h.sources.at(-1)!.rename).not.toHaveBeenCalled();
    unmount();
    const again = renderHook(() => useUnifiedStrip('p1'));
    expect(again.result.current.tabs.find((t) => t.id === 'agent:a1')!.label).toBe('Fix login');
    // Another project's tab with the same id is not renamed.
    useHarnessStore.getState().addTab('p2', { agentId: 'a1', title: 'Agent', harness: 'claude', sessionId: null }, false);
    const other = renderHook(() => useUnifiedStrip('p2'));
    expect(other.result.current.tabs.find((t) => t.id === 'agent:a1')?.label).toBe('Agent');
  });

  it('keeps an agent tab\'s name across the terminal-name pruning, drops it when the agent list says it is gone', async () => {
    h.lists.p1 = { backend: 'x', ids: ['w1'], authoritative: true, names: {} };
    agent('a1', 'Agent');
    opened('p1', 'a1');
    useHarnessStore.setState((s) => ({ byProject: { ...s.byProject, p1: { ...s.byProject.p1!, loaded: true } } }));
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => result.current.rename('agent:a1', 'Named'));
    act(() => h.listeners.forEach((l) => l()));
    expect(result.current.tabs.find((t) => t.id === 'agent:a1')!.label).toBe('Named');
    act(() => useHarnessStore.getState().removeTab('p1', 'a1'));
    expect(JSON.parse(localStorage.getItem('agent-cockpit:tab-labels:p1') ?? '{}')['agent:a1']).toBeUndefined();
  });

  describe('tab context: directory and branch (UT16, U9)', () => {
    const wt = (path: string, branch: string | null) => ({ path, branch, head: 'h', locked: false, prunable: false, detached: false });
    // p1's home is /repo: its terminal tabs read the home's worktrees.
    const seedWorktrees = (activeWorktree: string) => {
      seedProjects([localProject('p1', '/repo')], 'p1');
      useWorktreeStore.setState({
        byLocation: { [keyAt('/repo')]: { worktrees: [wt('/repo', 'main'), wt('/repo/.wt/feat', 'feat/x')], activeWorktree, loading: false } },
      });
    };

    it('an agent tab carries its session directory and that directory\'s branch from the worktree list', () => {
      seedWorktrees('/repo');
      useHarnessStore.getState().addTab('p1', { agentId: 'a1', title: 'A', harness: 'claude', sessionId: null, cwd: '/repo/.wt/feat/sub' }, false);
      const { result } = renderHook(() => useUnifiedStrip('p1'));
      expect(result.current.tabs.find((t) => t.id === 'agent:a1')).toMatchObject({ directory: '/repo/.wt/feat/sub', branch: 'feat/x' });
    });

    it('a terminal tab shows the project directory and the active worktree branch', () => {
      h.lists.p1 = { backend: 'x', ids: ['w1'], authoritative: true, names: {} };
      seedWorktrees('/repo/.wt/feat');
      const { result } = renderHook(() => useUnifiedStrip('p1', { projectDirectory: '/repo' }));
      const t = result.current.tabs.find((x) => x.type === 'terminal')!;
      expect(t).toMatchObject({ directory: '/repo', branch: 'feat/x' });
      expect(t.startedIn).toBeUndefined();
    });

    /** Two home terminal windows; `kt1` and `kt2` are their terminal panes' keys. */
    const twoTerminals = (names: Record<string, string>) => {
      h.lists.p1 = { backend: 'x', ids: ['w1', 'w2'], authoritative: true, names };
      const pane = (paneId: string, key: string, kind: 'terminal' | 'agent' = 'terminal') =>
        muxPane({ sessionId: `ps-${paneId}`, paneId, key, kind, hostRef: kind === 'agent' ? 'h/x' : null });
      useMuxTopologyStore.getState().resetAll();
      useMuxTopologyStore.getState().commit(
        'p1',
        muxSnapshot({
          epoch: 'e1',
          sessions: [
            muxSession({
              windows: [
                muxWindow({ windowId: 'w1', panes: [pane('pa', 'agent:a9', 'agent'), pane('p1', 'kt1')] }),
                muxWindow({ windowId: 'w2', panes: [pane('p2', 'kt2')] }),
              ],
            }),
          ],
        }),
      );
    };
    const terminals = (result: { current: ReturnType<typeof useUnifiedStrip> }) =>
      result.current.tabs.filter((t) => t.type === 'terminal').map((t) => [t.label, t.directory, t.branch, t.folderHint]);

    it("a terminal shows the folder main kept for it and that folder's branch, never the folder as its name", () => {
      seedWorktrees('/repo');
      twoTerminals({ w1: 'shell', w2: 'shell' });
      useTerminalFoldersStore.setState({ byProject: { p1: { kt1: '/repo/.wt/feat/sub', 'agent:a9': '/ignored' } } });
      const { result } = renderHook(() => useUnifiedStrip('p1', { projectDirectory: '/repo' }));
      const [first, second] = result.current.tabs.filter((t) => t.type === 'terminal');
      // The window's first TERMINAL pane with a kept folder says where it runs.
      expect(first).toMatchObject({ label: 'shell', directory: '/repo/.wt/feat/sub', branch: 'feat/x', startedIn: '/repo/.wt/feat/sub' });
      // A terminal whose folder was not kept: the project's own folder stands for it.
      expect(second).toMatchObject({ label: 'shell', directory: '/repo', branch: 'main' });
      expect(second!.startedIn).toBeUndefined();
    });

    it('the folder hint shows only where two tabs that read alike are in different folders, and follows the store', () => {
      seedWorktrees('/repo');
      twoTerminals({ w1: 'shell', w2: 'shell' });
      useTerminalFoldersStore.setState({ byProject: { p1: { kt1: '/repo/api', kt2: '/repo/web' } } });
      const { result } = renderHook(() => useUnifiedStrip('p1', { projectDirectory: '/repo' }));
      expect(terminals(result)).toEqual([
        ['shell', '/repo/api', 'main', 'api'],
        ['shell', '/repo/web', 'main', 'web'],
      ]);
      // Both in one folder: the folder tells nothing apart.
      act(() => useTerminalFoldersStore.setState({ byProject: { p1: { kt1: '/repo/api', kt2: '/repo/api' } } }));
      expect(terminals(result).map((t) => t[3])).toEqual([undefined, undefined]);
      // Another project's folders are not this project's.
      act(() => useTerminalFoldersStore.setState({ byProject: { p2: { kt1: '/repo/api', kt2: '/repo/web' } } }));
      expect(terminals(result).map((t) => t[1])).toEqual(['/repo', '/repo']);
    });

    it('tabs with different names need no hint', () => {
      seedWorktrees('/repo');
      twoTerminals({ w1: 'shell', w2: 'logs' });
      useTerminalFoldersStore.setState({ byProject: { p1: { kt1: '/repo/api', kt2: '/repo/web' } } });
      const { result } = renderHook(() => useUnifiedStrip('p1', { projectDirectory: '/repo' }));
      expect(terminals(result).map((t) => t[3])).toEqual([undefined, undefined]);
    });

    it("a new tab opens in the active terminal's own folder, else in the default", async () => {
      seedWorktrees('/repo');
      twoTerminals({ w1: 'shell', w2: 'shell' });
      h.lists.p1!.activeId = 'w1';
      useTerminalFoldersStore.setState({ byProject: { p1: { kt1: '/repo/api' } } });
      const { result } = renderHook(() => useUnifiedStrip('p1', { projectDirectory: '/repo', defaultDirectory: '/repo' }));
      await expect(result.current.launchDirectory()).resolves.toBe('/repo/api');
      h.lists.p1!.activeId = 'w2';
      act(() => h.listeners.forEach((l) => l()));
      await expect(result.current.launchDirectory()).resolves.toBe('/repo');
    });
  });

  it('does not rename a pending agent tab or to a blank name', () => {
    useHarnessStore.getState().addTab('p1', { agentId: 'pending:x', title: 'Claude', harness: 'claude', sessionId: null, pending: { cwd: '/r', phase: 'asking' } }, false);
    agent('a1', 'Agent');
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    act(() => void result.current.rename('agent:pending:x', 'Nope'));
    act(() => void result.current.rename('agent:a1', '   '));
    expect(result.current.tabs.find((t) => t.id === 'agent:pending:x')!.label).toBe('Claude');
    expect(result.current.tabs.find((t) => t.id === 'agent:a1')!.label).toBe('Agent');
    expect(h.agentRename).not.toHaveBeenCalled();
  });

  describe('an agent tab rename is the pane\'s /rename: one call names the tab and the harness session (T-S7)', () => {
    it('renames the session through agent.rename with the cleaned title the tab shows', async () => {
      agent('a1', 'Agent');
      opened('p1', 'a1');
      const { result } = renderHook(() => useUnifiedStrip('p1'));
      const dirty = `fix${String.fromCharCode(0x09)}login${String.fromCharCode(0x202e)}now`;
      await act(async () => result.current.rename('agent:a1', dirty));
      expect(h.agentRename).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'fix login now');
      expect(result.current.tabs.find((t) => t.id === 'agent:a1')!.label).toBe('fix login now');
      // A terminal tab's rename never reaches the agent session.
      await act(async () => result.current.rename('term:mux:e:@1', 'web2'));
      expect(h.agentRename).toHaveBeenCalledTimes(1);
      expect(h.sources.at(-1)!.rename).toHaveBeenCalledWith('@1', 'web2');
    });

    it('a session that keeps its name rejects (the strip shows why) and the tab is renamed', async () => {
      agent('a1', 'Agent');
      opened('p1', 'a1');
      h.agentRename.mockRejectedValue(new Error('Could not rename the session: boom'));
      const { result } = renderHook(() => useUnifiedStrip('p1'));
      let failure: unknown;
      await act(async () => {
        failure = await result.current.rename('agent:a1', 'later').catch((e: unknown) => e);
      });
      expect((failure as Error).message).toBe('The tab is renamed, but the session could not be: Could not rename the session: boom');
      expect(result.current.tabs.find((t) => t.id === 'agent:a1')!.label).toBe('later');
    });

    it('a tab with no open slice here (a restored tab never shown) is still renamed through main', async () => {
      agent('a1', 'Agent');
      const { result } = renderHook(() => useUnifiedStrip('p1'));
      await act(async () => {
        await result.current.rename('agent:a1', 'later');
      });
      expect(h.agentRename).toHaveBeenCalledWith({ projectId: 'p1', agentId: 'a1' }, 'later');
      expect(result.current.tabs.find((t) => t.id === 'agent:a1')!.label).toBe('later');
    });

    it('an over-long name renames neither', async () => {
      agent('a1', 'Agent');
      opened('p1', 'a1');
      const { result } = renderHook(() => useUnifiedStrip('p1'));
      let failure: unknown;
      await act(async () => {
        failure = await result.current.rename('agent:a1', 'x'.repeat(201)).catch((e: unknown) => e);
      });
      expect((failure as Error).message).toBe('A session name is at most 200 characters');
      expect(h.agentRename).not.toHaveBeenCalled();
      expect(result.current.tabs.find((t) => t.id === 'agent:a1')!.label).toBe('Agent');
    });
  });

  it('an adapter whose list() throws gives no terminal tabs and a visible error, not a crash; the saved order is untouched (UT17)', () => {
    agent('a1', 'Agent');
    useHarnessStore.setState((s) => ({ byProject: { ...s.byProject, p1: { ...s.byProject.p1!, loaded: true } } }));
    useWorkspaceTabsStore.getState().setOrder('p1', ['term:mux:e:@2', 'agent:a1', 'term:mux:e:@1']);
    const before = localStorage.getItem(tabsStorageKey('p1'));
    h.lists.p1!.boom = 'mux list failed';
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.listError).toBe('mux list failed');
    expect(result.current.termReady).toBe(false);
    expect(result.current.tabs.find((t) => t.id === 'agent:a1')).toBeDefined();
    expect(JSON.parse(localStorage.getItem(tabsStorageKey('p1'))!).order).toEqual(JSON.parse(before!).order);
    // Recovers when the adapter answers again.
    h.lists.p1!.boom = undefined;
    act(() => h.listeners.forEach((l) => l()));
    expect(result.current.listError).toBeNull();
    expect(result.current.tabs.map((t) => t.id)).toEqual(['term:mux:e:@2', 'agent:a1', 'term:mux:e:@1']);
  });

  it('renames a terminal tab through its source and persists reorder under the project key', () => {
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    act(() => void result.current.rename('term:mux:e:@2', 'api'));
    expect(h.sources.at(-1)!.rename).toHaveBeenCalledWith('@2', 'api');
    act(() => result.current.move('term:mux:e:@2', 0));
    expect(result.current.tabs.map((t) => t.id)).toEqual(['term:mux:e:@2', 'term:mux:e:@1']);
    expect(JSON.parse(localStorage.getItem(tabsStorageKey('p1'))!).order[0]).toBe('term:mux:e:@2');
    expect(localStorage.getItem(tabsStorageKey('p2'))).toBeNull();
  });

  it('shows only the project own tabs on a project switch', () => {
    agent('a1', 'A');
    h.lists.p2 = { backend: 'x', ids: ['@9'], authoritative: true, names: {} };
    const { result, rerender } = renderHook(({ p }) => useUnifiedStrip(p), { initialProps: { p: 'p1' } });
    expect(result.current.tabs).toHaveLength(3);
    rerender({ p: 'p2' });
    expect(result.current.tabs.map((t) => t.id)).toEqual(['term:mux:e:@9']);
  });
});

describe('useUnifiedStrip persistence and truth', () => {
  const T1 = 'term:mux:e:@1';
  const T2 = 'term:mux:e:@2';
  const stored = () => JSON.parse(localStorage.getItem(tabsStorageKey('p1'))!) as { order: string[]; active: string | null };

  it('does not overwrite a stored interleaved order on a cold start; sources arriving later settle it', () => {
    const order = [T1, 'agent:a1', T2];
    localStorage.setItem(tabsStorageKey('p1'), JSON.stringify({ order, active: null }));
    h.lists.p1 = { backend: 'x', ids: [], authoritative: false, names: {} };
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(stored().order).toEqual(order);
    // The terminal list arrives (authoritative) before the agent registry restores.
    h.lists.p1 = { backend: 'x', ids: ['@1', '@2'], authoritative: true, names: {} };
    act(() => h.listeners.forEach((l) => l()));
    expect(stored().order).toEqual(order);
    act(() => {
      agent('a1', 'A');
      useHarnessStore.getState().restore('p1', []);
    });
    expect(result.current.tabs.map((t) => t.id)).toEqual(order);
    expect(stored().order).toEqual(order);
  });

  it('agent list loaded first, terminal list unsynced: the saved interleaved order is untouched; terminals arriving restore it', () => {
    const order = [T1, 'agent:a1', T2];
    localStorage.setItem(tabsStorageKey('p1'), JSON.stringify({ order, active: null }));
    h.lists.p1 = { backend: 'x', ids: [], authoritative: false, names: {} };
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    act(() => {
      agent('a1', 'A');
      useHarnessStore.getState().restore('p1', []);
    });
    expect(stored().order).toEqual(order);
    expect(result.current.tabs.map((t) => t.id)).toEqual(['agent:a1']);
    h.lists.p1 = { backend: 'x', ids: ['@1', '@2'], authoritative: true, names: {} };
    act(() => h.listeners.forEach((l) => l()));
    expect(result.current.tabs.map((t) => t.id)).toEqual(order);
    expect(stored().order).toEqual(order);
  });

  it('a failed agent registry read does not keep stale terminal epochs in the saved order forever', () => {
    const stale = 'term:mux:old:@1';
    localStorage.setItem(tabsStorageKey('p1'), JSON.stringify({ order: [stale, 'agent:a1', T1], active: null }));
    renderHook(() => useUnifiedStrip('p1')); // the agent slice never loads
    expect(stored().order).toEqual(['agent:a1', T1, T2]); // stale epoch dropped, unknown agent kept
  });

  it("keeps a saved tab of an older build's backend (term:control, term:session) until the mux list is authoritative, then drops it (T-P5)", () => {
    agent('a1', 'A');
    useHarnessStore.getState().restore('p1', []);
    const order = ['term:control:7:@3', 'agent:a1', 'term:session::t1'];
    localStorage.setItem(tabsStorageKey('p1'), JSON.stringify({ order, active: 'term:control:7:@3' }));
    h.lists.p1 = { backend: 'x', ids: [], authoritative: false, names: {} };
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(stored().order).toEqual(order);
    h.lists.p1 = { backend: 'x', ids: ['w1'], authoritative: true, names: {} };
    act(() => h.listeners.forEach((l) => l()));
    expect(stored().order).toEqual(['agent:a1', 'term:mux:e:w1']);
    expect(result.current.tabs.map((t) => t.id)).toEqual(['agent:a1', 'term:mux:e:w1']);
    expect(stored().active).not.toBe('term:control:7:@3');
  });

  it('keeps saved agent ids until the registry has been read, then prunes the gone ones', () => {
    localStorage.setItem(tabsStorageKey('p1'), JSON.stringify({ order: [T1, 'agent:a1', T2], active: null }));
    renderHook(() => useUnifiedStrip('p1'));
    expect(stored().order).toEqual([T1, 'agent:a1', T2]); // connected, terminals loaded, agents not
    act(() => useHarnessStore.getState().restore('p1', []));
    expect(stored().order).toEqual([T1, T2]);
  });

  it('a recorded agent tab keeps its slot and name through a listing that lacks it; it goes only when its record does', () => {
    localStorage.setItem(tabsStorageKey('p1'), JSON.stringify({ order: [T1, 'agent:a1', T2], active: null }));
    act(() => useTerminalTabLabelsStore.getState().rename('p1', 'agent:a1', 'Named'));
    act(() => useAgentWindowsStore.getState().set('p1', new Set(['a1'])));
    renderHook(() => useUnifiedStrip('p1'));
    // An authoritative listing (empty, as after a failed restart) does not prove a recorded tab gone.
    act(() => useHarnessStore.getState().restore('p1', []));
    expect(stored().order).toEqual([T1, 'agent:a1', T2]);
    expect(JSON.parse(localStorage.getItem('agent-cockpit:tab-labels:p1') ?? '{}')['agent:a1']).toBe('Named');
    // Its close removed the record: now the listing decides, as before step 4.
    act(() => useAgentWindowsStore.getState().set('p1', new Set()));
    expect(stored().order).toEqual([T1, T2]);
    expect(JSON.parse(localStorage.getItem('agent-cockpit:tab-labels:p1') ?? '{}')['agent:a1']).toBeUndefined();
  });

  it('follows the backend active terminal tab and persists it; a saved agent still wins', () => {
    agent('a1', 'A');
    useHarnessStore.getState().restore('p1', []);
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.activeId).toBe(T1);
    h.lists.p1!.activeId = '@2'; // cycled by a shortcut, not through the strip
    act(() => h.listeners.forEach((l) => l()));
    expect(result.current.activeId).toBe(T2);
    expect(stored().active).toBe(T2);
    act(() => result.current.select('agent:a1'));
    expect(result.current.activeId).toBe('agent:a1');
    h.lists.p1!.activeId = '@1';
    act(() => h.listeners.forEach((l) => l()));
    expect(result.current.activeId).toBe('agent:a1');
    expect(stored().active).toBe('agent:a1');
  });

  describe('optimistic active tab', () => {
    it('select wins over a lagging backend: no bounce, no write-back, cleared once the backend reports it', () => {
      const { result } = renderHook(() => useUnifiedStrip('p1'));
      expect(result.current.activeId).toBe(T1);
      act(() => result.current.select(T2));
      expect(result.current.activeId).toBe(T2);
      act(() => h.listeners.forEach((l) => l())); // backend still reports @1
      expect(result.current.activeId).toBe(T2);
      expect(stored().active).toBe(T2);
      h.lists.p1!.activeId = '@2';
      act(() => h.listeners.forEach((l) => l()));
      expect(result.current.activeId).toBe(T2);
      h.lists.p1!.activeId = '@1'; // a later shortcut move is followed again (pending was cleared)
      act(() => h.listeners.forEach((l) => l()));
      expect(result.current.activeId).toBe(T1);
    });

    it('expires after about a second when the backend never follows', () => {
      vi.useFakeTimers();
      try {
        const { result } = renderHook(() => useUnifiedStrip('p1'));
        act(() => result.current.select(T2));
        expect(result.current.activeId).toBe(T2);
        act(() => void vi.advanceTimersByTime(1100));
        expect(result.current.activeId).toBe(T1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a failed select drops the optimistic tab', async () => {
      const { result } = renderHook(() => useUnifiedStrip('p1'));
      h.sources.at(-1)!.select!.mockRejectedValueOnce(new Error('x'));
      await act(async () => result.current.select(T2));
      expect(result.current.activeId).toBe(T1);
    });

    it('closing the active tab keeps the neighbour as the active tab while the backend lags', async () => {
      const { result } = renderHook(() => useUnifiedStrip('p1'));
      await act(async () => void (await result.current.close(T1)));
      expect(result.current.activeId).toBe(T2);
      expect(stored().active).toBe(T2);
    });
  });

  describe('close and project-switch of the optimistic tab', () => {
    const T = (n: number) => `term:mux:e:@${n}`;
    beforeEach(() => {
      h.lists.p1 = { backend: 'x', ids: ['@1', '@2', '@3'], authoritative: true, names: {}, activeId: '@1' };
    });

    it('closing the active tab selects the neighbour explicitly, so it is what the backend then reports', async () => {
      vi.useFakeTimers();
      try {
        const { result } = renderHook(() => useUnifiedStrip('p1'));
        act(() => result.current.select(T(2)));
        h.lists.p1!.activeId = '@2';
        act(() => h.listeners.forEach((l) => l()));
        const src = h.sources.at(-1)!;
        // The backend closes the tab and falls back to its own pick (last-used: @1) ...
        src.close!.mockImplementation(async () => {
          h.lists.p1!.ids = ['@1', '@3'];
          h.lists.p1!.activeId = '@1';
          h.listeners.forEach((l) => l());
        });
        // ... unless it is told which tab to show.
        src.select!.mockImplementation(async (id: string) => {
          h.lists.p1!.activeId = id;
          h.listeners.forEach((l) => l());
        });
        await act(async () => void (await result.current.close(T(2))));
        expect(src.select).toHaveBeenLastCalledWith('@3');
        act(() => void vi.advanceTimersByTime(1100)); // the optimistic tab has expired
        expect(result.current.activeId).toBe(T(3));
        expect(stored().active).toBe(T(3));
      } finally {
        vi.useRealTimers();
      }
    });

    it('an optimistic tab never leaks into the first render of another project', () => {
      h.lists.p2 = { backend: 'x', ids: ['@1', '@2', '@3'], authoritative: true, names: {}, activeId: '@1' };
      const seen: Array<[string, string | null]> = [];
      const { result, rerender } = renderHook(
        ({ p }) => {
          const r = useUnifiedStrip(p);
          seen.push([p, r.activeId]);
          return r;
        },
        { initialProps: { p: 'p1' } },
      );
      act(() => result.current.select(T(3))); // pending T3 in p1
      seen.length = 0;
      rerender({ p: 'p2' });
      expect(seen.filter(([p]) => p === 'p2').map(([, id]) => id)).not.toContain(T(3));
    });
  });

  it('a close that resolves after a project switch does not select or stamp a tab in the other project', async () => {
    h.lists.p1 = { backend: 'x', ids: ['@1', '@2'], authoritative: true, names: {}, activeId: '@1' };
    h.lists.p2 = { backend: 'x', ids: ['@1', '@2'], authoritative: true, names: {}, activeId: '@1' };
    const { result, rerender } = renderHook(({ p }) => useUnifiedStrip(p), { initialProps: { p: 'p1' } });
    const src = h.sources.at(-1)!;
    let resolve!: () => void;
    src.close!.mockReturnValueOnce(new Promise<void>((r) => (resolve = r)));
    let done!: Promise<boolean>;
    act(() => {
      done = result.current.close('term:mux:e:@1');
    });
    rerender({ p: 'p2' });
    src.select!.mockClear();
    await act(async () => {
      resolve();
      await done;
    });
    expect(src.select).not.toHaveBeenCalled();
    expect(result.current.activeId).toBe('term:mux:e:@1'); // p2's own backend-active tab
  });

  it('a create that resolves after a project switch does not activate a tab in the other project', async () => {
    h.lists.p2 = { backend: 'x', ids: ['@9', '@10'], authoritative: true, names: {}, activeId: '@10' };
    const { result, rerender } = renderHook(({ p }) => useUnifiedStrip(p), { initialProps: { p: 'p1' } });
    const setActive = vi.spyOn(useWorkspaceTabsStore.getState(), 'setActive');
    let resolve!: (v: string | null) => void;
    h.sources.at(-1)!.create!.mockReturnValueOnce(new Promise<string | null>((r) => (resolve = r)));
    let done!: Promise<void>;
    act(() => {
      done = result.current.create('terminal');
    });
    rerender({ p: 'p2' });
    await act(async () => {
      resolve(null);
      await done;
    });
    // The stale create must not pick p2's first not-yet-known tab; only p2's own backend-active tab is saved.
    expect(setActive.mock.calls.filter((c) => c[0] === 'p2').map((c) => c[1])).not.toContain('term:mux:e:@9');
    setActive.mockRestore();
  });

  it('create returns the id of the tab it reserved, even before it is listed and after a project switch (so it can still be ended)', async () => {
    h.lists.p2 = { backend: 'x', ids: ['@9'], authoritative: true, names: {} };
    const { result, rerender } = renderHook(({ p }) => useUnifiedStrip(p), { initialProps: { p: 'p1' } });
    // Not listed yet when create returns.
    h.sources.at(-1)!.create!.mockResolvedValueOnce('@7');
    let id: string | null = null;
    await act(async () => {
      id = await result.current.create('terminal', { harness: { harness: 'claude', cwd: '/r', resume: 'x' } });
    });
    expect(id).toBe('term:mux:e:@7');
    // The project switches while the window is being created: the tab is not activated here, but its id is returned.
    let resolve!: (v: string | null) => void;
    h.sources.at(-1)!.create!.mockReturnValueOnce(new Promise<string | null>((r) => (resolve = r)));
    let pending!: Promise<string | null>;
    act(() => {
      pending = result.current.create('terminal', { harness: { harness: 'claude', cwd: '/r', resume: 'x' } });
    });
    rerender({ p: 'p2' });
    await act(async () => {
      resolve('@8');
      id = await pending;
    });
    expect(id).toBe('term:mux:e:@8');
  });

  it('health reads the source by the key a tab id ends with, listed or not', () => {
    const seen: string[] = [];
    h.health = (k) => (seen.push(k), { state: 'failed', detail: 'boom' });
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.health('term:mux:e:@1')).toEqual({ state: 'failed', detail: 'boom' });
    expect(result.current.health('term:mux:e:@77')).toEqual({ state: 'failed', detail: 'boom' });
    expect(seen).toEqual(['@1', '@77']);
    expect(result.current.health('agent:a1')).toBeNull();
  });

  it('drops names of terminal tabs that are gone, only from an authoritative list', async () => {
    const { useTerminalTabLabelsStore } = await import('./terminalTabLabelsStore');
    h.lists.p1 = { backend: 'x', ids: ['w1'], authoritative: false, names: {} };
    useTerminalTabLabelsStore.getState().rename('p1', 'term:mux:e:gone', 'old');
    renderHook(() => useUnifiedStrip('p1'));
    expect(useTerminalTabLabelsStore.getState().byProject.p1?.['term:mux:e:gone']).toBe('old');
    h.lists.p1!.authoritative = true;
    act(() => h.listeners.forEach((l) => l()));
    expect(useTerminalTabLabelsStore.getState().byProject.p1?.['term:mux:e:gone']).toBeUndefined();
  });

  it('a daemon restart (same windows, new epoch) keeps each terminal tab\'s slot, name and the active tab (MAP15)', () => {
    localStorage.setItem(
      tabsStorageKey('p1'),
      JSON.stringify({ order: ['term:mux:old:w2', 'agent:a1', 'term:mux:old:w1'], active: 'term:mux:old:w2' }),
    );
    agent('a1', 'reviewer');
    useHarnessStore.setState((s) => ({ byProject: { ...s.byProject, p1: { ...s.byProject.p1!, loaded: true } } }));
    useTerminalTabLabelsStore.getState().rename('p1', 'term:mux:old:w2', 'build');
    h.lists.p1 = {
      backend: 'x',
      ids: ['w1', 'w2'],
      authoritative: true,
      names: {},
      activeId: 'w1',
      rebase: { 'term:mux:old:w1': 'term:mux:e:w1', 'term:mux:old:w2': 'term:mux:e:w2' },
    };
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.tabs.map((t) => t.id)).toEqual(['term:mux:e:w2', 'agent:a1', 'term:mux:e:w1']);
    const labels = useTerminalTabLabelsStore.getState().byProject.p1 ?? {};
    expect(labels['term:mux:e:w2']).toBe('build');
    expect(labels['term:mux:old:w2']).toBeUndefined();
    const saved = JSON.parse(localStorage.getItem(tabsStorageKey('p1'))!) as { order: string[]; active: string | null };
    expect(saved.order).toEqual(['term:mux:e:w2', 'agent:a1', 'term:mux:e:w1']);
    expect(saved.active).not.toBe('term:mux:old:w2');
  });

  it('only activates a created terminal within the timer window', async () => {
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() => useUnifiedStrip('p1'));
      await act(async () => {
        await result.current.create('terminal');
      });
      vi.advanceTimersByTime(6000);
      h.lists.p1!.ids = ['@1', '@2', '@3'];
      act(() => h.listeners.forEach((l) => l()));
      expect(stored().active).not.toBe('term:mux:e:@3');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('UnifiedTabStrip', () => {
  const tabs = [
    { key: { kind: 'terminal', backend: 'mux', epoch: 'e', id: 'w1' }, id: 't1', label: 'web', type: 'terminal' },
    { key: { kind: 'agent', id: 'a1' }, id: 'agent:a1', label: 'Fix', type: 'agent' },
  ] as never[];
  const setup = () => {
    const p = { onSelect: vi.fn(), onClose: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onCreate: vi.fn() };
    render(<UnifiedTabStrip tabs={tabs} activeId="t1" projectId="p1" {...p} />);
    return p;
  };

  it('marks type and active tab; select and close call back', () => {
    const p = setup();
    const els = screen.getAllByRole('tab');
    expect(els.map((e) => e.getAttribute('data-tab-type'))).toEqual(['terminal', 'agent']);
    expect(els[0]!.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(els[1]!);
    expect(p.onSelect).toHaveBeenCalledWith('agent:a1');
    fireEvent.click(screen.getByLabelText('Close tab Fix'));
    expect(p.onClose).toHaveBeenCalledWith('agent:a1');
  });

  it('commits rename on Enter and cancels on Escape', () => {
    const p = setup();
    fireEvent.doubleClick(screen.getAllByRole('tab')[0]!);
    fireEvent.change(screen.getByLabelText('Rename web'), { target: { value: 'api' } });
    fireEvent.keyDown(screen.getByLabelText('Rename web'), { key: 'Enter' });
    expect(p.onRename).toHaveBeenCalledWith('t1', 'api');
    fireEvent.doubleClick(screen.getAllByRole('tab')[0]!);
    fireEvent.change(screen.getByLabelText('Rename web'), { target: { value: 'zzz' } });
    fireEvent.keyDown(screen.getByLabelText('Rename web'), { key: 'Escape' });
    expect(p.onRename).toHaveBeenCalledTimes(1);
  });

  it('drag-drops a tab onto another to move it', () => {
    const p = setup();
    const els = screen.getAllByRole('tab');
    fireEvent.dragStart(els[1]!);
    fireEvent.dragOver(els[0]!);
    fireEvent.drop(els[0]!);
    expect(p.onMove).toHaveBeenCalledWith('agent:a1', 0);
  });
});

describe('useUnifiedStrip with agent panes on the cockpit mux', () => {
  const pane = (paneId: string, key: string, kind: 'terminal' | 'agent') =>
    muxPane({ sessionId: `ps-${paneId}`, paneId, key, kind, hostRef: kind === 'agent' ? 'h/x' : null });
  const topology = (epoch: string) =>
    muxSnapshot({
      epoch,
      sessions: [
        muxSession({
          windows: [
            muxWindow({ windowId: 'w1', activePaneId: 'pt', panes: [pane('pt', 'kt', 'terminal'), pane('pa1', 'agent:a1', 'agent')] }),
            muxWindow({ windowId: 'w2', panes: [pane('pa2', 'agent:a2', 'agent')] }),
          ],
        }),
      ],
    });
  const report = (supported: boolean, ended: string[] = []) => ({
    projectId: 'p1',
    supported,
    canCreate: supported,
    created: [],
    panes: supported
      ? ['a1', 'a2'].map((id) => ({ agentId: id, key: `agent:${id}`, state: ended.includes(id) ? ('ended' as const) : ('live' as const), paneId: id === 'a1' ? 'pa1' : 'pa2', sessionId: 's', windowId: id === 'a1' ? 'w1' : 'w2', logicalSessionId: 's1' }))
      : [],
  });

  beforeEach(() => {
    h.lists = { p1: { backend: 'x', ids: ['w1'], authoritative: true, names: {} } };
    h.selectPane.mockReset().mockResolvedValue(topology('e1'));
    useAgentPanesStore.setState({ byProject: {}, pending: {} });
    useMuxTopologyStore.getState().resetAll();
    useTerminalTabLabelsStore.setState({ byProject: {} });
    useMuxTopologyStore.getState().commit('p1', topology('e1'));
    agent('a1', 'split agent');
    agent('a2', 'window agent');
  });

  it('an agent in a terminal window\'s split is marked inSplit (its body is that window\'s); an agent-only window is not', () => {
    useAgentPanesStore.getState().apply(report(true));
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.tabs.filter((t) => t.type === 'agent').map((t) => [t.id, t.inSplit ?? false])).toEqual([
      ['agent:a1', true],
      ['agent:a2', false],
    ]);
    expect(result.current.tabs.every((t) => t.type === 'terminal' || !t.id.includes('e1'))).toBe(true);
  });

  it('MAP7: supported:false is today\'s behaviour: nothing is in a split, nothing ended', () => {
    useAgentPanesStore.getState().apply(report(false));
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.tabs.some((t) => t.inSplit)).toBe(false);
    expect(result.current.placement.supported).toBe(false);
  });

  it('selecting an agent in a split shows its window and makes its pane the daemon\'s active pane', async () => {
    useAgentPanesStore.getState().apply(report(true));
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => {
      result.current.select('agent:a1');
    });
    expect(h.sources.at(-1)!.select).toHaveBeenCalledWith('w1');
    expect(h.selectPane).toHaveBeenCalledWith('p1', 's1', 'w1', 'pa1');
  });

  it('selecting an agent-only window\'s agent touches the daemon\'s selection not at all', async () => {
    useAgentPanesStore.getState().apply(report(true));
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => {
      result.current.select('agent:a2');
    });
    expect(h.selectPane).not.toHaveBeenCalled();
  });

  it('an ended pane reads ended in the strip', () => {
    useAgentPanesStore.getState().apply(report(true, ['a2']));
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.tabs.find((t) => t.id === 'agent:a2')!.attention).toBe('ended');
  });

  it('a session main is starting again reads restoring in the strip (from the per-host feed), and stops when it settled', () => {
    useAgentPanesStore.getState().apply(report(true));
    const status = (rev: number, restoring: boolean) => ({
      state: 'unknown' as const,
      pending: 0,
      title: null,
      rev,
      link: 'connecting' as const,
      ...(restoring ? { restoring: true as const } : {}),
    });
    useAttentionStore.getState().apply('p1', 'a1', status(1, true));
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.tabs.find((t) => t.id === 'agent:a1')).toMatchObject({ attention: 'unknown', restoring: true });
    act(() => void useAttentionStore.getState().apply('p1', 'a1', status(2, false)));
    expect(result.current.tabs.find((t) => t.id === 'agent:a1')!.restoring).toBeUndefined();
    useAttentionStore.getState().clearForDisconnect('p1');
  });

  it('MAP15: a daemon relaunch (new epoch) changes no agent tab key, name or relative order', () => {
    useAgentPanesStore.getState().apply(report(true));
    useTerminalTabLabelsStore.getState().rename('p1', 'agent:a1', 'mine');
    useWorkspaceTabsStore.getState().setOrder('p1', ['agent:a2', 'agent:a1']);
    const first = renderHook(() => useUnifiedStrip('p1'));
    const agentsOf = (r: typeof first) => r.result.current.tabs.filter((t) => t.type === 'agent').map((t) => [t.id, t.label]);
    const before = agentsOf(first);
    first.unmount();
    act(() => void useMuxTopologyStore.getState().commit('p1', { ...topology('e2'), revision: 1 }));
    const second = renderHook(() => useUnifiedStrip('p1'));
    expect(agentsOf(second)).toEqual(before);
    expect(before).toEqual([['agent:a2', 'window agent'], ['agent:a1', 'mine']]);
  });

  /** The topology with w1's (or w3's) active pane and the active window changed, at a newer revision. */
  const moved = (revision: number, activeWindowId: string, w1ActivePane: string, epoch = 'e1') => {
    const t = topology(epoch) as unknown as {
      revision: number;
      sessions: Array<{ activeWindowId: string; windowOrder: string[]; windows: Array<Record<string, unknown>> }>;
    };
    t.revision = revision;
    const s = t.sessions[0]!;
    s.activeWindowId = activeWindowId;
    (s.windows[0] as { activePaneId: string }).activePaneId = w1ActivePane;
    s.windowOrder.push('w3');
    s.windows.push({ windowId: 'w3', activePaneId: 'p3', zoomedPaneId: null, layout: null, panes: [muxPane('p3', 'k3', 'terminal')] });
    return t as never;
  };

  it('an in-split agent\'s highlight follows the topology: its pane active, then another window, then the window\'s terminal pane', () => {
    useAgentPanesStore.getState().apply(report(true));
    h.lists = { p1: { backend: 'x', ids: ['w1', 'w3'], authoritative: true, names: {}, activeId: 'w1' } };
    act(() => void useMuxTopologyStore.getState().commit('p1', moved(2, 'w1', 'pa1')));
    useWorkspaceTabsStore.getState().setActive('p1', 'agent:a1');
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.activeId).toBe('agent:a1');
    // The user moved to another window (a shortcut, a shell's select-window): the agent tab is no longer selected.
    h.lists.p1!.activeId = 'w3';
    act(() => {
      useMuxTopologyStore.getState().commit('p1', moved(3, 'w3', 'pa1'));
      h.listeners.forEach((l) => l());
    });
    expect(result.current.activeId).toBe('term:mux:e:w3');
    expect(useWorkspaceTabsStore.getState().byProject['p1']!.active).toBe('term:mux:e:w3');
    // Back in w1 with its terminal pane active: the window's terminal tab, not the agent.
    h.lists.p1!.activeId = 'w1';
    act(() => {
      useMuxTopologyStore.getState().commit('p1', moved(4, 'w1', 'pt'));
      h.listeners.forEach((l) => l());
    });
    expect(result.current.activeId).toBe('term:mux:e:w1');
    // A click on the agent's pane inside the split (the topology says so): the agent tab.
    act(() => void useMuxTopologyStore.getState().commit('p1', moved(5, 'w1', 'pa1')));
    expect(result.current.activeId).toBe('agent:a1');
  });

  it('an agent with its own body keeps today\'s rule: the saved agent wins over the backend\'s window', () => {
    useAgentPanesStore.getState().apply(report(true));
    h.lists = { p1: { backend: 'x', ids: ['w1', 'w3'], authoritative: true, names: {}, activeId: 'w3' } };
    act(() => void useMuxTopologyStore.getState().commit('p1', moved(2, 'w3', 'pt')));
    useWorkspaceTabsStore.getState().setActive('p1', 'agent:a2');
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.activeId).toBe('agent:a2');
  });

  it('MAP15 across a daemon restart and an app restart: an ended agent keeps its key, place and name while its pane report is pending', async () => {
    // Before: the strip order and the user's name for a2, saved by the previous run.
    useWorkspaceTabsStore.getState().setOrder('p1', ['term:mux:e:w1', 'agent:a2', 'agent:a1']);
    useTerminalTabLabelsStore.getState().rename('p1', 'agent:a2', 'my reviewer');
    // The app restarted and the helper lost a2: the registry lists a1 only, and is read BEFORE the pane report.
    useHarnessStore.setState({ byProject: {} });
    useAgentPanesStore.getState().setPending('p1', true);
    useHarnessStore.getState().restore('p1', [
      { agentId: 'a1', harness: 'claude', root: '/r', title: 'split agent', startedAt: null, sessionId: null },
    ]);
    // The daemon restarted too: a new topology epoch, the agent panes recovered under the same keys.
    act(() => void useMuxTopologyStore.getState().commit('p1', topology('e2')));
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => {});
    expect(useWorkspaceTabsStore.getState().byProject['p1']!.order).toContain('agent:a2');
    expect(useTerminalTabLabelsStore.getState().byProject['p1']?.['agent:a2'] ?? null).toBe('my reviewer');
    // The report arrives: a2's pane ended; its tab comes back at its old place, with its key and its name.
    await act(async () => {
      applyAgentPanesReport(report(true, ['a2']));
      useAgentPanesStore.getState().setPending('p1', false);
    });
    expect(result.current.tabs.map((t) => [t.id, t.label])).toEqual([
      ['term:mux:e:w1', 'T0'],
      ['agent:a2', 'my reviewer'],
      ['agent:a1', 'split agent'],
    ]);
  });

  it('a saved agent whose pane the topology still holds is not pruned even with no report pending', async () => {
    useWorkspaceTabsStore.getState().setOrder('p1', ['agent:a2', 'term:mux:e:w1']);
    useTerminalTabLabelsStore.getState().rename('p1', 'agent:a2', 'kept');
    useHarnessStore.setState({ byProject: {} });
    useHarnessStore.getState().restore('p1', []);
    renderHook(() => useUnifiedStrip('p1'));
    await act(async () => {});
    expect(useWorkspaceTabsStore.getState().byProject['p1']!.order).toContain('agent:a2');
    expect(useTerminalTabLabelsStore.getState().byProject['p1']?.['agent:a2'] ?? null).toBe('kept');
  });

  it('an agent closed in the app whose pane could not be destroyed yet: the report leaves it out and the strip settles', async () => {
    useWorkspaceTabsStore.getState().setOrder('p1', ['agent:a2', 'term:mux:e:w1', 'agent:a1']);
    useTerminalTabLabelsStore.getState().rename('p1', 'agent:a2', 'closed one');
    // a2 was closed: its tab is gone, its pane is still in the topology, main's report no longer lists it.
    useHarnessStore.setState({ byProject: {} });
    useHarnessStore.getState().restore('p1', [
      { agentId: 'a1', harness: 'claude', root: '/r', title: 'split agent', startedAt: null, sessionId: null },
    ]);
    const withoutA2 = report(true);
    withoutA2.panes = withoutA2.panes.filter((p) => p.agentId !== 'a2');
    useAgentPanesStore.getState().apply(withoutA2);
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => {});
    expect(result.current.placement.inSplit.has('a2')).toBe(false);
    expect(useWorkspaceTabsStore.getState().byProject['p1']!.order).not.toContain('agent:a2');
    expect(useTerminalTabLabelsStore.getState().byProject['p1']?.['agent:a2']).toBeUndefined();
  });
});
