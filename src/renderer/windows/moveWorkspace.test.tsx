// @vitest-environment jsdom
/**
 * Moving a window from the terminal workspace (step 4; docs/design/ui-host-project-model.md "Window strip",
 * journey "Reorganise"): the tab menu's Move to project…, the dialog (no preselection, every target, the refusal of
 * each reason with its follow-up), and a drag onto a project tab, whose every outcome is said in a toast.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import type { MuxTopologySnapshot } from '@shared/providers/types';
import type { WindowMoveRefusal } from '@shared/windows';
import type { TerminalTabsSource, TerminalTab } from '../workspace/terminalTabsSource';

const h = vi.hoisted(() => ({
  move: vi.fn(),
  topology: vi.fn(),
  list: vi.fn(),
  listTerminals: vi.fn(),
  navigate: vi.fn(),
  reconnect: vi.fn(),
  create: vi.fn(),
  windowsCreate: vi.fn(),
  statuses: { p1: { state: 'connected', since: 1 } } as Record<string, { state: string; since: number }>,
}));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  const useSessionStore = create(() => ({ statuses: h.statuses }));
  const home = (id: string, hostId: string) => ({
    id,
    label: { p1: 'alpha', p2: 'beta', p3: 'gamma' }[id],
    kind: hostId === 'local' ? 'local' : 'remote',
    connection: { kind: 'local', rootPath: `/${id}` },
    home: { hostId, root: `/${id}` },
  });
  const useProjectsStore = create(() => ({
    activeId: 'p1' as string | null,
    projects: [home('p1', 'local'), home('p2', 'local'), home('p3', 'h9')],
    navigate: h.navigate,
    reconnect: h.reconnect,
  }));
  return {
    agentCockpit: {
      provider: { listDir: vi.fn().mockResolvedValue([]) },
      agent: { close: vi.fn(), list: vi.fn().mockResolvedValue([]), availability: vi.fn().mockResolvedValue({}), listSessions: vi.fn().mockResolvedValue([]) },
      terminal: {
        harnessSupport: vi.fn().mockResolvedValue({ open: false, resume: false }),
        harnessInfo: vi.fn().mockResolvedValue(null),
        harnessResume: vi.fn(),
      },
      windows: { move: h.move, list: h.list, listTerminals: h.listTerminals, create: h.windowsCreate, forgetTerminal: vi.fn() },
      muxSessions: { topology: h.topology },
    },
    useSessionStore,
    usePresenceStore: useSessionStore,
    useProjectsStore,
  };
});

vi.mock('../workspace/terminalTabsSource', () => ({
  terminalTabsSource: (projectId: string): TerminalTabsSource => ({
    backend: 'mux',
    projectId,
    authoritative: true,
    list() {
      const tabs: TerminalTab[] = ['w1', 'w2'].map((id) => ({
        key: { kind: 'terminal', backend: 'mux', epoch: 'e', id },
        id: `term:mux:e:${id}`,
        label: id === 'w1' ? 'web' : 'logs',
        active: id === 'w1',
      }));
      return { tabs, keys: tabs.map((t) => t.key), authoritative: true };
    },
    select: vi.fn().mockResolvedValue(undefined),
    create: h.create,
    rename: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    tabIdFor: (keyId: string) => `term:mux:e:${keyId}`,
    health: () => ({ state: 'running' }),
    subscribe: () => () => {},
  }),
}));

vi.mock('../terminal/TerminalPanel', () => ({
  TerminalPanel: () => <div data-testid="terminal-body" />,
  ScopedTerminalPanel: () => <div data-testid="scoped-body" />,
}));
vi.mock('../agent/AgentLauncher', () => ({ AgentLauncher: () => null }));
vi.mock('../agent/PendingAgentBody', () => ({ PendingAgentBody: () => null }));

import { useHarnessStore } from '../agent/harnessStore';
import { useHarnessTabsStore } from '../workspace/harnessTabsStore';
import { useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { TerminalWorkspace } from '../workspace/TerminalWorkspace';
import { registerUnifiedNewTab, requestUnifiedNewTab, resetUnifiedSelectForTest } from '../workspace/unifiedTabNav';
import { useSessionStore } from '../providerClient';
import { FOCUS_TERMINAL_EVENT } from '../terminal/terminalRegistry';
import { GLOBAL_AREA_ATTR } from '../globalArea/areaFocus';
import { localProject, seedProjects } from '../testing/locationFixtures';
import { useMuxTopologyStore } from '../terminal/muxTopologyStore';
import { useToastStore } from '../ui/Toast';
import { useNameOnlyProjectsStore } from './projectsAsNames';
import { beginWindowDrag, currentWindowDrag, dropWindowOnProject, resetWindowDragForTest } from './windowDrag';
import { ENDED_TARGET_REASON, resetRememberedMoveRefusalsForTest } from './windowMove';
import { openNewTabIn } from './moveOutcome';
import { useHostsStore } from '../hosts/hostsStore';
import { installFakeLocalStorage } from '../testing/fakeLocalStorage';

const topo = (revision = 1): MuxTopologySnapshot =>
  ({
    epoch: 'e',
    revision,
    activeSessionId: 's',
    sessions: [
      {
        sessionId: 's',
        windowOrder: ['w1', 'w2'],
        activeWindowId: 'w1',
        windows: [
          { windowId: 'w1', panes: [{ paneId: '%1', key: 'k-w1', kind: 'terminal' }], activePaneId: '%1', zoomedPaneId: null, layout: null },
          { windowId: 'w2', panes: [{ paneId: '%2', key: 'k-w2', kind: 'terminal' }], activePaneId: '%2', zoomedPaneId: null, layout: null },
        ],
      },
    ],
  }) as unknown as MuxTopologySnapshot;

const toasts = () => useToastStore.getState().toasts;
const flush = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => Promise.resolve());
};

async function openMenuFor(label: string): Promise<HTMLElement> {
  const tab = screen.getAllByRole('tab').find((t) => t.textContent?.includes(label))!;
  fireEvent.contextMenu(tab, { clientX: 5, clientY: 5 });
  return screen.findByRole('menu');
}

async function openMoveDialog(): Promise<HTMLElement> {
  await openMenuFor('web');
  fireEvent.click(screen.getByRole('menuitem', { name: 'Move to project…' }));
  return screen.findByRole('dialog', { name: 'Move “web” to another project' });
}

beforeEach(() => {
  cleanup();
  installFakeLocalStorage();
  seedProjects(
    [localProject('p1', '/p1'), localProject('p2', '/p2'), { ...localProject('p3', '/p3'), home: { hostId: 'h9', root: '/p3' } } as never],
    'p1',
  );
  h.statuses.p1 = { state: 'connected', since: 1 };
  useWorkspaceTabsStore.setState({ byProject: {} });
  useHarnessStore.setState({ byProject: {} });
  useHarnessTabsStore.setState({ byProject: {} });
  useMuxTopologyStore.getState().resetAll();
  useMuxTopologyStore.getState().commit('p1', topo());
  useNameOnlyProjectsStore.setState({ projects: [{ id: 'n1', label: 'release', sortOrder: 4 }], loaded: true, error: null } as never);
  useToastStore.setState({ toasts: [] });
  useHostsStore.setState({ dialogOpen: false });
  resetRememberedMoveRefusalsForTest();
  resetWindowDragForTest();
  resetUnifiedSelectForTest();
  h.move.mockReset();
  h.topology.mockReset().mockResolvedValue(topo(2));
  h.list.mockReset().mockResolvedValue([]);
  h.listTerminals.mockReset().mockResolvedValue([]);
  h.navigate.mockReset().mockResolvedValue(undefined);
  h.reconnect.mockReset().mockResolvedValue(undefined);
  h.create.mockReset().mockResolvedValue(null);
  h.windowsCreate.mockReset().mockResolvedValue({ ok: false, reason: 'failed', message: 'not in this test' });
  useSessionStore.setState({ statuses: h.statuses });
});
afterEach(() => cleanup());


const tabNamed = (label: string): HTMLElement => screen.getAllByRole('tab').find((t) => t.textContent?.includes(label))!;
/** Counts the terminal focus requests the workspace sends (FOCUS_TERMINAL_EVENT). */
function countTerminalFocus(): { count: () => number; off: () => void } {
  let n = 0;
  const on = (): void => void (n += 1);
  window.addEventListener(FOCUS_TERMINAL_EVENT, on);
  return { count: () => n, off: () => window.removeEventListener(FOCUS_TERMINAL_EVENT, on) };
}
const frames = async (): Promise<void> => {
  for (let i = 0; i < 3; i += 1) await act(async () => new Promise<void>((r) => requestAnimationFrame(() => r())));
};

