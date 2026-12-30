// @vitest-environment jsdom
/**
 * The terminal workspace with a window on another host: its own body (hidden unless shown), the
 * offline card while its host is not connected, "here" on that host (main creates the terminal), closing it while
 * offline (forget, asked first), and "New terminal in another folder…".
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  topology: vi.fn(),
  folderCheck: vi.fn(),
  consentCheck: vi.fn(),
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
      agent: { close: vi.fn(), list: vi.fn(), availability: vi.fn().mockResolvedValue({}), listSessions: vi.fn().mockResolvedValue([]), consentCheck: h.consentCheck },
      terminal: {
        harnessSupport: vi.fn().mockResolvedValue({ open: false, resume: false }),
        harnessInfo: vi.fn().mockResolvedValue(null),
        harnessResume: vi.fn(),
      },
      windows: { create: h.windowsCreate, forgetTerminal: h.forget },
      muxSessions: { topology: h.topology },
      folders: { check: h.folderCheck, recent: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue({ ok: true, folders: [], truncated: null }) },
    },
    useSessionStore,
    usePresenceStore: useSessionStore,
    useProjectsStore,
  };
});

vi.mock('./terminalTabsSource', () => ({
  terminalTabsSource: (projectId: string): TerminalTabsSource => ({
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
// The New agent dialog is its own test (AgentLauncher.test.tsx): here only whether it opens, and with what.
vi.mock('../agent/AgentLauncher', () => ({
  AgentLauncher: (p: {
    controlled?: { open: boolean };
    initialDirectory?: string | null;
    initialHost?: string | null;
    initialHarness?: string | null;
    tabFolder?: unknown;
    onWait?: (harness: string, hostId: string, cwd: string) => void;
    onOpenInTerminalOnHost?: (harness: string, hostId: string, cwd: string, sessionId: string | null, title: string) => Promise<void>;
  }) =>
    p.controlled?.open ? (
      <div
        data-testid="agent-dialog"
        data-dir={p.initialDirectory ?? ''}
        data-host={p.initialHost ?? ''}
        data-harness={p.initialHarness ?? ''}
        data-tab-folder={JSON.stringify(p.tabFolder ?? null)}
      >
        {/* What the dialog's Start does for a host that is not connected. */}
        <button onClick={() => p.onWait?.('codex', p.initialHost ?? '', p.initialDirectory ?? '')}>start-waiting</button>
        {/* What the dialog's Open in terminal does for another host. */}
        <button onClick={() => void p.onOpenInTerminalOnHost?.('claude', 'h2', '/srv/app', 's-1', 'Fix it')}>terminal-there</button>
      </div>
    ) : null,
}));
vi.mock('./terminalInput', () => ({ typeAtPrompt: h.typeAtPrompt }));
vi.mock('../agent/PendingAgentBody', () => ({ PendingAgentBody: () => <div data-testid="pending-agent" /> }));
// An agent tab's own pane is its own test (agentPanes.test.tsx): here only that the tab is in the strip.
vi.mock('../agent/AgentPane', () => ({ AgentPane: ({ agentId }: { agentId: string }) => <div data-testid={`agent-pane-${agentId}`} /> }));

import { useSettingsStore } from '../settings';
import { useHarnessStore } from '../agent/harnessStore';
import { useAgentWindowsStore } from '../agent/agentWindowsStore';
import { resetPendingAgentsForTest } from '../agent/pendingAgent';
import { useWorkspaceTabsStore } from './workspaceTabsStore';
import { TerminalWorkspace } from './TerminalWorkspace';
import { closeUnifiedHarnessTerminal, createUnifiedTerminal, requestUnifiedNewTab } from './unifiedTabNav';
import { useHarnessTabsStore } from './harnessTabsStore';
import { localProject, seedProjects } from '../testing/locationFixtures';
import { useTerminalWindowsStore } from '../windows/terminalWindowsStore';
import { useWaitingTabsStore } from '../windows/waitingTabsStore';
import { useActiveTabPlaceStore } from '../presence/activeTabPlaceStore';
import { applyScopeStatus } from '../windows/scopeStatusStore';
import { useHostsStore } from '../hosts/hostsStore';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { registerMuxTabActions } from '../terminal/muxTabActions';
import { handoffHost } from './handoff';
import { agentCockpit, usePresenceStore, useProjectsStore } from '../providerClient';
import { FOCUS_TERMINAL_EVENT } from '../terminal/terminalRegistry';
import { installFakeLocalStorage } from '../testing/fakeLocalStorage';
import { muxPane, muxSession, muxSnapshot, muxWindow } from '../testing/muxFixtures';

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
  applyScopeStatus({ scopeId: S2, projectId: 'p1', hostId: 'h2', status: { state, since: state, detail: state === 'disconnected' ? 'connection reset' : undefined } as never });
const topo = (windowId: string, active: string): MuxTopologySnapshot =>
  muxSnapshot({
    activeSessionId: 's',
    sessions: [
      muxSession({
        sessionId: 's',
        windowOrder: ['@9', windowId],
        activeWindowId: active,
        windows: [
          muxWindow({ windowId: '@9', panes: [muxPane({ sessionId: 's', paneId: '%9', key: 'other' })] }),
          muxWindow({ windowId, panes: [muxPane({ sessionId: 's', paneId: '%1', key: 'key-r1' })] }),
        ],
      }),
    ],
  });

