// @vitest-environment jsdom
/**
 * The terminal workspace with a window on another host (step 4, P4.5): its own body (hidden unless shown), the
 * offline card while its host is not connected, "here" on that host, closing it while offline (forget, asked first),
 * and the New window dialog (⇧⌘O) and its routing.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import type { TerminalWindowInfo, WindowCreateResult } from '@shared/windows';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import { terminalScopeId } from '@shared/hostProject/scope';
import type { TerminalTabsSource, TerminalTab } from './terminalTabsSource';

const h = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  termCreate: vi.fn(),
  windowsCreate: vi.fn(),
  forget: vi.fn(),
  listTerminals: vi.fn(),
  scoped: [] as Array<{ scopeId: string; active: boolean }>,
  homeActive: [] as boolean[],
  ids: ['w1'] as string[],
  active: 'w1',
  typeAtPrompt: vi.fn(),
}));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  const useSessionStore = create(() => ({ statuses: { p1: { state: 'connected' } } as Record<string, { state: string }> }));
  const useProjectsStore = create(() => ({
    activeId: 'p1' as string | null,
    projects: [{ id: 'p1', connection: { kind: 'local', rootPath: '/repo' } }],
  }));
  return {
    agentCockpit: {
      provider: { listDir: vi.fn().mockResolvedValue([]) },
      agent: { close: vi.fn(), list: vi.fn(), availability: vi.fn().mockResolvedValue({}), listSessions: vi.fn().mockResolvedValue([]) },
      terminal: {
        harnessSupport: vi.fn().mockResolvedValue({ open: false, resume: false }),
        harnessInfo: vi.fn().mockResolvedValue(null),
        harnessResume: vi.fn(),
      },
      windows: { create: h.windowsCreate, forgetTerminal: h.forget },
    },
    useSessionStore,
    useProjectsStore,
  };
});

vi.mock('./terminalTabsSource', () => ({
  terminalTabsSource: (_b: string, projectId: string): TerminalTabsSource => ({
    backend: 'mux',
    projectId,
    authoritative: true,
    list() {
      const tabs: TerminalTab[] = h.ids.map((id) => ({
        key: { kind: 'terminal', backend: 'mux', epoch: 'e', id },
        id: `term:mux:e:${id}`,
        label: id === 'w1' ? 'web' : id,
        active: id === h.active,
      }));
      return { tabs, keys: tabs.map((t) => t.key), authoritative: true };
    },
    select: vi.fn().mockResolvedValue(undefined),
    create: h.termCreate,
    currentDirectory: vi.fn().mockResolvedValue(null),
    rename: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    tabIdFor: (keyId: string) => `term:mux:e:${keyId}`,
    health: () => ({ state: 'running' }),
    subscribe: (l) => {
      h.listeners.add(l);
      return () => h.listeners.delete(l);
    },
  }),
}));

vi.mock('../terminal/TerminalPanel', () => ({
  TerminalPanel: ({ active = true }: { active?: boolean }) => {
    h.homeActive.push(active);
    return <div data-testid="terminal-body" data-active={String(active)} />;
  },
  ScopedTerminalPanel: ({ scopeId, active }: { scopeId: string; active: boolean }) => {
    h.scoped.push({ scopeId, active });
    return <div data-testid="scoped-body" data-active={String(active)} />;
  },
}));
vi.mock('../agent/AgentLauncher', () => ({ AgentLauncher: () => null }));
vi.mock('./terminalInput', () => ({ typeAtPrompt: h.typeAtPrompt }));
vi.mock('../agent/PendingAgentBody', () => ({ PendingAgentBody: () => <div data-testid="pending-agent" /> }));

import { useSettingsStore } from '../settings';
import { useHarnessStore } from '../agent/harnessStore';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import { TerminalWorkspace } from './TerminalWorkspace';
import { closeUnifiedHarnessTerminal, createUnifiedTerminal } from './unifiedTabNav';
import { useHarnessTabsStore } from './harnessTabsStore';
import { localProject, seedProjects } from '../testing/locationFixtures';
import { useTerminalWindowsStore } from '../windows/terminalWindowsStore';
import { useScopeStatusStore } from '../windows/scopeStatusStore';
import { useHostsStore } from '../hosts/hostsStore';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { registerMuxTabActions } from '../terminal/muxTabActions';
import { handoffHost } from './handoff';
import { useProjectsStore } from '../providerClient';
import { FOCUS_TERMINAL_EVENT } from '../terminal/terminalRegistry';

const S2 = terminalScopeId('p1', 'h2', 'local') as string;
const HOST_TAB = 'term:host:h2:r1';
const rec = (over: Partial<TerminalWindowInfo> = {}): TerminalWindowInfo => ({
  id: 'r1',
  projectId: 'p1',
  kind: 'terminal',
  hostId: 'h2',
  directory: '/srv/app',
  backendRef: 'key-r1',
  title: null,
  scopeId: S2,
  ...over,
});
const scopeState = (state: 'connected' | 'disconnected' | 'connecting' | 'reconnecting' | 'failed'): void =>
  useScopeStatusStore.getState().apply({ scopeId: S2, projectId: 'p1', hostId: 'h2', status: { state, since: state, detail: state === 'disconnected' ? 'connection reset' : undefined } as never });
const topo = (windowId: string, active: string): MuxTopologySnapshot =>
  ({
    epoch: 'e',
    revision: 1,
    activeSessionId: 's',
    sessions: [
      {
        sessionId: 's',
        windowOrder: ['@9', windowId],
        activeWindowId: active,
        windows: [
          { windowId: '@9', panes: [{ paneId: '%9', key: 'other', kind: 'terminal' }], activePaneId: '%9', zoomedPaneId: null, layout: null },
          { windowId, panes: [{ paneId: '%1', key: 'key-r1', kind: 'terminal' }], activePaneId: '%1', zoomedPaneId: null, layout: null },
        ],
      },
    ],
  }) as unknown as MuxTopologySnapshot;

beforeEach(() => {
  cleanup();
  const store = new Map<string, string>();
  (globalThis as unknown as { localStorage: Storage }).localStorage = {
    getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
    setItem: (k: string, v: string) => void store.set(k, String(v)),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
  } as unknown as Storage;
  seedProjects([localProject('p1', '/repo')], 'p1');
  useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalBackend: 'cockpit-mux' } }));
  useWorkspaceTabsStore.setState({ byProject: {} });
  useHarnessStore.setState({ byProject: {} });
  useScopeStatusStore.setState({ byScope: {} });
  useMuxTopologyStore.getState().resetAll();
  useHostsStore.setState({ hosts: [{ hostId: 'h2', name: 'build-box', shortCode: 'bb', hue: 2, address: 'me@b:22', detail: null, since: null, state: 'disconnected' } as never] });
  useTerminalWindowsStore.setState({ byProject: { p1: [rec(), rec({ id: 'r2', backendRef: 'key-r2', title: 'logs' })] }, opened: {} });
  useWorkspaceTabsStore.getState().setActive('p1', HOST_TAB);
  h.scoped.length = 0;
  h.ids = ['w1'];
  h.active = 'w1';
  h.typeAtPrompt.mockReset().mockResolvedValue({ ok: true });
  h.homeActive.length = 0;
  h.termCreate.mockReset().mockResolvedValue(null);
  h.windowsCreate.mockReset();
  h.forget.mockReset().mockResolvedValue(undefined);
  h.listTerminals.mockReset().mockImplementation(async () => useTerminalWindowsStore.getState().byProject.p1 ?? []);
  (window as unknown as { api: unknown }).api = { windows: { listTerminals: h.listTerminals } };
});
afterEach(() => cleanup());

describe('a window on another host in the workspace', () => {
  it('offline: its tab is shown with the offline card over its body; the home body is hidden and keeps no keyboard', () => {
    render(<TerminalWorkspace />);
    expect(screen.getByTestId('terminal-body').parentElement!.className).toContain('hidden');
    expect(screen.getByTestId('terminal-body').getAttribute('data-active')).toBe('false');
    // One body for the attachment (two records, one scope), mounted but not taking the keyboard while offline.
    expect(screen.getAllByTestId('scoped-body')).toHaveLength(1);
    expect(h.scoped.at(-1)).toEqual({ scopeId: S2, active: false });
    const card = screen.getByRole('group', { name: 'build-box is offline' });
    expect(card).toHaveTextContent('The session keeps running on build-box');
    expect(card).toHaveTextContent('Also waiting on build-box: logs');
  });

  it('Reconnect attaches the host again (no window made) and says a refusal in the card', async () => {
    h.windowsCreate.mockResolvedValue({ ok: false, reason: 'host-not-connected', message: 'build-box could not be reached.' } satisfies WindowCreateResult);
    render(<TerminalWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('build-box could not be reached.'));
    expect(h.windowsCreate).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'h2', kind: 'terminal', directory: '/srv/app' });
  });

  it('connected: no card, its body takes the keyboard and shows the record’s daemon window', async () => {
    const select = vi.fn();
    const off = registerMuxTabActions(S2, { select, create: vi.fn(async () => null), close: vi.fn(async () => {}) });
    scopeState('connected');
    useMuxTopologyStore.getState().commit(S2, topo('@4', '@9'));
    render(<TerminalWorkspace />);
    expect(screen.queryByRole('group', { name: /offline/ })).toBeNull();
    expect(h.scoped.at(-1)).toEqual({ scopeId: S2, active: true });
    await waitFor(() => expect(select).toHaveBeenCalledWith('@4'));
    // Once the daemon shows it, nothing is selected again.
    select.mockClear();
    act(() => void useMuxTopologyStore.getState().commit(S2, { ...topo('@4', '@4'), revision: 2 }));
    expect(select).not.toHaveBeenCalled();
    off();
  });

  it('"here" on it: a terminal opens on that host in its directory; an agent is refused with the reason', async () => {
    const create = vi.fn(async () => 'key-new');
    const off = registerMuxTabActions(S2, { select: vi.fn(), create, close: vi.fn(async () => {}) });
    scopeState('connected');
    render(<TerminalWorkspace />);
    act(() => void createUnifiedTerminal('p1'));
    await waitFor(() => expect(create).toHaveBeenCalledWith('/srv/app'));
    expect(h.termCreate).not.toHaveBeenCalled();
    // New Claude session here (⇧⌘T): agents start at the home only in this build, never silently there instead.
    fireEvent.keyDown(screen.getByRole('tab', { name: /app/ }), { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true });
    expect(screen.getByRole('alert')).toHaveTextContent("Claude sessions start on this project's home host in this build, not on build-box.");
    expect(useHarnessStore.getState().byProject.p1?.tabs ?? []).toEqual([]);
    off();
  });

  it('"here" while its host is offline creates nothing and says so', () => {
    render(<TerminalWorkspace />);
    act(() => void createUnifiedTerminal('p1'));
    expect(screen.getByRole('alert')).toHaveTextContent('build-box is not connected. Reconnect it first.');
    expect(h.termCreate).not.toHaveBeenCalled();
  });

  it('closing it while offline asks, then only forgets the record', async () => {
    render(<TerminalWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Close tab app' }));
    expect(h.forget).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('may keep running on the host');
    fireEvent.click(screen.getByRole('button', { name: 'Close tab' }));
    await waitFor(() => expect(h.forget).toHaveBeenCalledWith('p1', 'r1'));
  });

  it.each(['connecting', 'reconnecting'] as const)('closing it while its host is %s is refused with the reason: no dialog, nothing forgotten', async (state) => {
    scopeState(state);
    render(<TerminalWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Close tab app' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(`Its host is ${state}. Try again once it is connected.`));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.forget).not.toHaveBeenCalled();
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe(HOST_TAB);
  });

  it('closing it while its host failed asks first, like disconnected', async () => {
    scopeState('failed');
    render(<TerminalWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Close tab app' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('may keep running on the host');
    expect(h.forget).not.toHaveBeenCalled();
  });

  it('closing it while connected ends the window through its body at once (no dialog)', async () => {
    const close = vi.fn(async () => {});
    const off = registerMuxTabActions(S2, { select: vi.fn(), create: vi.fn(async () => null), close });
    scopeState('connected');
    useMuxTopologyStore.getState().commit(S2, topo('@4', '@4'));
    render(<TerminalWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Close tab app' }));
    await waitFor(() => expect(close).toHaveBeenCalledWith('@4'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.forget).not.toHaveBeenCalled();
    off();
  });

  it('the ⌘W harness closer matches home tabs only, never a window on another host with that id', () => {
    render(<TerminalWorkspace />);
    // Set after mount: the workspace drops links of tabs that are not harness windows as it mounts.
    act(() => useHarnessTabsStore.setState({ byProject: { p1: { [HOST_TAB]: { harness: 'claude' } as never } } }));
    expect(closeUnifiedHarnessTerminal('p1', 'r1')).toBe(false);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    useHarnessTabsStore.setState({ byProject: {} });
  });

  it('⇧⌘O opens New window with that window’s host and directory', async () => {
    render(<TerminalWorkspace />);
    const tab = screen.getByRole('tab', { name: /app/ });
    tab.focus();
    fireEvent.keyDown(tab, { key: 'O', code: 'KeyO', ctrlKey: true, shiftKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'New window' });
    expect(dialog.querySelector('input')!.value).toBe('/srv/app');
  });

  it('New window: a home terminal opens in the directory main resolved; an off-home one opens its attachment', async () => {
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    render(<TerminalWorkspace />);
    const tab = screen.getByRole('tab', { name: /web/ });
    fireEvent.keyDown(tab, { key: 'O', code: 'KeyO', ctrlKey: true, shiftKey: true });
    await screen.findByRole('dialog', { name: 'New window' });
    h.windowsCreate.mockResolvedValueOnce({ ok: true, kind: 'terminal', hostId: 'local', scopeId: 'p1', directory: '/real/repo' });
    fireEvent.change(screen.getByLabelText('Directory'), { target: { value: '/repo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(h.termCreate).toHaveBeenCalled());
    expect(JSON.stringify(h.termCreate.mock.calls[0])).toContain('/real/repo');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New window' })).toBeNull());

    const S3 = terminalScopeId('p1', 'h3', 'local') as string;
    fireEvent.keyDown(tab, { key: 'O', code: 'KeyO', ctrlKey: true, shiftKey: true });
    await screen.findByRole('dialog', { name: 'New window' });
    h.windowsCreate.mockResolvedValueOnce({ ok: true, kind: 'terminal', hostId: 'h3', scopeId: S3, directory: '/w' });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(useTerminalWindowsStore.getState().opened.p1?.map((o) => o.scopeId)).toEqual([S3]));
  });

  it('New window: a refusal stays in the dialog; an agent needing approval opens its tab, which asks', async () => {
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    render(<TerminalWorkspace />);
    const tab = screen.getByRole('tab', { name: /web/ });
    fireEvent.keyDown(tab, { key: 'O', code: 'KeyO', ctrlKey: true, shiftKey: true });
    const dialog = await screen.findByRole('dialog', { name: 'New window' });
    h.windowsCreate.mockResolvedValueOnce({ ok: false, reason: 'directory-missing', message: 'There is no /nope on this computer.' });
    fireEvent.change(screen.getByLabelText('Directory'), { target: { value: '/nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(dialog.querySelector('[data-new-window-error]')).toHaveTextContent('There is no /nope'));
    expect(h.termCreate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('radio', { name: 'Claude' }));
    fireEvent.change(screen.getByLabelText('Directory'), { target: { value: '/repo/sub' } });
    h.windowsCreate.mockResolvedValueOnce({ ok: false, reason: 'agent-consent-required', message: 'Approve first.' });
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(useHarnessStore.getState().byProject.p1?.tabs.some((t) => t.pending && t.cwd === '/repo/sub')).toBe(true));
    expect(h.windowsCreate).toHaveBeenLastCalledWith({ projectId: 'p1', hostId: 'local', kind: 'agent', harness: 'claude', directory: '/repo/sub' });
  });

  it('hand-offs offer only home terminal tabs, and "type in a new terminal" waits for the new HOME tab', async () => {
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    scopeState('connected');
    render(<TerminalWorkspace />);
    const host = handoffHost('p1')!;
    expect(host.terminalTabs().map((t) => t.id)).toEqual(['term:mux:e:w1']);
    h.termCreate.mockImplementation(async () => {
      // The backend lists the new window a beat later.
      setTimeout(() => {
        h.ids = ['w1', 'w2'];
        h.active = 'w2';
        h.listeners.forEach((l) => l());
      }, 60);
      return null;
    });
    // Outside act: the strip must re-render while the hand-off waits for the new tab.
    const result = await host.typeInTerminal('new', 'ls', null);
    expect(result).toEqual({ ok: true });
    expect(h.typeAtPrompt).toHaveBeenCalledTimes(1);
    expect(h.typeAtPrompt.mock.calls[0]![1]).toEqual({ kind: 'terminal', backend: 'mux', epoch: 'e', id: 'w2' });
  });

  it('with a window on another host shown, a hand-off’s new terminal and new agent start in the HOME directory', async () => {
    scopeState('connected');
    render(<TerminalWorkspace />);
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe(HOST_TAB);
    const host = handoffHost('p1')!;
    h.termCreate.mockImplementation(async () => {
      setTimeout(() => {
        h.ids = ['w1', 'w2'];
        h.active = 'w2';
        h.listeners.forEach((l) => l());
      }, 30);
      return null;
    });
    await host.typeInTerminal('new', 'ls', null);
    // '/srv/app' is the other host's path: never where a home terminal starts.
    expect(h.termCreate).toHaveBeenCalledWith('/repo');
    act(() => useWorkspaceTabsStore.getState().setActive('p1', HOST_TAB));
    await host.attachToAgent({ newHarness: 'claude' } as never, 'hello' as never);
    expect((useHarnessStore.getState().byProject.p1?.tabs ?? []).map((t) => (t as { cwd?: string }).cwd)).toEqual(['/repo']);
  });

  it('a hidden attachment body is hidden; under tmux no attachment body mounts; no scope id reaches the DOM', () => {
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    const { container, unmount } = render(<TerminalWorkspace />);
    expect(screen.getByTestId('scoped-body').parentElement!.className).toContain('hidden');
    expect(screen.getByTestId('terminal-body').parentElement!.className).not.toContain('hidden');
    for (const el of container.ownerDocument.querySelectorAll('*')) {
      for (const attr of el.attributes) expect(attr.value.includes('\0')).toBe(false);
    }
    expect(container.ownerDocument.body.innerHTML.includes('\0')).toBe(false);
    unmount();
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalBackend: 'control-mode' } }));
    render(<TerminalWorkspace />);
    expect(screen.queryByTestId('scoped-body')).toBeNull();
  });

  it('a home create awaited while the user shows a window on another host still focuses the new home tab', async () => {
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    let resolve!: (id: string) => void;
    h.termCreate.mockImplementation(() => new Promise<string>((r) => (resolve = r)));
    let focuses = 0;
    const onFocus = (): void => void (focuses += 1);
    window.addEventListener(FOCUS_TERMINAL_EVENT, onFocus);
    render(<TerminalWorkspace />);
    act(() => void createUnifiedTerminal('p1'));
    await waitFor(() => expect(h.termCreate).toHaveBeenCalled());
    // Meanwhile the user shows the window on the other host: it is not the create's tab.
    fireEvent.click(screen.getByRole('tab', { name: /app/ }));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe(HOST_TAB);
    focuses = 0;
    h.ids = ['w1', 'w2'];
    h.active = 'w2';
    await act(async () => {
      resolve('w2');
      for (const l of h.listeners) l();
    });
    await waitFor(() => expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe('term:mux:e:w2'));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(focuses).toBeGreaterThan(0);
    window.removeEventListener(FOCUS_TERMINAL_EVENT, onFocus);
  });

  it('a window opened on another host after a switch away selects nothing in the project now shown', async () => {
    let finish!: (key: string) => void;
    const create = vi.fn(() => new Promise<string>((r) => (finish = r)));
    const off = registerMuxTabActions(S2, { select: vi.fn(), create, close: vi.fn(async () => {}) });
    scopeState('connected');
    seedProjects([localProject('p1', '/repo'), localProject('p2', '/two')], 'p1');
    render(<TerminalWorkspace />);
    act(() => void createUnifiedTerminal('p1'));
    await waitFor(() => expect(create).toHaveBeenCalled());
    act(() => useProjectsStore.setState({ activeId: 'p2' }));
    useTerminalWindowsStore.getState().set('p1', [rec(), rec({ id: 'r9', backendRef: 'key-new' })]);
    await act(async () => {
      finish('key-new');
      await new Promise((r) => setTimeout(r, 150));
    });
    expect(useWorkspaceTabsStore.getState().byProject.p2?.active ?? '').not.toMatch(/^term:host:/);
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe(HOST_TAB);
    off();
  });
});
