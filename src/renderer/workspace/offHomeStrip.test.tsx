// @vitest-environment jsdom
/**
 * Windows on other hosts in the unified strip (step 4, P4.5): main's records are tabs of their own source (kept in
 * place while unread, dropped only once read), a host chip on every tab once the project spans two hosts, struck
 * through while the window's host is not connected, and their close, rename and "here" directory.
 */
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TerminalBackend } from '@shared/settings';
import type { TerminalWindowInfo } from '@shared/windows';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import { terminalScopeId } from '@shared/hostProject/scope';
import type { TerminalTabsSource, TerminalTab } from './terminalTabsSource';
import type { TerminalBackendId } from './workspaceTabsStore';

const h = vi.hoisted(() => ({
  ids: ['w1'] as string[],
  activeId: null as string | null,
  listeners: new Set<() => void>(),
  forget: vi.fn().mockResolvedValue(undefined),
  listTerminals: vi.fn(),
  topology: vi.fn(),
  create: vi.fn().mockResolvedValue(null),
  select: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  const useSessionStore = create(() => ({
    statuses: { p1: { state: 'connected' } } as Record<string, { state: string }>,
  }));
  return {
    agentCockpit: {
      agent: { close: vi.fn(), list: vi.fn() },
      windows: { forgetTerminal: h.forget },
      muxSessions: { topology: h.topology },
    },
    useSessionStore,
  };
});

vi.mock('./terminalTabsSource', () => ({
  terminalTabsSource: (backend: TerminalBackend, projectId: string): TerminalTabsSource => {
    const be: TerminalBackendId = backend === 'cockpit-mux' ? 'mux' : backend === 'control-mode' ? 'control' : 'session';
    return {
      backend: be,
      projectId,
      authoritative: true,
      list() {
        const tabs: TerminalTab[] = h.ids.map((id, i) => ({
          key: { kind: 'terminal' as const, backend: be, epoch: 'e', id },
          id: `term:${be}:e:${id}`,
          label: `T${i}`,
          active: h.activeId ? h.activeId === id : i === 0,
        }));
        return { tabs, keys: tabs.map((t) => t.key), authoritative: true };
      },
      select: h.select,
      create: h.create,
      rename: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      currentDirectory: vi.fn().mockResolvedValue(null),
      tabIdFor: (keyId: string) => `term:${be}:e:${keyId}`,
      health: () => ({ state: 'running' as const }),
      subscribe: (l) => {
        h.listeners.add(l);
        return () => h.listeners.delete(l);
      },
    };
  },
}));

import { useSettingsStore } from '../settings';
import { useSessionStore } from '../providerClient';
import { useHarnessStore } from '../agent/harnessStore';
import { useAgentWindowsStore } from '../agent/agentWindowsStore';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { MuxPanelCatchingUpError, registerMuxTabActions } from '../terminal/muxTabActions';
import { useTerminalTabLabelsStore } from './terminalTabLabelsStore';
import { localProject, seedProjects } from '../testing/locationFixtures';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import { useUnifiedStrip } from './useUnifiedStrip';
import { UnifiedTabStrip } from './UnifiedTabStrip';
import { useTerminalWindowsStore } from '../windows/terminalWindowsStore';
import { useScopeStatusStore } from '../windows/scopeStatusStore';
import { useHostsStore } from '../hosts/hostsStore';

const S2 = terminalScopeId('p1', 'h2', 'local') as string;
const HOST_TAB = 'term:host:h2:r1';
const rec = (id = 'r1', over: Partial<TerminalWindowInfo> = {}): TerminalWindowInfo => ({
  id,
  projectId: 'p1',
  kind: 'terminal',
  hostId: 'h2',
  directory: '/srv/app',
  backendRef: 'key-r1',
  title: null,
  scopeId: S2,
  ...over,
});
const setBackend = (b: TerminalBackend): void =>
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalBackend: b } }));
const scopeState = (state: 'connected' | 'disconnected' | 'connecting' | 'reconnecting' | 'failed'): void =>
  useScopeStatusStore.getState().apply({ scopeId: S2, projectId: 'p1', hostId: 'h2', status: { state, since: state } as never });