beforeEach(() => {
  cleanup();
  installFakeLocalStorage();
  seedProjects([localProject('p1', '/repo')], 'p1');
  useWorkspaceTabsStore.setState({ byProject: {} });
  useHarnessStore.setState({ byProject: {} });
  useAgentWindowsStore.setState({ byProject: {}, locations: {}, facts: {} });
  resetPendingAgentsForTest();
  usePresenceStore.setState({ statuses: { p1: { state: 'connected' } } } as never);
  useWaitingTabsStore.setState({ byProject: {} });
  useActiveTabPlaceStore.setState({ byProject: {} });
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
  h.topology.mockReset().mockRejectedValue(new Error('no topology in this test'));
  h.folderCheck.mockReset().mockImplementation(async () => ({ ok: true, git: null }));
  h.consentCheck.mockReset().mockResolvedValue({ consented: false });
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
    // `connectOnly`: the attach a create does, and no terminal made.
    expect(h.windowsCreate).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'h2', kind: 'terminal', directory: '/srv/app', connectOnly: true });
  });

  it('the project folder’s presence down: the SAME card over its tab, and Reconnect is the same connect-only call, for that host', async () => {
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    usePresenceStore.setState({ statuses: { p1: { state: 'disconnected', since: 'x', detail: 'idle limit reached' } } } as never);
    scopeState('connected');
    h.windowsCreate.mockResolvedValue({ ok: false, reason: 'host-not-connected', message: 'The project could not be opened.' } satisfies WindowCreateResult);
    render(<TerminalWorkspace />);
    const card = document.querySelector('[data-offline-card]') as HTMLElement;
    expect(card.getAttribute('data-offline-card')).toBe('local');
    // Its own reason, never the other host's.
    expect(card).toHaveTextContent('idle limit reached');
    fireEvent.click(within(card).getByRole('button', { name: 'Reconnect' }));
    await waitFor(() => expect(within(card).getByRole('alert')).toHaveTextContent('The project could not be opened.'));
    expect(h.windowsCreate).toHaveBeenCalledTimes(1);
    expect(h.windowsCreate).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', kind: 'terminal', directory: '/repo', connectOnly: true });
    // The tab on the other host is on a connected presence: showing it shows no card.
    fireEvent.click(screen.getByRole('tab', { name: /shell/ }));
    await waitFor(() => expect(document.querySelector('[data-offline-card]')).toBeNull());
    expect(h.scoped.at(-1)).toEqual({ scopeId: S2, active: true });
  });

  it('the card goes by the SHOWN tab’s presence: another host down puts no card over a tab on the connected project folder’s host', () => {
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    scopeState('failed');
    render(<TerminalWorkspace />);
    expect(document.querySelector('[data-offline-card]')).toBeNull();
    expect(screen.getByTestId('terminal-body').getAttribute('data-active')).toBe('true');
  });

  it('publishes where the shown tab runs (its name, host and folder) under its own project, for the status bar', async () => {
    render(<TerminalWorkspace />);
    await waitFor(() => expect(useActiveTabPlaceStore.getState().byProject.p1).toEqual({ label: 'shell', hostId: 'h2', directory: '/srv/app' }));
    fireEvent.click(screen.getByRole('tab', { name: /web/ }));
    await waitFor(() => expect(useActiveTabPlaceStore.getState().byProject.p1).toMatchObject({ label: 'web', hostId: 'local' }));
    expect(Object.keys(useActiveTabPlaceStore.getState().byProject)).toEqual(['p1']);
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

  it('"here" on it: main is asked for a terminal on that host in its folder, and the answered window is shown', async () => {
    const made = rec({ id: 'r9', backendRef: 'key-new' });
    h.windowsCreate.mockImplementation(async () => {
      // Main recorded the window before it answered.
      useTerminalWindowsStore.getState().set('p1', [rec(), rec({ id: 'r2', backendRef: 'key-r2', title: 'logs' }), made]);
      return { ok: true, kind: 'terminal', hostId: 'h2', scopeId: S2, directory: '/srv/app', terminalId: 'key-new', window: made } satisfies WindowCreateResult;
    });
    scopeState('connected');
    render(<TerminalWorkspace />);
    act(() => void createUnifiedTerminal('p1'));
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'h2', kind: 'terminal', directory: '/srv/app' }));
    // Nothing is created by a panel: neither the home's nor the attachment's.
    expect(h.termCreate).not.toHaveBeenCalled();
    await waitFor(() => expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe('term:host:h2:r9'));
  });

  it('a refused create on it is said in the workspace, and the shown tab stays', async () => {
    h.windowsCreate.mockResolvedValue({ ok: false, reason: 'directory-missing', message: 'There is no folder /srv/app on build-box.' } satisfies WindowCreateResult);
    scopeState('connected');
    render(<TerminalWorkspace />);
    act(() => void createUnifiedTerminal('p1'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('There is no folder /srv/app on build-box.'));
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe(HOST_TAB);
  });

  it('New agent from it opens the dialog on that tab’s folder and host; a direct start there opens the agent’s tab on that host, asking for that host’s approval', async () => {
    h.consentCheck.mockResolvedValue({ consented: false });
    scopeState('connected');
    render(<TerminalWorkspace />);
    fireEvent.keyDown(screen.getByRole('tab', { name: /shell/ }), { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true });
    const dialog = await screen.findByTestId('agent-dialog');
    // The shown tab is on build-box in /srv/app: that is where a new agent is offered, never this computer's /srv/app.
    expect(dialog.getAttribute('data-dir')).toBe('/srv/app');
    expect(dialog.getAttribute('data-host')).toBe('h2');
    expect(JSON.parse(dialog.getAttribute('data-tab-folder')!)).toMatchObject({ hostId: 'h2', path: '/srv/app' });
    expect(useHarnessStore.getState().byProject.p1?.tabs ?? []).toEqual([]);
    // A start with no dialog ("new agent here") opens the agent's own tab ON THAT HOST and asks main with the host named.
    act(() => requestUnifiedNewTab('p1', 'claude'));
    await waitFor(() => expect(h.consentCheck).toHaveBeenCalledWith('claude', '/srv/app', 'p1', 'h2'));
    await waitFor(() => expect(useHarnessStore.getState().byProject.p1?.tabs[0]?.pending?.phase).toBe('asking'));
    expect(useHarnessStore.getState().byProject.p1?.tabs).toMatchObject([{ harness: 'claude', hostId: 'h2', cwd: '/srv/app' }]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('"here" while its host is offline is accepted: a tab that waits, with the same card, and the host is asked for (no terminal yet)', async () => {
    h.windowsCreate.mockResolvedValue({ ok: false, reason: 'host-not-connected', message: 'build-box could not be reached.' } satisfies WindowCreateResult);
    render(<TerminalWorkspace />);
    act(() => void createUnifiedTerminal('p1'));
    const [waiting] = useWaitingTabsStore.getState().byProject.p1 ?? [];
    expect(waiting).toMatchObject({ hostId: 'h2', directory: '/srv/app', phase: 'waiting' });
    // The tab is in the strip and shown; nothing refuses with "reconnect it first".
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe(waiting!.id);
    expect(screen.queryByText(/Reconnect it first/)).toBeNull();
    // The same card as every tab on that host, saying what it waits for.
    const card = screen.getByRole('group', { name: 'build-box is offline' });
    expect(card.querySelector('[data-offline-waiting]')).toHaveTextContent('A new terminal in /srv/app opens here when build-box is connected.');
    // Only the connect was asked: no terminal is made while the host is down.
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'h2', kind: 'terminal', directory: '/srv/app', connectOnly: true }));
    expect(h.windowsCreate).toHaveBeenCalledTimes(1);
    expect(h.termCreate).not.toHaveBeenCalled();
    // A host that could not be reached leaves the tab waiting.
    expect(useWaitingTabsStore.getState().byProject.p1?.[0]?.phase).toBe('waiting');
  });

  it('a waiting tab opens when ITS presence connects, never when another presence of the project does', async () => {
    const made = rec({ id: 'r9', backendRef: 'key-new' });
    h.windowsCreate.mockImplementation(async (req: { connectOnly?: boolean }) => {
      if (req.connectOnly) return { ok: false, reason: 'host-not-connected', message: 'down' } satisfies WindowCreateResult;
      useTerminalWindowsStore.getState().set('p1', [rec(), rec({ id: 'r2', backendRef: 'key-r2', title: 'logs' }), made]);
      return { ok: true, kind: 'terminal', hostId: 'h2', scopeId: S2, directory: '/srv/app', terminalId: 'key-new', window: made } satisfies WindowCreateResult;
    });
    render(<TerminalWorkspace />);
    act(() => void createUnifiedTerminal('p1'));
    const waitingId = useWaitingTabsStore.getState().byProject.p1![0]!.id;
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalledTimes(1));
    // The project folder's presence and a third host's change: this tab's host is still down.
    act(() => usePresenceStore.setState((st) => ({ statuses: { ...st.statuses, p1: { state: 'connected', since: 'again' } } }) as never));
    act(() => applyScopeStatus({ scopeId: 'p1\u0000h3', projectId: 'p1', hostId: 'h3', status: { state: 'connected', since: 'x' } as never }));
    await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
    expect(h.windowsCreate).toHaveBeenCalledTimes(1);
    expect(useWaitingTabsStore.getState().byProject.p1?.[0]?.phase).toBe('waiting');
    // Its own host connects (by any route): main is asked for the terminal, which takes the tab's place.
    act(() => scopeState('connected'));
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'h2', kind: 'terminal', directory: '/srv/app' }));
    await waitFor(() => expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe('term:host:h2:r9'));
    expect(useWaitingTabsStore.getState().byProject.p1).toBeUndefined();
    expect(useWorkspaceTabsStore.getState().byProject.p1?.order).not.toContain(waitingId);
    // Asked once: the tab is never opened twice.
    expect(h.windowsCreate.mock.calls.filter(([r]) => !(r as { connectOnly?: boolean }).connectOnly)).toHaveLength(1);
  });

  it('a waiting tab whose folder is missing on the host ends with the reason; closing it leaves nothing behind', async () => {
    h.windowsCreate.mockResolvedValue({ ok: false, reason: 'directory-missing', message: 'There is no folder /srv/app on build-box.' } satisfies WindowCreateResult);
    render(<TerminalWorkspace />);
    act(() => void createUnifiedTerminal('p1'));
    const waitingId = useWaitingTabsStore.getState().byProject.p1![0]!.id;
    // The host connected, the folder is not there: the connect's own refusal keeps the tab waiting.
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalledTimes(1));
    expect(useWaitingTabsStore.getState().byProject.p1?.[0]?.phase).toBe('waiting');
    act(() => scopeState('connected'));
    await waitFor(() => expect(useWaitingTabsStore.getState().byProject.p1?.[0]).toMatchObject({ phase: 'ended', message: 'There is no folder /srv/app on build-box.' }));
    const body = document.querySelector('[data-waiting-tab="ended"]')!;
    expect(body).toHaveTextContent('The terminal was not opened on build-box');
    expect(body).toHaveTextContent('There is no folder /srv/app on build-box.');
    // It stays where it is until the user closes it; no dialog (nothing runs on the host).
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe(waitingId);
    fireEvent.click(within(body as HTMLElement).getByRole('button', { name: 'Close tab' }));
    await waitFor(() => expect(useWaitingTabsStore.getState().byProject.p1).toBeUndefined());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.forget).not.toHaveBeenCalled();
  });

  it('closing it while offline asks, then only forgets the record', async () => {
    render(<TerminalWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Close tab shell' }));
    expect(h.forget).not.toHaveBeenCalled();
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('may keep running on the host');
    fireEvent.click(screen.getByRole('button', { name: 'Close tab' }));
    await waitFor(() => expect(h.forget).toHaveBeenCalledWith('p1', 'r1'));
  });

  it.each(['connecting', 'reconnecting'] as const)('closing it while its host is %s is refused with the reason: no dialog, nothing forgotten', async (state) => {
    scopeState(state);
    render(<TerminalWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Close tab shell' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(`Its host is ${state}. Try again once it is connected.`));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.forget).not.toHaveBeenCalled();
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe(HOST_TAB);
  });

  it('closing it while its host failed asks first, like disconnected', async () => {
    scopeState('failed');
    render(<TerminalWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Close tab shell' }));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('may keep running on the host');
    expect(h.forget).not.toHaveBeenCalled();
  });

  it('closing it while connected ends the window through its body at once (no dialog)', async () => {
    const close = vi.fn(async () => {});
    const off = registerMuxTabActions(S2, { select: vi.fn(), create: vi.fn(async () => null), close });
    scopeState('connected');
    useMuxTopologyStore.getState().commit(S2, topo('@4', '@4'));
    render(<TerminalWorkspace />);
    fireEvent.click(screen.getByRole('button', { name: 'Close tab shell' }));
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

  const openIn = async (): Promise<HTMLElement> => {
    fireEvent.pointerDown(screen.getByRole('button', { name: 'More ways to open a tab' }), { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New terminal in another folder…' }));
    return screen.findByRole('dialog', { name: 'New terminal' });
  };
  /** The home daemon lists a second window holding pane `key` (what main created). */
  const homeListsNew = (key: string): void => {
    h.ids = ['w1', 'w2'];
    h.active = 'w2';
    h.topology.mockResolvedValue(
      muxSnapshot({
        epoch: 'e',
        activeSessionId: 's',
        sessions: [
          muxSession({
            sessionId: 's',
            windows: [
              muxWindow({ windowId: 'w1', panes: [muxPane({ sessionId: 's', paneId: '%1', key: 'k1' })] }),
              muxWindow({ windowId: 'w2', panes: [muxPane({ sessionId: 's', paneId: '%2', key })] }),
            ],
          }),
        ],
      }),
    );
    h.listeners.forEach((l) => l());
  };

  it('"New terminal in another folder…" starts from that window’s host and folder, and opens there', async () => {
    scopeState('connected');
    render(<TerminalWorkspace />);
    const dialog = await openIn();
    expect(within(dialog).getByRole('combobox', { name: 'Folder' })).toHaveValue('/srv/app');
    // build-box is the chosen host: main checks the folder there, like on the project folder's host.
    expect(within(dialog).getByRole('combobox', { name: 'Host' })).toHaveTextContent('build-box');
    await waitFor(() => expect(dialog.querySelector('[data-folder-check]')).toHaveTextContent('Folder found'));
    expect(h.folderCheck).toHaveBeenLastCalledWith({ projectId: 'p1', hostId: 'h2', path: '/srv/app' });
    const made = rec({ id: 'r9', backendRef: 'key-new' });
    h.windowsCreate.mockResolvedValue({ ok: true, kind: 'terminal', hostId: 'h2', scopeId: S2, directory: '/srv/app', terminalId: 'key-new', window: made } satisfies WindowCreateResult);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'h2', kind: 'terminal', directory: '/srv/app' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New terminal' })).toBeNull());
  });

  it('"New terminal in another folder…" from a home tab: main creates it in the folder it resolved, and its tab is shown', async () => {
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    render(<TerminalWorkspace />);
    const dialog = await openIn();
    const field = within(dialog).getByRole('combobox', { name: 'Folder' });
    expect(field).toHaveValue('/repo');
    fireEvent.change(field, { target: { value: '/repo/sub' } });
    await waitFor(() => expect(dialog.querySelector('[data-folder-check]')).toHaveTextContent('Folder found'));
    expect(h.folderCheck).toHaveBeenLastCalledWith({ projectId: 'p1', hostId: 'local', path: '/repo/sub' });
    h.windowsCreate.mockImplementation(async () => {
      homeListsNew('key-sub');
      return { ok: true, kind: 'terminal', hostId: 'local', scopeId: 'p1', directory: '/real/repo/sub', terminalId: 'key-sub' } satisfies WindowCreateResult;
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', kind: 'terminal', directory: '/repo/sub' }));
    // No panel creates anything: the tab of the window main answered is the shown one.
    expect(h.termCreate).not.toHaveBeenCalled();
    await waitFor(() => expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe('term:mux:e:w2'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New terminal' })).toBeNull());
  });

  it('"New terminal in another folder…": a missing folder keeps Open disabled; main’s refusal of a create stays in the dialog', async () => {
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    render(<TerminalWorkspace />);
    const dialog = await openIn();
    const field = within(dialog).getByRole('combobox', { name: 'Folder' });
    h.folderCheck.mockResolvedValue({ ok: false, reason: 'missing', message: 'There is no folder /nope on This computer.' });
    fireEvent.change(field, { target: { value: '/nope' } });
    await waitFor(() => expect(dialog.querySelector('[data-folder-check]')).toHaveTextContent('There is no folder /nope'));
    expect(within(dialog).getByRole('button', { name: 'Open' })).toBeDisabled();
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(h.windowsCreate).not.toHaveBeenCalled();

    h.folderCheck.mockImplementation(async () => ({ ok: true, git: null }));
    fireEvent.change(field, { target: { value: '/gone' } });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Open' })).toBeEnabled());
    // The folder went between the check and the create: main refuses, and the sentence stays in the dialog.
    h.windowsCreate.mockResolvedValue({ ok: false, reason: 'directory-missing', message: 'There is no folder /gone on This computer.' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open' }));
    await waitFor(() => expect(dialog.querySelector('[data-new-terminal-error]')).toHaveTextContent('There is no folder /gone'));
    expect(screen.getByRole('dialog', { name: 'New terminal' })).toBeInTheDocument();
    expect(h.termCreate).not.toHaveBeenCalled();
  });

  it('a hand-off with no agent behind it offers the terminal tabs on the project folder’s host, and "type in a new terminal" waits for the new tab there', async () => {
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

  it('with a window on another host shown, a hand-off with no agent behind it starts its new terminal and new agent in the project folder', async () => {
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

  it("a hidden attachment body is hidden; an older build's stored backend changes nothing; no scope id reaches the DOM", () => {
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    const { container, unmount } = render(<TerminalWorkspace />);
    expect(screen.getByTestId('scoped-body').parentElement!.className).toContain('hidden');
    expect(screen.getByTestId('terminal-body').parentElement!.className).not.toContain('hidden');
    for (const el of container.ownerDocument.querySelectorAll('*')) {
      for (const attr of el.attributes) expect(attr.value.includes('\0')).toBe(false);
    }
    expect(container.ownerDocument.body.innerHTML.includes('\0')).toBe(false);
    unmount();
    // A profile an older build left on its own backend still shows Cockpit mux, attachments included (T-P5).
    useSettingsStore.setState((s) => ({ settings: { ...s.settings, terminalBackend: "an older build's backend" as never } }));
    render(<TerminalWorkspace />);
    expect(screen.getByTestId('scoped-body')).toBeInTheDocument();
  });

  it('a home create answered while the user shows a window on another host still shows and focuses the new home tab', async () => {
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    let answer!: (r: WindowCreateResult) => void;
    h.windowsCreate.mockImplementation(() => new Promise<WindowCreateResult>((r) => (answer = r)));
    let focuses = 0;
    const onFocus = (): void => void (focuses += 1);
    window.addEventListener(FOCUS_TERMINAL_EVENT, onFocus);
    render(<TerminalWorkspace />);
    act(() => void createUnifiedTerminal('p1'));
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', kind: 'terminal', directory: '/repo' }));
    // Meanwhile the user shows the window on the other host: it is not the create's tab.
    fireEvent.click(screen.getByRole('tab', { name: /shell/ }));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe(HOST_TAB);
    focuses = 0;
    await act(async () => {
      homeListsNew('key-new');
      answer({ ok: true, kind: 'terminal', hostId: 'local', scopeId: 'p1', directory: '/repo', terminalId: 'key-new' });
    });
    await waitFor(() => expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe('term:mux:e:w2'));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(focuses).toBeGreaterThan(0);
    window.removeEventListener(FOCUS_TERMINAL_EVENT, onFocus);
  });

  it('a window opened on another host after a switch away selects and lists nothing in the project now shown', async () => {
    let answer!: (r: WindowCreateResult) => void;
    h.windowsCreate.mockImplementation(() => new Promise<WindowCreateResult>((r) => (answer = r)));
    scopeState('connected');
    seedProjects([localProject('p1', '/repo'), localProject('p2', '/two')], 'p1');
    render(<TerminalWorkspace />);
    act(() => void createUnifiedTerminal('p1'));
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalled());
    act(() => useProjectsStore.setState({ activeId: 'p2' }));
    const made = rec({ id: 'r9', backendRef: 'key-new' });
    await act(async () => {
      answer({ ok: true, kind: 'terminal', hostId: 'h2', scopeId: S2, directory: '/srv/app', terminalId: 'key-new', window: made });
      await new Promise((r) => setTimeout(r, 150));
    });
    expect(useWorkspaceTabsStore.getState().byProject.p2?.active ?? '').not.toMatch(/^term:host:/);
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe(HOST_TAB);
    expect(screen.queryByRole('alert')).toBeNull();
  });

});

describe('a harness terminal on another host', () => {
  const linked = (): void =>
    act(() => useHarnessTabsStore.setState({ byProject: { p1: { [HOST_TAB]: { harness: 'claude', sessionId: 's-1', cwd: '/srv/app', title: 'Claude', draft: '' } } } }));
  const connectedWithBody = () => {
    const close = vi.fn(async () => {});
    const off = registerMuxTabActions(S2, { select: vi.fn(), create: vi.fn(async () => null), close });
    scopeState('connected');
    useMuxTopologyStore.getState().commit(S2, topo('@4', '@4'));
    return { close, off };
  };
  // An earlier test leaves another project shown.
  beforeEach(() => useProjectsStore.setState({ activeId: 'p1' }));
  afterEach(() => useHarnessTabsStore.setState({ byProject: {} }));

  it('closing it while connected asks first; its link survives the strip pruning; no switch to the native view is offered', async () => {
    const { close, off } = connectedWithBody();
    // Linked before the strip first prunes its links.
    linked();
    render(<TerminalWorkspace />);
    await act(async () => {});
    expect(useHarnessTabsStore.getState().byProject.p1?.[HOST_TAB]).toBeDefined();
    expect(document.querySelector('[data-harness-terminal-bar]')).not.toBeNull();
    expect(screen.queryByRole('button', { name: 'Native view' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Close tab shell/ }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent('ends the harness running in it');
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'End harness and close tab' }));
    await waitFor(() => expect(close).toHaveBeenCalledWith('@4'));
    off();
  });

  it("the ⌘W closer of that host's body asks for its harness window, and leaves a plain one alone", async () => {
    const { off } = connectedWithBody();
    render(<TerminalWorkspace />);
    expect(closeUnifiedHarnessTerminal(S2, '@4')).toBe(false);
    linked();
    expect(closeUnifiedHarnessTerminal(S2, '@9')).toBe(false);
    act(() => void expect(closeUnifiedHarnessTerminal(S2, '@4')).toBe(true));
    expect(await screen.findByRole('alertdialog')).toHaveTextContent('ends the harness running in it');
    off();
  });

  it('Resume of a recovered window there goes to that host’s terminal scope', async () => {
    vi.mocked(agentCockpit.terminal.harnessSupport).mockImplementation(async (scope: string) => ({ open: scope === S2, resume: scope === S2 }));
    vi.mocked(agentCockpit.terminal.harnessInfo).mockResolvedValue({ harness: 'claude', sessionId: 's-1', cwd: '/srv/app', recovered: true } as never);
    const resume = vi.mocked(agentCockpit.terminal.harnessResume);
    resume.mockReset().mockResolvedValue(undefined as never);
    const { off } = connectedWithBody();
    const exited = topo('@4', '@4');
    exited.sessions[0]!.windows[1]!.panes[0]!.exited = true;
    useMuxTopologyStore.getState().commit(S2, { ...exited, revision: 2 });
    linked();
    render(<TerminalWorkspace />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(resume).toHaveBeenCalledWith('key-r1', S2));
    vi.mocked(agentCockpit.terminal.harnessSupport).mockReset().mockResolvedValue({ open: false, resume: false });
    vi.mocked(agentCockpit.terminal.harnessInfo).mockReset().mockResolvedValue(null as never);
    off();
  });

  it("a window found running a harness is linked, asked of its own host's terminal scope", async () => {
    const info = vi.mocked(agentCockpit.terminal.harnessInfo);
    info.mockReset().mockResolvedValue({ harness: 'codex', sessionId: 'thread-9', cwd: '/srv/app', recovered: false } as never);
    // A record of its own: a window asked about once and found plain is not asked again.
    const tab = 'term:host:h2:r7';
    useTerminalWindowsStore.setState({ byProject: { p1: [rec({ id: 'r7' })] }, opened: {} });
    useWorkspaceTabsStore.getState().setActive('p1', tab);
    const { off } = connectedWithBody();
    render(<TerminalWorkspace />);
    await waitFor(() => expect(useHarnessTabsStore.getState().byProject.p1?.[tab]).toMatchObject({ harness: 'codex', sessionId: 'thread-9' }));
    expect(info).toHaveBeenCalledWith('key-r1', S2);
    info.mockReset().mockResolvedValue(null as never);
    off();
  });

  it('Open in terminal for another host has main create the harness window there, then links and shows its tab', async () => {
    const { off } = connectedWithBody();
    h.windowsCreate.mockResolvedValue({
      ok: true,
      terminalId: 'key-new',
      scopeId: S2,
      hostId: 'h2',
      directory: '/srv/real/app',
      window: rec({ id: 'r3', backendRef: 'key-new' }),
    } satisfies WindowCreateResult);
    render(<TerminalWorkspace />);
    fireEvent.keyDown(screen.getByRole('tab', { name: /shell/ }), { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true });
    await screen.findByTestId('agent-dialog');
    fireEvent.click(screen.getByRole('button', { name: 'terminal-there' }));
    await waitFor(() => expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe('term:host:h2:r3'));
    expect(h.windowsCreate).toHaveBeenCalledWith({
      projectId: 'p1',
      hostId: 'h2',
      kind: 'terminal',
      directory: '/srv/app',
      harnessTerminal: { harness: 'claude', resume: 's-1' },
    });
    expect(useHarnessTabsStore.getState().byProject.p1?.['term:host:h2:r3']).toMatchObject({
      harness: 'claude',
      sessionId: 's-1',
      cwd: '/srv/real/app',
    });
    off();
  });
});

describe('a tab whose window its host no longer lists', () => {
  /** The attachment's topology without the record's window: only another window, the daemon's current one. */
  const without = (revision = 1): MuxTopologySnapshot =>
    muxSnapshot({
      revision,
      activeSessionId: 's',
      sessions: [
        muxSession({
          sessionId: 's',
          windowOrder: ['@9'],
          activeWindowId: '@9',
          windows: [muxWindow({ windowId: '@9', panes: [muxPane({ sessionId: 's', paneId: '%9', key: 'other' })] })],
        }),
      ],
    });
  const commit = (snapshot: MuxTopologySnapshot): void => void useMuxTopologyStore.getState().commit(S2, snapshot);
  const card = (): Element | null => document.querySelector('[data-ended-window]');
  // An earlier test leaves another project on screen.
  beforeEach(() => useProjectsStore.setState({ activeId: 'p1' } as never));
  const body = (): HTMLElement => screen.getByTestId('scoped-body').parentElement!;

  it('says the terminal ended and shows no other window; Close forgets the record', async () => {
    h.topology.mockResolvedValue(without());
    scopeState('connected');
    commit(without());
    render(<TerminalWorkspace />);
    // Never the other window, not even while it is being checked.
    expect(body().className).toContain('hidden');
    expect(h.scoped.at(-1)).toEqual({ scopeId: S2, active: false });
    await waitFor(() => expect(card()?.getAttribute('data-ended-window')).toBe('ended'));
    expect(card()).toHaveTextContent('This terminal has ended');
    expect(card()).toHaveTextContent('no longer on build-box');
    expect(body().className).toContain('hidden');
    fireEvent.click(within(card() as HTMLElement).getByRole('button', { name: 'Close tab' }));
    await waitFor(() => expect(h.forget).toHaveBeenCalledWith('p1', 'r1'));
  });

  it('leaves the card once the window is listed again', async () => {
    h.topology.mockResolvedValue(without());
    scopeState('connected');
    commit(without());
    render(<TerminalWorkspace />);
    await waitFor(() => expect(card()?.getAttribute('data-ended-window')).toBe('ended'));
    act(() => commit({ ...topo('@4', '@4'), revision: 2 }));
    expect(card()).toBeNull();
    expect(body().className).not.toContain('hidden');
    expect(h.scoped.at(-1)).toEqual({ scopeId: S2, active: true });
    // Missing again: checked again, never answered from the last time.
    h.topology.mockResolvedValue({ ...topo('@4', '@4'), revision: 4 });
    act(() => commit(without(3)));
    expect(card()?.getAttribute('data-ended-window')).not.toBe('ended');
  });

  it('is not said when a fresh listing shows the window (the panel’s copy lagged)', async () => {
    h.topology.mockResolvedValue({ ...topo('@4', '@4'), revision: 2 });
    scopeState('connected');
    commit(without());
    render(<TerminalWorkspace />);
    await waitFor(() => expect(card()).toBeNull());
    expect(body().className).not.toContain('hidden');
  });

  it('is not said when a fresh record read shows the record moved to a pane the window still has', async () => {
    h.topology.mockResolvedValue(without());
    h.listTerminals.mockResolvedValue([rec({ backendRef: 'other' })]);
    scopeState('connected');
    commit(without());
    render(<TerminalWorkspace />);
    await waitFor(() => expect(h.listTerminals).toHaveBeenCalled());
    await waitFor(() => expect(card()).toBeNull());
  });

  it('is not said while the listing fails: the check is tried again, and no other window shows meanwhile', async () => {
    h.topology.mockRejectedValue(new Error('read failed'));
    scopeState('connected');
    commit(without());
    render(<TerminalWorkspace />);
    await waitFor(() => expect(h.topology.mock.calls.length).toBeGreaterThan(1), { timeout: 3000 });
    expect(card()?.getAttribute('data-ended-window')).toBe('checking');
    expect(body().className).toContain('hidden');
  });

  it('is never said before the topology is loaded, or while the host is not connected', () => {
    scopeState('connected');
    const view = render(<TerminalWorkspace />);
    expect(card()).toBeNull();
    view.unmount();
    act(() => scopeState('disconnected'));
    commit(without());
    render(<TerminalWorkspace />);
    expect(card()).toBeNull();
    expect(h.topology).not.toHaveBeenCalled();
    expect(screen.getByRole('group', { name: 'build-box is offline' })).toBeInTheDocument();
  });

  it('is never said for a tab on the project folder’s host', () => {
    useWorkspaceTabsStore.getState().setActive('p1', 'term:mux:e:w1');
    scopeState('connected');
    commit(without());
    render(<TerminalWorkspace />);
    expect(card()).toBeNull();
    expect(h.topology).not.toHaveBeenCalled();
  });
});

describe('the hand-off’s host rule: a command is typed only into a terminal on the host it comes from', () => {
  beforeEach(() => useProjectsStore.setState({ activeId: 'p1' }));

  /** Two live agent tabs: one on the project folder's host, one on build-box (h2). */
  const agents = (far: { cwd?: string } = { cwd: '/srv/app' }): void =>
    useHarnessStore.setState({
      byProject: {
        p1: {
          tabs: [
            { agentId: 'a-near', title: 'Near work', harness: 'claude', sessionId: null, cwd: '/repo' },
            { agentId: 'a-far', title: 'Far work', harness: 'codex', sessionId: null, hostId: 'h2', ...far },
          ],
          active: null,
          loaded: true,
        },
      },
    });
  const NEAR = { agentId: 'a-near' };
  const FAR = { agentId: 'a-far' };
  const HOME_TAB = 'term:mux:e:w1';

  it('lists only the terminal tabs on the agent’s own host, and says so when the project has terminals elsewhere', () => {
    agents();
    scopeState('connected');
    render(<TerminalWorkspace />);
    const host = handoffHost('p1')!;
    expect(host.terminalTabs(NEAR).map((t) => t.id)).toEqual([HOME_TAB]);
    expect(host.terminalHostNote(NEAR)).toBe(
      'Only terminal tabs on This computer are listed: the agent runs there, and the paths in its command are paths on that host.',
    );
    expect(host.terminalTabs(FAR).map((t) => t.id)).toEqual([HOST_TAB, 'term:host:h2:r2']);
    expect(host.terminalHostNote(FAR)).toBe(
      'Only terminal tabs on build-box are listed: the agent runs there, and the paths in its command are paths on that host.',
    );
  });

  it('says nothing about hosts when every terminal tab of the project is on the agent’s host', () => {
    agents();
    useTerminalWindowsStore.setState({ byProject: { p1: [] }, opened: {} });
    useWorkspaceTabsStore.getState().setActive('p1', HOME_TAB);
    render(<TerminalWorkspace />);
    const host = handoffHost('p1')!;
    expect(host.terminalTabs(NEAR).map((t) => t.id)).toEqual([HOME_TAB]);
    expect(host.terminalHostNote(NEAR)).toBeNull();
  });

  it('a terminal tab whose host is not connected is not offered: nothing can be typed there now', () => {
    agents();
    // Main's record keeps the agent's tab (and says its host) while that host is down.
    useAgentWindowsStore.getState().set('p1', new Set(['a-far']), {}, { 'a-far': { hostId: 'h2', directory: '/srv/app', harness: 'codex', title: 'Far work' } });
    scopeState('disconnected');
    render(<TerminalWorkspace />);
    const host = handoffHost('p1')!;
    expect(host.terminalTabs(FAR)).toEqual([]);
    // Its terminals are not offered, and neither are another host's in their place.
    expect(host.terminalTabs(NEAR).map((t) => t.id)).toEqual([HOME_TAB]);
  });

  it('an agent that nothing places on a host gets no terminal tab and types nothing (never the project folder’s host by default)', async () => {
    agents();
    scopeState('connected');
    render(<TerminalWorkspace />);
    const host = handoffHost('p1')!;
    const GONE = { agentId: 'a-closed' };
    expect(host.terminalTabs(GONE)).toEqual([]);
    expect(host.terminalHostNote(GONE)).toBe('The agent this command comes from is not open, so no terminal tab is listed.');
    expect(await host.typeInTerminal({ tabId: HOME_TAB }, 'ls', GONE)).toEqual({
      ok: false,
      reason: 'unavailable',
      message: 'The agent this command comes from is not open any more, so nothing was typed.',
    });
    expect(await host.typeInTerminal('new', 'ls', GONE)).toMatchObject({ ok: false, reason: 'unavailable' });
    expect(h.typeAtPrompt).not.toHaveBeenCalled();
    expect(h.termCreate).not.toHaveBeenCalled();
    expect(h.windowsCreate).not.toHaveBeenCalled();
  });

  it('typing into a tab on the agent’s host goes through that host’s own presence and the pane main recorded', async () => {
    agents();
    scopeState('connected');
    render(<TerminalWorkspace />);
    const result = await handoffHost('p1')!.typeInTerminal({ tabId: HOST_TAB }, 'ls /srv/app', FAR);
    expect(result).toEqual({ ok: true });
    expect(h.typeAtPrompt).toHaveBeenCalledTimes(1);
    const [projectId, key, text, , away] = h.typeAtPrompt.mock.calls[0]!;
    expect(projectId).toBe('p1');
    expect(key).toEqual({ kind: 'terminal', backend: 'host', epoch: 'h2', id: 'r1' });
    expect(text).toBe('ls /srv/app');
    expect(away).toEqual({ scopeId: S2, paneKey: 'key-r1' });
  });

  it('a tab on the project folder’s host is typed as before: no presence is named for it', async () => {
    agents();
    scopeState('connected');
    render(<TerminalWorkspace />);
    expect(await handoffHost('p1')!.typeInTerminal({ tabId: HOME_TAB }, 'ls', NEAR)).toEqual({ ok: true });
    expect(h.typeAtPrompt.mock.calls[0]![4]).toBeUndefined();
  });

  it('a tab on another host than the agent’s is refused when sending, whatever was listed, and nothing is typed', async () => {
    agents();
    scopeState('connected');
    render(<TerminalWorkspace />);
    const host = handoffHost('p1')!;
    // A command of the agent on build-box, aimed at a terminal on this computer.
    expect(await host.typeInTerminal({ tabId: HOME_TAB }, 'rm -r build', FAR)).toEqual({
      ok: false,
      reason: 'refused',
      message: 'That terminal is on This computer and this command is for build-box. Choose a terminal tab on build-box.',
    });
    // And the reverse: the project folder being on this computer gives its agent no way onto build-box.
    expect(await host.typeInTerminal({ tabId: HOST_TAB }, 'rm -r build', NEAR)).toEqual({
      ok: false,
      reason: 'refused',
      message: 'That terminal is on build-box and this command is for This computer. Choose a terminal tab on This computer.',
    });
    expect(h.typeAtPrompt).not.toHaveBeenCalled();
  });

  it('"type in a new terminal" for an agent on another host: main creates the terminal on THAT host in the agent’s folder', async () => {
    agents();
    scopeState('connected');
    const made = rec({ id: 'r9', backendRef: 'key-new' });
    h.windowsCreate.mockImplementation(async () => {
      useTerminalWindowsStore.getState().set('p1', [rec(), rec({ id: 'r2', backendRef: 'key-r2', title: 'logs' }), made]);
      return { ok: true, kind: 'terminal', hostId: 'h2', scopeId: S2, directory: '/srv/app', terminalId: 'key-new', window: made } satisfies WindowCreateResult;
    });
    render(<TerminalWorkspace />);
    const result = await handoffHost('p1')!.typeInTerminal('new', 'make test', FAR);
    expect(result).toEqual({ ok: true });
    expect(h.windowsCreate).toHaveBeenCalledTimes(1);
    expect(h.windowsCreate).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'h2', kind: 'terminal', directory: '/srv/app' });
    // Never a terminal on the project folder's host for a command of another host.
    expect(h.termCreate).not.toHaveBeenCalled();
    expect(h.typeAtPrompt).toHaveBeenCalledTimes(1);
    expect(h.typeAtPrompt.mock.calls[0]![1]).toEqual({ kind: 'terminal', backend: 'host', epoch: 'h2', id: 'r9' });
    expect(h.typeAtPrompt.mock.calls[0]![4]).toEqual({ scopeId: S2, paneKey: 'key-new' });
  });

  it('"type in a new terminal" for an agent on another host whose folder is not known opens nothing anywhere', async () => {
    agents({});
    scopeState('connected');
    render(<TerminalWorkspace />);
    expect(await handoffHost('p1')!.typeInTerminal('new', 'make test', FAR)).toEqual({
      ok: false,
      reason: 'unavailable',
      message: 'The agent’s folder is not known, so a terminal was not opened on build-box.',
    });
    expect(h.windowsCreate).not.toHaveBeenCalled();
    expect(h.termCreate).not.toHaveBeenCalled();
    expect(h.typeAtPrompt).not.toHaveBeenCalled();
  });

  it('a refused create on the agent’s host is said, and nothing is typed', async () => {
    agents();
    scopeState('connected');
    h.windowsCreate.mockResolvedValue({ ok: false, reason: 'directory-missing', message: 'There is no folder /srv/app on build-box.' } satisfies WindowCreateResult);
    render(<TerminalWorkspace />);
    expect(await handoffHost('p1')!.typeInTerminal('new', 'make test', FAR)).toEqual({
      ok: false,
      reason: 'failed',
      message: 'There is no folder /srv/app on build-box.',
    });
    expect(h.typeAtPrompt).not.toHaveBeenCalled();
  });

  it('"type in a new terminal" for an agent on the project folder’s host opens it there, in the agent’s folder', async () => {
    agents();
    scopeState('connected');
    render(<TerminalWorkspace />);
    h.termCreate.mockImplementation(async () => {
      setTimeout(() => {
        h.ids = ['w1', 'w2'];
        h.active = 'w2';
        h.listeners.forEach((l) => l());
      }, 30);
      return null;
    });
    expect(await handoffHost('p1')!.typeInTerminal('new', 'ls', NEAR)).toEqual({ ok: true });
    expect(h.termCreate).toHaveBeenCalledWith('/repo');
    expect(h.windowsCreate).not.toHaveBeenCalled();
    expect(h.typeAtPrompt.mock.calls[0]![1]).toEqual({ kind: 'terminal', backend: 'mux', epoch: 'e', id: 'w2' });
    expect(h.typeAtPrompt.mock.calls[0]![4]).toBeUndefined();
  });
});

describe('an agent on another host in the workspace', () => {
  // The mocked projects store is not reset by the fixtures: an earlier test may have left another project active.
  beforeEach(() => useProjectsStore.setState({ activeId: 'p1' }));

  const farRecord = (): void =>
    useAgentWindowsStore.getState().set('p1', new Set(['a-far']), {}, { 'a-far': { hostId: 'h2', directory: '/srv/app', harness: 'codex', title: 'Far work' } });

  it('T-CH19 (agent): started for a host that is down, its tab waits under that host’s offline card and opens when the host connects', async () => {
    h.windowsCreate.mockResolvedValue({ ok: false, reason: 'host-not-connected', message: 'build-box could not be reached.' } satisfies WindowCreateResult);
    render(<TerminalWorkspace />);
    // New agent from the shown tab (on build-box, which is down): the dialog is on that host and folder.
    fireEvent.keyDown(screen.getByRole('tab', { name: /shell/ }), { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true });
    const dialog = await screen.findByTestId('agent-dialog');
    expect(dialog.getAttribute('data-host')).toBe('h2');
    fireEvent.click(within(dialog).getByRole('button', { name: 'start-waiting' }));
    // A tab that waits, on that host, shown at once.
    const [tab] = useHarnessStore.getState().byProject.p1!.tabs;
    expect(tab).toMatchObject({ harness: 'codex', hostId: 'h2', cwd: '/srv/app', pending: { phase: 'waiting' } });
    expect(useWorkspaceTabsStore.getState().byProject.p1?.active).toBe(`agent:${tab!.agentId}`);
    // The same card as every tab on that host, saying what it waits for; no approval is asked while the host is down.
    const card = screen.getByRole('group', { name: 'build-box is offline' });
    expect(card.querySelector('[data-offline-waiting]')).toHaveTextContent('A new Codex session in /srv/app starts here when build-box is connected.');
    await waitFor(() => expect(h.windowsCreate).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'h2', kind: 'terminal', directory: '/srv/app', connectOnly: true }));
    expect(h.consentCheck).not.toHaveBeenCalled();
    // The project folder's presence changing is not its host.
    act(() => usePresenceStore.setState((st) => ({ statuses: { ...st.statuses, p1: { state: 'connected', since: 'again' } } }) as never));
    await act(async () => void (await new Promise((r) => setTimeout(r, 20))));
    expect(h.consentCheck).not.toHaveBeenCalled();
    // Its host connects: the card goes, the folder is checked there, and the approval is asked in the tab.
    act(() => scopeState('connected'));
    await waitFor(() => expect(h.consentCheck).toHaveBeenCalledWith('codex', '/srv/app', 'p1', 'h2'));
    expect(h.folderCheck).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'h2', path: '/srv/app' });
    await waitFor(() => expect(screen.getByTestId('pending-agent')).toBeInTheDocument());
    expect(screen.queryByRole('group', { name: 'build-box is offline' })).toBeNull();
  });

  it('T-CH19 (agent): a waiting agent tab whose folder is not on that host ends with the reason in its tab, never silently', async () => {
    h.windowsCreate.mockResolvedValue({ ok: false, reason: 'host-not-connected', message: 'down' } satisfies WindowCreateResult);
    h.folderCheck.mockResolvedValue({ ok: false, reason: 'missing', message: 'There is no folder /srv/app on build-box.' });
    render(<TerminalWorkspace />);
    fireEvent.keyDown(screen.getByRole('tab', { name: /shell/ }), { key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true });
    fireEvent.click(within(await screen.findByTestId('agent-dialog')).getByRole('button', { name: 'start-waiting' }));
    act(() => scopeState('connected'));
    await waitFor(() => expect(useHarnessStore.getState().byProject.p1?.tabs[0]?.pending).toMatchObject({ phase: 'error', error: 'There is no folder /srv/app on build-box.' }));
    // The tab stays (its body says the reason); nothing was approved or started.
    expect(screen.getByTestId('pending-agent')).toBeInTheDocument();
    expect(h.consentCheck).not.toHaveBeenCalled();
  });

  it('a recorded agent tab on a host that is down is shown from main’s record under that host’s offline card, with no body of its own', () => {
    farRecord();
    useWorkspaceTabsStore.getState().setActive('p1', 'agent:a-far');
    render(<TerminalWorkspace />);
    const tab = screen.getByRole('tab', { name: /Far work/ });
    expect(tab.querySelector('[data-tab-offline]')).not.toBeNull();
    const card = screen.getByRole('group', { name: 'build-box is offline' });
    expect(card).toHaveTextContent('The session keeps running on build-box');
    // The other tabs on that host wait with it.
    expect(card).toHaveTextContent(/Also waiting on build-box: .*shell/);
    expect(card.querySelector('[data-offline-waiting]')).toBeNull();
    expect(screen.queryByTestId('pending-agent')).toBeNull();
    // The home terminal body is not the shown tab's.
    expect(screen.getByTestId('terminal-body').closest('[data-terminal-body]')!.className).toContain('hidden');
  });

  it('"New Codex in…" on an agent tab: the agent dialog on that tab’s agent, host and folder; "New terminal in…" on a terminal tab: its host and folder', async () => {
    farRecord();
    render(<TerminalWorkspace />);
    fireEvent.contextMenu(screen.getByRole('tab', { name: /Far work/ }), { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New Codex in…' }));
    const dialog = await screen.findByTestId('agent-dialog');
    expect(dialog.getAttribute('data-harness')).toBe('codex');
    expect(dialog.getAttribute('data-host')).toBe('h2');
    expect(dialog.getAttribute('data-dir')).toBe('/srv/app');
    // Nothing moved or started: the tab asked from is as it was.
    expect(useHarnessStore.getState().byProject.p1?.tabs ?? []).toEqual([]);
    expect(h.windowsCreate).not.toHaveBeenCalled();
    cleanup();
    render(<TerminalWorkspace />);
    fireEvent.contextMenu(screen.getByRole('tab', { name: /logs/ }), { clientX: 5, clientY: 5 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'New terminal in…' }));
    const terminalDialog = await screen.findByRole('dialog', { name: 'New terminal' });
    expect(within(terminalDialog).getByRole('combobox', { name: 'Folder' })).toHaveValue('/srv/app');
  });
});