const ok = { ok: true, kind: 'terminal', windowId: 'w1', projectId: 'p1', targetProjectId: 'p2', hostId: 'local', promoted: false, scopes: ['p1', 'p2'] };

describe('Move to project… in the tab menu', () => {
  it('is offered on a mux terminal tab, after Move right', async () => {
    render(<TerminalWorkspace />);
    const menu = await openMenuFor('web');
    const items = [...menu.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent);
    expect(items.indexOf('Move to project…')).toBe(items.indexOf('Move right') + 1);
  });

  it('opens a dialog listing every project with nothing chosen; a terminal window can go to a project of another host too', async () => {
    render(<TerminalWorkspace />);
    const dialog = await openMoveDialog();
    const radios = within(dialog).getAllByRole('radio');
    expect(radios.map((r) => (r as HTMLInputElement).checked)).toEqual([false, false, false, false]);
    expect(within(dialog).getByRole('button', { name: 'Move' })).toBeDisabled();
    expect(within(dialog).getByRole('radio', { name: 'beta' })).toBeEnabled();
    expect(within(dialog).getByRole('radio', { name: 'release' })).toHaveAccessibleDescription(/No windows yet/);
    // gamma's home is on another host: the terminal keeps running here and becomes gamma's window on this host.
    const far = within(dialog).getByRole('radio', { name: 'gamma' });
    expect(far).toBeEnabled();
    expect(far).not.toHaveAccessibleDescription(/another host/);
    expect(within(dialog).queryByRole('button', { name: /there: gamma/ })).toBeNull();
    fireEvent.click(far);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await flush();
    expect(h.move).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', targetProjectId: 'p3' }));
  });

  it('a terminal tab that runs a harness can go to a project of another host like any terminal window: main decides, nothing is refused here', async () => {
    useHarnessTabsStore.setState({
      byProject: { p1: { 'term:mux:e:w1': { harness: 'codex', sessionId: null, cwd: '/p1', title: 't', draft: '' } } },
    });
    h.move.mockResolvedValue({ ...ok, targetProjectId: 'p3', scopes: ['p1', 'p3\u0000local'] });
    render(<TerminalWorkspace />);
    const dialog = await openMoveDialog();
    const far = within(dialog).getByRole('radio', { name: 'gamma' });
    expect(far).toBeEnabled();
    expect(within(dialog).queryByRole('button', { name: /session there/ })).toBeNull();
    fireEvent.click(far);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await flush();
    expect(h.move).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', targetProjectId: 'p3' }));
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it('moves to the chosen project, reads both scopes again, and says so with a way to go there', async () => {
    h.move.mockResolvedValue(ok);
    render(<TerminalWorkspace />);
    const dialog = await openMoveDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'beta' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await flush();
    expect(h.move).toHaveBeenCalledWith({
      projectId: 'p1',
      window: { kind: 'terminal', scopeId: 'p1', paneKey: 'k-w1', windowIdHint: 'w1' },
      targetProjectId: 'p2',
    });
    expect(h.topology.mock.calls.map((c) => c[0])).toEqual(['p1', 'p2']);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(toasts().at(-1)).toMatchObject({ tone: 'success', message: 'Moved “web” to beta.' });
    expect(toasts().at(-1)!.actions![0]!.label).toBe('Go to beta');
  });

  it('a new project named in the dialog is created first, then the window moves into it', async () => {
    const create = vi.fn().mockResolvedValue({ ok: true, project: { id: 'n2', label: 'triage', sortOrder: 5 } });
    useNameOnlyProjectsStore.setState({ create } as never);
    h.move.mockResolvedValue({ ...ok, targetProjectId: 'n2', promoted: true });
    render(<TerminalWorkspace />);
    const dialog = await openMoveDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'New project…' }));
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name of the new project' }), { target: { value: ' triage ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await flush();
    expect(create).toHaveBeenCalledWith('triage');
    expect(h.move).toHaveBeenCalledWith(expect.objectContaining({ targetProjectId: 'n2' }));
  });

  it('a refusal after New project… created it: a retry creates nothing more and moves into that same project', async () => {
    const create = vi.fn().mockResolvedValue({ ok: true, project: { id: 'nn1', label: 'triage', sortOrder: 5 } });
    useNameOnlyProjectsStore.setState({ create } as never);
    h.move.mockResolvedValueOnce({ ok: false, reason: 'failed', message: 'The daemon did not answer.' });
    render(<TerminalWorkspace />);
    const dialog = await openMoveDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'New project…' }));
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Name of the new project' }), { target: { value: 'triage' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await within(dialog).findByRole('alert');
    expect(within(dialog).getByRole('status')).toHaveTextContent('Project “triage” was created and is chosen.');
    // The store lists the new project (as the real store does at once): it is now the chosen radio.
    act(() => useNameOnlyProjectsStore.setState({ projects: [{ id: 'n1', label: 'release', sortOrder: 4 }, { id: 'nn1', label: 'triage', sortOrder: 5 }] }));
    expect(within(dialog).getByRole('radio', { name: 'triage' })).toBeChecked();
    h.move.mockResolvedValueOnce({ ...ok, targetProjectId: 'nn1', promoted: true });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await flush();
    expect(create).toHaveBeenCalledTimes(1);
    expect(h.move.mock.calls.map((c) => (c[0] as { targetProjectId: string }).targetProjectId)).toEqual(['nn1', 'nn1']);
  });

  it('a failed create keeps the typed name and says why; nothing is moved', async () => {
    const create = vi.fn().mockRejectedValue(new Error('store locked'));
    useNameOnlyProjectsStore.setState({ create } as never);
    render(<TerminalWorkspace />);
    const dialog = await openMoveDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'New project…' }));
    const field = within(dialog).getByRole('textbox', { name: 'Name of the new project' });
    fireEvent.change(field, { target: { value: 'triage' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await flush();
    expect(within(dialog).getByRole('alert')).toHaveTextContent('The project could not be created: store locked');
    expect(field).toHaveValue('triage');
    expect(h.move).not.toHaveBeenCalled();
    expect(within(dialog).getByRole('radio', { name: 'New project…' })).toBeChecked();
  });

  it('after a dialog move of the shown tab, its neighbour is shown and takes the keyboard', async () => {
    h.move.mockResolvedValue(ok);
    const focus = countTerminalFocus();
    render(<TerminalWorkspace />);
    expect(tabNamed('web')).toHaveAttribute('aria-selected', 'true');
    const dialog = await openMoveDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'beta' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await flush();
    await frames();
    expect(tabNamed('logs')).toHaveAttribute('aria-selected', 'true');
    expect(focus.count()).toBeGreaterThan(0);
    focus.off();
  });

  it("opens another project's held new tab only once its workspace is connected", async () => {
    h.statuses.p1 = { state: 'disconnected', since: 2 };
    render(<TerminalWorkspace />);
    act(() => requestUnifiedNewTab('p1', 'terminal'));
    await flush();
    expect(h.windowsCreate).not.toHaveBeenCalled();
    act(() => useSessionStore.setState({ statuses: { ...h.statuses, p1: { state: 'connected', since: 3 } } }));
    await flush();
    // The terminal is asked of main (it creates it), in the project's folder on the project folder's host.
    expect(h.windowsCreate).toHaveBeenCalledTimes(1);
    expect(h.windowsCreate).toHaveBeenCalledWith({ projectId: 'p1', hostId: 'local', kind: 'terminal', directory: '/p1' });
    expect(h.create).not.toHaveBeenCalled();
  });

  it('a held new tab that no workspace takes in time is dropped and said in a toast', async () => {
    render(<TerminalWorkspace />);
    await flush();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      // A new tab asked for a project whose workspace is not up (a name-only project's first agent window).
      act(() => openNewTabIn('p3', 'terminal'));
      expect(h.navigate).toHaveBeenCalledWith('p3');
      expect(toasts()).toEqual([]);
      act(() => void vi.advanceTimersByTime(10_001));
      expect(toasts().at(-1)).toMatchObject({ tone: 'error', message: 'A terminal could not be opened in gamma.' });
      // It was dropped: a workspace mounting later opens nothing.
      const create = vi.fn();
      registerUnifiedNewTab('p3', create);
      expect(create).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  const CASES: Array<[WindowMoveRefusal, string | null]> = [
    ['mux-update-required', 'Reconnect to update'],
    ['host-not-connected', 'Reconnect'],
    ['first-tab', null],
    ['legacy-primary', null],
    ['run-window', null],
    ['exited', 'Refresh tabs'],
    ['target-exited', 'Choose another project'],
    ['invalid', null],
    ['unknown-project', null],
    ['unknown-window', null],
    ['same-project', null],
    ['failed', null],
  ];
  it.each(CASES)("main's %s refusal is shown in the dialog with its sentence and follow-up", async (reason, action) => {
    h.move.mockResolvedValue({ ok: false, reason, message: `Refused: ${reason}.` });
    render(<TerminalWorkspace />);
    const dialog = await openMoveDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'beta' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert).toHaveTextContent(`Refused: ${reason}.`);
    const buttons = within(alert).queryAllByRole('button').map((b) => b.textContent);
    expect(buttons).toEqual(action ? [action] : []);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    if (action === 'Reconnect to update') {
      fireEvent.click(within(alert).getByRole('button', { name: action }));
      expect(h.reconnect).toHaveBeenCalledWith('p1');
    }
  });

  it('an ended window: Refresh tabs closes the dialog and reads its scope again', async () => {
    h.move.mockResolvedValue({ ok: false, reason: 'exited', message: 'It has ended.' });
    render(<TerminalWorkspace />);
    const dialog = await openMoveDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'beta' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    const alert = await within(dialog).findByRole('alert');
    h.topology.mockClear();
    fireEvent.click(within(alert).getByRole('button', { name: 'Refresh tabs' }));
    await flush();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(h.topology).toHaveBeenCalledWith('p1');
    expect(h.list).toHaveBeenCalledWith('p1');
  });

  it('a target whose terminal tabs all ended: that project goes off with the reason, and the choice is the user’s again', async () => {
    h.move.mockResolvedValue({ ok: false, reason: 'target-exited', message: 'Every terminal tab there has exited.' });
    render(<TerminalWorkspace />);
    const dialog = await openMoveDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'beta' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    const alert = await within(dialog).findByRole('alert');
    expect(within(dialog).getByRole('radio', { name: 'beta' })).toBeDisabled();
    expect(within(dialog).getByRole('radio', { name: 'beta' })).toHaveAccessibleDescription(ENDED_TARGET_REASON);
    fireEvent.click(within(alert).getByRole('button', { name: 'Choose another project' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(within(dialog).queryByRole('alert')).toBeNull();
    expect(within(dialog).getAllByRole('radio').every((r) => !(r as HTMLInputElement).checked)).toBe(true);
    expect(within(dialog).getByRole('button', { name: 'Move' })).toBeDisabled();
    // The first project that can still take it has the focus (gamma: a terminal can go to another host's project).
    expect(document.activeElement).toBe(within(dialog).getByRole('radio', { name: 'gamma' }));
    // The other project still takes it.
    h.move.mockResolvedValue({ ...ok, targetProjectId: 'n1' });
    fireEvent.click(within(dialog).getByRole('radio', { name: 'release' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await flush();
    expect(h.move).toHaveBeenLastCalledWith(expect.objectContaining({ targetProjectId: 'n1' }));
  });

  it.each([
    ['run-window', "The Run panel's terminal stays with its project."],
    ['exited', 'This window has ended.'],
  ] as const)('after a %s refusal the item is disabled with main’s reason', async (reason, message) => {
    h.move.mockResolvedValue({ ok: false, reason, message });
    render(<TerminalWorkspace />);
    const dialog = await openMoveDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'beta' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await within(dialog).findByRole('alert');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await openMenuFor('web');
    const item = screen.getByRole('menuitem', { name: 'Move to project…' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveAccessibleDescription(message);
  });

  it('after a first-tab refusal the item is disabled with main’s reason (asked again once the topology changes)', async () => {
    h.move.mockResolvedValue({ ok: false, reason: 'first-tab', message: 'It is the first tab of its session.' });
    render(<TerminalWorkspace />);
    const dialog = await openMoveDialog();
    fireEvent.click(within(dialog).getByRole('radio', { name: 'beta' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move' }));
    await within(dialog).findByRole('alert');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await openMenuFor('web');
    const item = screen.getByRole('menuitem', { name: 'Move to project…' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveAccessibleDescription('It is the first tab of its session.');
  });

  it('is disabled, saying why, while the project is not connected', async () => {
    h.statuses.p1 = { state: 'disconnected', since: 2 };
    render(<TerminalWorkspace />);
    await openMenuFor('web');
    const item = screen.getByRole('menuitem', { name: 'Move to project…' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveAccessibleDescription(/not connected/);
  });
});

describe('dragging a tab onto a project tab', () => {
  const startDrag = (label: string): void => {
    const tab = screen.getAllByRole('tab').find((t) => t.textContent?.includes(label))!;
    fireEvent.dragStart(tab, { dataTransfer: { setData: vi.fn(), effectAllowed: 'move' } });
  };

  it('a drop moves the window there and says so', async () => {
    h.move.mockResolvedValue(ok);
    render(<TerminalWorkspace />);
    startDrag('web');
    expect(currentWindowDrag()).toEqual({ projectId: 'p1', tabId: 'term:mux:e:w1' });
    act(() => void dropWindowOnProject('p2'));
    await flush();
    expect(h.move).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', targetProjectId: 'p2' }));
    expect(toasts().at(-1)).toMatchObject({ tone: 'success', message: 'Moved “web” to beta.' });
  });

  it('a terminal window dropped on a project of another host is moved there by main', async () => {
    h.move.mockResolvedValue({ ...ok, targetProjectId: 'p3', scopes: ['p1', 'p3\u0000local'] });
    render(<TerminalWorkspace />);
    startDrag('web');
    act(() => void dropWindowOnProject('p3'));
    await flush();
    expect(h.move).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', targetProjectId: 'p3' }));
    expect(toasts().at(-1)).toMatchObject({ tone: 'success', message: 'Moved “web” to gamma.' });
  });

  it('a harness terminal tab dropped on a project of another host is asked of main like any terminal window', async () => {
    useHarnessTabsStore.setState({
      byProject: { p1: { 'term:mux:e:w1': { harness: 'codex', sessionId: null, cwd: '/p1', title: 't', draft: '' } } },
    });
    h.move.mockResolvedValue({ ...ok, targetProjectId: 'p3', scopes: ['p1', 'p3\u0000local'] });
    render(<TerminalWorkspace />);
    startDrag('web');
    act(() => void dropWindowOnProject('p3'));
    await flush();
    expect(h.move).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'p1', targetProjectId: 'p3' }));
    expect(toasts().at(-1)).toMatchObject({ tone: 'success', message: 'Moved “web” to gamma.' });
  });

  it("a refusal from main is told with its sentence; a drop while disconnected offers Reconnect", async () => {
    h.move.mockResolvedValue({ ok: false, reason: 'legacy-primary', message: 'The recovered window stays.' });
    render(<TerminalWorkspace />);
    startDrag('web');
    act(() => void dropWindowOnProject('p2'));
    await flush();
    expect(toasts().at(-1)).toMatchObject({ tone: 'error', detail: 'The recovered window stays.' });
    expect(toasts().at(-1)!.actions).toBeUndefined();

    cleanup();
    h.statuses.p1 = { state: 'disconnected', since: 3 };
    render(<TerminalWorkspace />);
    startDrag('logs');
    act(() => void dropWindowOnProject('p2'));
    await flush();
    const t = toasts().at(-1)!;
    expect(t.detail).toMatch(/not connected/);
    t.actions![0]!.onAction();
    expect(h.reconnect).toHaveBeenCalledWith('p1');
  });

  it('a drop on a project whose terminal tabs all ended offers Choose another project, which opens the dialog', async () => {
    h.move.mockResolvedValue({ ok: false, reason: 'target-exited', message: 'Every terminal tab there has exited.' });
    render(<TerminalWorkspace />);
    startDrag('web');
    act(() => void dropWindowOnProject('p2'));
    await flush();
    const t = toasts().at(-1)!;
    expect(t).toMatchObject({ tone: 'error', detail: 'Every terminal tab there has exited.' });
    expect(t.actions!.map((a) => a.label)).toEqual(['Choose another project']);
    act(() => t.actions![0]!.onAction());
    expect(await screen.findByRole('dialog', { name: 'Move “web” to another project' })).toBeInTheDocument();
  });

  it('a drop of an ended window offers Refresh tabs, which reads its scope again', async () => {
    h.move.mockResolvedValue({ ok: false, reason: 'exited', message: 'It has ended.' });
    render(<TerminalWorkspace />);
    startDrag('web');
    act(() => void dropWindowOnProject('p2'));
    await flush();
    const t = toasts().at(-1)!;
    expect(t.actions!.map((a) => a.label)).toEqual(['Refresh tabs']);
    h.topology.mockClear();
    act(() => t.actions![0]!.onAction());
    await flush();
    expect(h.topology).toHaveBeenCalledWith('p1');
  });

  it('after a drop of the shown tab, its neighbour is shown and takes the keyboard', async () => {
    h.move.mockResolvedValue(ok);
    const focus = countTerminalFocus();
    render(<TerminalWorkspace />);
    startDrag('web');
    act(() => void dropWindowOnProject('p2'));
    await flush();
    await frames();
    expect(tabNamed('logs')).toHaveAttribute('aria-selected', 'true');
    expect(focus.count()).toBeGreaterThan(0);
    focus.off();
  });

  it('a drop that resolves while the keyboard is in the All projects area shows the neighbour without taking the keyboard', async () => {
    let resolve!: (v: unknown) => void;
    h.move.mockImplementation(() => new Promise((r) => (resolve = r)));
    const area = document.createElement('div');
    area.setAttribute(GLOBAL_AREA_ATTR, '');
    const row = document.createElement('button');
    area.append(row);
    document.body.append(area);
    try {
      render(<TerminalWorkspace />);
      startDrag('web');
      act(() => void dropWindowOnProject('p2'));
      await flush();
      // The user clicks into the docked list while the move is under way.
      row.focus();
      const focus = countTerminalFocus();
      await act(async () => resolve(ok));
      await flush();
      await frames();
      expect(tabNamed('logs')).toHaveAttribute('aria-selected', 'true');
      expect(focus.count()).toBe(0);
      expect(document.activeElement).toBe(row);
      focus.off();
    } finally {
      area.remove();
    }
  });

  it('a drop of a tab that is no longer in the strip says so', async () => {
    render(<TerminalWorkspace />);
    act(() => beginWindowDrag({ projectId: 'p1', tabId: 'term:mux:e:gone' }));
    act(() => void dropWindowOnProject('p2'));
    await flush();
    expect(h.move).not.toHaveBeenCalled();
    expect(toasts().at(-1)).toMatchObject({ tone: 'error', message: 'The window was not moved.', detail: 'That tab is no longer there.' });
  });

  it('a window drag ends when its strip unmounts, or on any drop in the page', async () => {
    const view = render(<TerminalWorkspace />);
    startDrag('web');
    expect(currentWindowDrag()).not.toBeNull();
    view.unmount();
    expect(currentWindowDrag()).toBeNull();
    render(<TerminalWorkspace />);
    startDrag('web');
    fireEvent.drop(document.body);
    expect(currentWindowDrag()).toBeNull();
  });

  it('a drop on its own project does nothing', async () => {
    render(<TerminalWorkspace />);
    startDrag('web');
    act(() => void dropWindowOnProject('p1'));
    await flush();
    expect(h.move).not.toHaveBeenCalled();
    expect(toasts()).toEqual([]);
  });
});