beforeEach(() => {
  cleanup();
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  } as unknown as Storage;
  useWorkspaceTabsStore.setState({ byProject: {} });
  useHarnessStore.setState({ byProject: {} });
  useAgentWindowsStore.setState({ byProject: {} });
  useTerminalWindowsStore.setState({ byProject: {}, opened: {} });
  useScopeStatusStore.setState({ byScope: {} });
  useMuxTopologyStore.getState().resetAll();
  useHostsStore.setState({ hosts: [] });
  h.ids = ['w1'];
  h.activeId = null;
  h.forget.mockReset().mockResolvedValue(undefined);
  h.topology.mockReset();
  h.create.mockReset().mockResolvedValue(null);
  h.select.mockReset().mockResolvedValue(undefined);
  useSessionStore.setState({ statuses: { p1: { state: 'connected' } } });
  (window as unknown as { api: unknown }).api = { windows: { listTerminals: h.listTerminals.mockResolvedValue([]) } };
  seedProjects([localProject('p1', '/p1')]);
  setBackend('cockpit-mux');
});

describe('off-home windows in the strip', () => {
  it('a one-host project looks as before: no host on any tab', () => {
    useTerminalWindowsStore.getState().set('p1', []);
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.tabs.map((t) => t.id)).toEqual(['term:mux:e:w1']);
    expect(result.current.tabs[0]!.host).toBeUndefined();
  });

  it('records are tabs after the home ones, each tab names its host; struck through until the attachment connects', () => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    const [home, away] = result.current.tabs;
    expect(away!.id).toBe(HOST_TAB);
    expect(away!.label).toBe('app');
    expect(away!.scopeId).toBe(S2);
    expect(away!.host).toEqual({ hostId: 'h2', state: null });
    expect(away!.offline).toBe(true);
    expect(home!.host).toEqual({ hostId: 'local', state: 'connected' });
    expect(home!.offline).toBeUndefined();
    act(() => scopeState('connecting'));
    expect(result.current.tabs[1]!.offline).toBeUndefined();
    act(() => scopeState('connected'));
    expect(result.current.tabs[1]!.host).toEqual({ hostId: 'h2', state: 'connected' });
    act(() => scopeState('disconnected'));
    expect(result.current.tabs[1]!.offline).toBe(true);
  });

  it('keeps a saved slot until the records are read, and under another backend; drops it only once read', () => {
    useWorkspaceTabsStore.getState().setOrder('p1', [HOST_TAB, 'term:mux:e:w1']);
    const { result, rerender } = renderHook(() => useUnifiedStrip('p1'));
    // Unread: the tab is not shown, but its slot is kept.
    expect(result.current.tabs.map((t) => t.id)).toEqual(['term:mux:e:w1']);
    expect(useWorkspaceTabsStore.getState().byProject.p1!.order).toContain(HOST_TAB);
    act(() => setBackend('session-per-tab'));
    act(() => useTerminalWindowsStore.getState().set('p1', []));
    rerender();
    expect(useWorkspaceTabsStore.getState().byProject.p1!.order).toContain(HOST_TAB);
    act(() => {
      useTerminalWindowsStore.getState().set('p1', [rec()]);
      setBackend('cockpit-mux');
    });
    expect(result.current.tabs.map((t) => t.id)).toEqual([HOST_TAB, 'term:mux:e:w1']);
    act(() => useTerminalWindowsStore.getState().set('p1', []));
    expect(useWorkspaceTabsStore.getState().byProject.p1!.order).not.toContain(HOST_TAB);
  });

  it('a saved off-home active tab stays active over the home backend’s current window', () => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    useWorkspaceTabsStore.getState().setActive('p1', HOST_TAB);
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.activeId).toBe(HOST_TAB);
    act(() => result.current.select('term:mux:e:w1'));
    expect(result.current.activeId).toBe('term:mux:e:w1');
  });

  it('with an off-home tab shown, a home launch (and a home create) defaults to the project’s own directory', async () => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    useWorkspaceTabsStore.getState().setActive('p1', HOST_TAB);
    const { result } = renderHook(() => useUnifiedStrip('p1', { defaultDirectory: '/p1' }));
    // '/srv/app' is a path on the other host: never a directory for something made at the home.
    await expect(result.current.launchDirectory()).resolves.toBe('/p1');
    await act(async () => void (await result.current.create('terminal')));
    expect(h.create).toHaveBeenCalledWith('/p1');
  });

  it('selecting an off-home tab never selects a window of the home backend', () => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    act(() => result.current.select(HOST_TAB));
    expect(result.current.activeId).toBe(HOST_TAB);
    expect(h.select).not.toHaveBeenCalled();
    act(() => result.current.select('term:mux:e:w1'));
    expect(h.select).toHaveBeenCalledWith('w1');
  });

  it.each(['connecting', 'reconnecting'] as const)('close while its host is %s is refused: nothing forgotten or destroyed', async (state) => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    h.listTerminals.mockResolvedValue([rec()]);
    useWorkspaceTabsStore.getState().setActive('p1', HOST_TAB);
    const close = vi.fn(async () => {});
    const off = registerMuxTabActions(S2, { select: vi.fn(), create: vi.fn(async () => null), close });
    scopeState(state);
    useMuxTopologyStore.getState().commit(S2, liveTopology());
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.tabs.find((t) => t.id === HOST_TAB)?.offline).toBeUndefined();
    await act(async () => {
      await expect(result.current.close(HOST_TAB)).rejects.toThrow(`Its host is ${state}. Try again once it is connected.`);
    });
    expect(h.forget).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(result.current.tabs.map((t) => t.id)).toContain(HOST_TAB);
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe(HOST_TAB);
    off();
  });

  it.each(['disconnected', 'failed'] as const)('close while its host is %s only forgets (the workspace asked first)', async (state) => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    const close = vi.fn(async () => {});
    const off = registerMuxTabActions(S2, { select: vi.fn(), create: vi.fn(async () => null), close });
    scopeState(state);
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    expect(result.current.tabs.find((t) => t.id === HOST_TAB)?.offline).toBe(true);
    await act(async () => expect(await result.current.close(HOST_TAB)).toBe(true));
    expect(h.forget).toHaveBeenCalledWith('p1', 'r1');
    expect(close).not.toHaveBeenCalled();
    off();
  });

  it('close, connected: while the body catches up with the daemon it waits (bounded), then the daemon ends it', async () => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    h.listTerminals.mockResolvedValue([rec()]);
    let tries = 0;
    const close = vi.fn(async () => {
      tries += 1;
      if (tries < 3) throw new MuxPanelCatchingUpError();
    });
    const off = registerMuxTabActions(S2, { select: vi.fn(), create: vi.fn(async () => null), close });
    scopeState('connected');
    h.topology.mockResolvedValue(liveTopology());
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => expect(await result.current.close(HOST_TAB)).toBe(true));
    expect(close).toHaveBeenCalledTimes(3);
    expect(h.forget).not.toHaveBeenCalled();
    // Another failure is not waited on.
    close.mockClear();
    close.mockRejectedValue(new Error('destroy failed'));
    await act(async () => {
      await expect(result.current.close(HOST_TAB)).rejects.toThrow('destroy failed');
    });
    expect(close).toHaveBeenCalledTimes(1);
    off();
  });

  it('close, connected: a body that never catches up fails after a bounded wait (nothing forgotten)', async () => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    const close = vi.fn(async () => {
      throw new MuxPanelCatchingUpError();
    });
    const off = registerMuxTabActions(S2, { select: vi.fn(), create: vi.fn(async () => null), close });
    scopeState('connected');
    h.topology.mockResolvedValue(liveTopology());
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => {
      await expect(result.current.close(HOST_TAB)).rejects.toBeInstanceOf(MuxPanelCatchingUpError);
    });
    expect(close).toHaveBeenCalledTimes(20);
    expect(h.forget).not.toHaveBeenCalled();
    off();
  });

  const liveTopology = (key = 'key-r1'): MuxTopologySnapshot =>
    ({
      epoch: 'e',
      revision: 1,
      sessions: [
        {
          sessionId: 's',
          windowOrder: ['@4'],
          activeWindowId: '@4',
          windows: [{ windowId: '@4', panes: [{ paneId: '%1', key, kind: 'terminal' }], activePaneId: '%1', zoomedPaneId: null, layout: null }],
        },
      ],
    }) as unknown as MuxTopologySnapshot;

  it('close: a live window is ended by its attachment’s body; an offline one is only forgotten', async () => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    // Main keeps the record until a close it confirms (this double never removes it).
    h.listTerminals.mockResolvedValue([rec()]);
    const close = vi.fn(async () => {});
    const off = registerMuxTabActions(S2, { select: vi.fn(), create: vi.fn(async () => null), close });
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    // Offline: forget the record, never a destroy.
    await act(async () => expect(await result.current.close(HOST_TAB)).toBe(true));
    expect(h.forget).toHaveBeenCalledWith('p1', 'r1');
    expect(close).not.toHaveBeenCalled();
    // Live and in the topology: the daemon ends it; nothing is forgotten.
    h.forget.mockClear();
    act(() => scopeState('connected'));
    useMuxTopologyStore.getState().commit(S2, liveTopology());
    await act(async () => expect(await result.current.close(HOST_TAB)).toBe(true));
    expect(close).toHaveBeenCalledWith('@4');
    expect(h.forget).not.toHaveBeenCalled();
    off();
  });

  it('close, connected: the panel lags but a fresh read lists it, so the daemon ends it (never forgotten while it runs)', async () => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    h.listTerminals.mockResolvedValue([rec()]);
    const close = vi.fn(async () => {});
    const off = registerMuxTabActions(S2, { select: vi.fn(), create: vi.fn(async () => null), close });
    scopeState('connected');
    h.topology.mockResolvedValue(liveTopology());
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => expect(await result.current.close(HOST_TAB)).toBe(true));
    expect(h.topology).toHaveBeenCalledWith(S2);
    expect(close).toHaveBeenCalledWith('@4');
    expect(h.forget).not.toHaveBeenCalled();
    off();
    // Listed but its body is not mounted: refused, still not forgotten.
    const { result: again } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => {
      await expect(again.current.close(HOST_TAB)).rejects.toThrow('not shown yet');
    });
    expect(h.forget).not.toHaveBeenCalled();
  });

  it('close, connected: a window the host no longer lists is forgotten (main decides)', async () => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    h.listTerminals.mockResolvedValue([]);
    scopeState('connected');
    h.topology.mockResolvedValue(liveTopology('another-pane'));
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => expect(await result.current.close(HOST_TAB)).toBe(true));
    expect(h.forget).toHaveBeenCalledWith('p1', 'r1');
    // An unreadable topology decides nothing.
    h.forget.mockClear();
    act(() => useTerminalWindowsStore.getState().set('p1', [rec()]));
    h.topology.mockRejectedValue(new Error('down'));
    await act(async () => {
      await expect(result.current.close(HOST_TAB)).rejects.toThrow('could not be read');
    });
    expect(h.forget).not.toHaveBeenCalled();
  });

  it('close: main’s typed refusal to forget keeps the tab and the active tab, and says why', async () => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    h.listTerminals.mockResolvedValue([rec()]);
    useWorkspaceTabsStore.getState().setActive('p1', HOST_TAB);
    h.forget.mockResolvedValue({ ok: false, reason: 'host-can-destroy' });
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => {
      await expect(result.current.close(HOST_TAB)).rejects.toThrow('still lists that window');
    });
    expect(result.current.tabs.map((t) => t.id)).toContain(HOST_TAB);
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe(HOST_TAB);
    h.forget.mockResolvedValue({ ok: false, reason: 'not-found' });
    await act(async () => {
      await expect(result.current.close(HOST_TAB)).rejects.toThrow('no longer recorded');
    });
    // `{ok: true}` (a newer main) is a success.
    h.forget.mockResolvedValue({ ok: true });
    await act(async () => expect(await result.current.close(HOST_TAB)).toBe(true));
  });

  it('a home create in a multi-host project activates the new HOME tab, never the window on another host', async () => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    const { result } = renderHook(() => useUnifiedStrip('p1', { defaultDirectory: '/p1' }));
    expect(result.current.activeId).toBe('term:mux:e:w1');
    await act(async () => {
      await result.current.create('terminal');
    });
    // The new home window has NOT been listed yet. Nothing may be activated meanwhile.
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('term:mux:e:w1');
    expect(result.current.activeId).toBe('term:mux:e:w1');
    act(() => {
      h.ids = ['w1', 'w2'];
      h.activeId = 'w2';
      h.listeners.forEach((l) => l());
    });
    expect(result.current.activeId).toBe('term:mux:e:w2');
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).toBe('term:mux:e:w2');
  });

  it('a create that names its key never matches a record with that id', async () => {
    // The record id equals the key the home create returns: only a home tab may match it.
    useTerminalWindowsStore.getState().set('p1', [rec('w2')]);
    h.create.mockResolvedValue('w2');
    const { result } = renderHook(() => useUnifiedStrip('p1', { defaultDirectory: '/p1' }));
    await act(async () => {
      await result.current.create('terminal');
    });
    expect(useWorkspaceTabsStore.getState().byProject.p1!.active).not.toBe('term:host:h2:w2');
  });

  it('home tabs go offline with the project in a multi-host project, off-home tabs with their attachment', () => {
    useSessionStore.setState({ statuses: { p1: { state: 'disconnected' } } });
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    scopeState('connected');
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    const [home, away] = result.current.tabs;
    expect(home!.offline).toBe(true);
    expect(home!.host).toEqual({ hostId: 'local', state: 'disconnected' });
    expect(away!.offline).toBeUndefined();
  });

  it('rename keeps the name app-side by the record’s tab id, and pruning keeps it', async () => {
    useTerminalWindowsStore.getState().set('p1', [rec()]);
    const { result } = renderHook(() => useUnifiedStrip('p1'));
    await act(async () => result.current.rename(HOST_TAB, 'api'));
    expect(result.current.tabs.find((t) => t.id === HOST_TAB)!.label).toBe('api');
    // A home backend listing prunes the home names, never an off-home one.
    act(() => {
      h.ids = ['w2'];
      h.listeners.forEach((l) => l());
    });
    expect(Object.keys(useTerminalTabLabelsStore.getState().byProject.p1 ?? {})).toContain(HOST_TAB);
  });

  it('the tab draws the host chip and a struck-through label, and says "offline" in its name', () => {
    useHostsStore.setState({
      hosts: [{ hostId: 'h2', name: 'build-box', shortCode: 'bb', hue: 2, address: 'me@b:22', detail: null, since: null } as never],
    });
    const tabs = [
      { key: { kind: 'terminal', backend: 'mux', epoch: 'e', id: 'w1' }, id: 'term:mux:e:w1', label: 'web', type: 'terminal', host: { hostId: 'local', state: 'connected' } },
      { key: { kind: 'terminal', backend: 'host', epoch: 'h2', id: 'r1' }, id: HOST_TAB, label: 'app', type: 'terminal', host: { hostId: 'h2', state: 'disconnected' }, offline: true },
    ] as never[];
    render(
      <UnifiedTabStrip tabs={tabs} activeId="term:mux:e:w1" projectId="p1" onSelect={vi.fn()} onClose={vi.fn()} onRename={vi.fn()} onMove={vi.fn()} onCreate={vi.fn()} />,
    );
    const [home, away] = screen.getAllByRole('tab');
    expect(home!.querySelector('[data-tab-offline]')).toBeNull();
    const label = away!.querySelector('[data-tab-offline]')!;
    expect(label.className).toContain('line-through');
    expect(away!.textContent).toContain('bb');
    expect(away!.querySelector('[role="img"]')!.getAttribute('aria-label')).toMatch(/build-box.*offline/);
    expect(home!.querySelector('[role="img"]')!.getAttribute('aria-label')).toMatch(/This computer.*connected/);
  });
});
