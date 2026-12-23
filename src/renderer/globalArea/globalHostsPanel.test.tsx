// @vitest-environment jsdom
/**
 * The All projects area's Hosts panel, package 3 (docs/design/ui-global-area.md "What lives in the All projects
 * area"): the list half of the Hosts dialog, in a REAL area dock. Its rows come from the one host store the dialog and
 * the host chips read (fed here through the real `initHostsSync` and a stubbed bridge), each row states the host's
 * OWN state, its actions are the dialog's, and it never takes the keyboard on its own.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { HostInfo } from '@shared/hosts';
import type { ProjectInfo } from '@shared/ipc/channels';

const bridge = vi.hoisted(() => {
  const fake = {
    attention: { list: vi.fn(), dismiss: vi.fn(), clearFinished: vi.fn(), markSeen: vi.fn(), setVisible: vi.fn() },
    projects: { connect: vi.fn(), activate: vi.fn(), openDialog: vi.fn() },
    hosts: {
      list: vi.fn(),
      connect: vi.fn(),
      disconnect: vi.fn(),
      rename: vi.fn(),
      add: vi.fn(),
      previewEdit: vi.fn(),
      edit: vi.fn(),
      remove: vi.fn(),
    },
    events: { onAttention: vi.fn(), onHostsChanged: vi.fn(), onProjectsChanged: vi.fn() },
    openDiagnostics: vi.fn(),
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { useProjectsStore } from '../providerClient';
import { resetInboxForTest } from '../agent/inboxStore';
import { installFakeLocalStorage, installResizeObserverStub, removeFakeLocalStorage } from '../testing/dockviewHarness';
import { TooltipProvider } from '../ui';
import { HostsDialog } from '../hosts/HostsDialog';
import { initHostsSync, useHostsStore } from '../hosts/hostsStore';
import { LayoutMenu } from '../shell/LayoutMenu';
import { resetInboxOpenForTest } from '../attention/inboxOpenStore';
import { useWorkspaceControlsStore } from '../workspace/workspaceControlsStore';
import { __resetPanelFocusForTest, focusPanelForce } from '../workspace/panelFocus';
import { GlobalPanelIds } from '../workspace/panelIds';
import { resetUnifiedSelectForTest } from '../workspace/unifiedTabNav';
import { useScopeStatusStore } from '../windows/scopeStatusStore';
import { WindowBody } from './WindowBody';
import { resetAreaFocusForTest } from './areaFocus';
import { globalAreaApiForTest } from './GlobalArea';
import { resetGlobalArea, resetGlobalAreaForTest, showGlobalArea, toggleGlobalPanel, useGlobalAreaStore } from './globalAreaStore';
import { GLOBAL_AREA_KEY, readGlobalAreaRecord, saveGlobalAreaRecord } from './record';

const project = (id: string, label: string, connection: ProjectInfo['connection']): ProjectInfo =>
  ({ id, label, kind: connection.kind, connection, createdAt: '', lastActiveAt: null, runCommand: null }) as ProjectInfo;

const remoteHost = (over: Partial<HostInfo> = {}): HostInfo => ({
  hostId: 'h1',
  kind: 'remote',
  name: 'build',
  named: false,
  shortCode: 'bui',
  hue: 2,
  address: 'dev@build:22',
  addressFields: { user: 'dev', host: 'build', port: 22 },
  target: 'dev@build.example.com:22',
  identityFile: null,
  state: 'connected',
  detail: null,
  since: null,
  projectIds: ['p1', 'p2'],
  uses: { windows: 0, orphanWindows: 0, pins: 0, notes: 0 },
  added: false,
  ...over,
});

const localHost: HostInfo = {
  hostId: 'local',
  kind: 'local',
  name: 'This computer',
  named: false,
  shortCode: 'loc',
  hue: null,
  address: null,
  addressFields: null,
  target: null,
  identityFile: null,
  state: 'connected',
  detail: null,
  since: null,
  projectIds: ['p3'],
  uses: null,
  added: false,
};

let storage: Map<string, string>;
/** The `evt:hosts-changed` listener the real sync registered. */
let hostsChanged: () => void;
let stopSync: () => void;

beforeEach(() => {
  storage = installFakeLocalStorage();
  installResizeObserverStub();
  for (const fn of [...Object.values(bridge.attention), ...Object.values(bridge.hosts), ...Object.values(bridge.events)]) {
    fn.mockReset();
  }
  for (const fn of Object.values(bridge.attention)) fn.mockResolvedValue(undefined);
  bridge.events.onAttention.mockReturnValue(() => {});
  bridge.events.onProjectsChanged.mockReturnValue(() => {});
  bridge.events.onHostsChanged.mockImplementation((cb: () => void) => {
    hostsChanged = cb;
    return () => {};
  });
  bridge.hosts.list.mockResolvedValue([localHost, remoteHost()]);
  __resetPanelFocusForTest();
  resetAreaFocusForTest();
  resetInboxForTest();
  resetInboxOpenForTest();
  resetUnifiedSelectForTest();
  resetGlobalAreaForTest();
  useHostsStore.setState({ hosts: [], load: 'idle', error: null, dialogOpen: false });
  useScopeStatusStore.setState({ byScope: {} });
  useProjectsStore.setState({
    projects: [
      project('p1', 'api', { kind: 'remote', host: 'build', user: 'dev', port: 22, remotePath: '/srv/api' }),
      project('p2', 'web', { kind: 'remote', host: 'build', user: 'dev', port: 22, remotePath: '/srv/web' }),
      project('p3', 'notes', { kind: 'local', rootPath: '/notes' }),
    ],
    activeId: 'p3',
    activate: vi.fn(async (id: string) => useProjectsStore.setState({ activeId: id })),
  });
  useWorkspaceControlsStore.setState({ available: false, openPanels: [], focusActivePanel: vi.fn() });
});

afterEach(() => {
  cleanup();
  stopSync?.();
  useProjectsStore.setState({ projects: [], activeId: null });
  removeFakeLocalStorage();
});

const flush = async (): Promise<void> => {
  for (let i = 0; i < 6; i += 1) await act(async () => Promise.resolve());
};

function Shell(): JSX.Element {
  return (
    <TooltipProvider>
      <header>
        <LayoutMenu />
      </header>
      <WindowBody>
        <button type="button" data-testid="project-control">
          in the project
        </button>
      </WindowBody>
      <HostsDialog />
    </TooltipProvider>
  );
}

const area = (): HTMLElement => document.querySelector<HTMLElement>('[data-global-area]')!;
const panel = (): HTMLElement => area().querySelector<HTMLElement>('[data-hosts-panel]')!;
const rows = (): HTMLElement[] => [...panel().querySelectorAll<HTMLElement>('[data-host-row]')];
const row = (hostId: string): HTMLElement => panel().querySelector<HTMLElement>(`[data-host-row="${hostId}"]`)!;
const projectControl = (): HTMLElement => screen.getByTestId('project-control');

/** Start the app's host sync and show the area with the Hosts panel (the keyboard unmoved). */
async function startWithHosts(): Promise<void> {
  stopSync = initHostsSync();
  render(<Shell />);
  act(() => toggleGlobalPanel(GlobalPanelIds.hosts));
  await flush();
}

describe('the Hosts panel in the area', () => {
  it('is offered in the Layout menu; choosing it opens it in the area without moving the keyboard, again closes it', async () => {
    stopSync = initHostsSync();
    render(<Shell />);
    projectControl().focus();
    fireEvent.keyDown(screen.getByRole('button', { name: /^Layout/ }), { key: 'Enter' });
    const menu = screen.getByRole('menu', { name: 'Layout' });
    const item = within(menu).getByRole('menuitemcheckbox', { name: 'Hosts' });
    // The default arrangement stays Attention only.
    expect(item).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(item);
    await flush();
    expect(useGlobalAreaStore.getState().shown).toBe(true);
    expect(useGlobalAreaStore.getState().openPanels).toEqual([GlobalPanelIds.attention, GlobalPanelIds.hosts]);
    // Hosts is its group's visible tab, so the docked Attention list is not on screen.
    expect(useGlobalAreaStore.getState().attentionVisible).toBe(false);
    expect(rows().map((r) => r.getAttribute('data-host-row'))).toEqual(['local', 'h1']);
    expect(area()).not.toContainElement(document.activeElement as HTMLElement);
    act(() => toggleGlobalPanel(GlobalPanelIds.hosts));
    await flush();
    expect(useGlobalAreaStore.getState().openPanels).toEqual([GlobalPanelIds.attention]);
    expect(area().querySelector('[data-hosts-panel]')).toBeNull();
  });

  it('is saved in the one area value only, restored after a restart, and Reset gives Attention alone', async () => {
    saveGlobalAreaRecord({ futureField: 7 } as never);
    await startWithHosts();
    act(() => globalAreaApiForTest()!.layout(340, 600));
    act(() => void globalAreaApiForTest()!.addGroup());
    await flush();
    const saved = JSON.parse(storage.get(GLOBAL_AREA_KEY)!) as { arrangement: { panels: object }; futureField: number };
    expect(Object.keys(saved.arrangement.panels).sort()).toEqual([GlobalPanelIds.attention, GlobalPanelIds.hosts].sort());
    // Unknown fields are kept; no other key is written (no settings key, no project layout).
    expect(saved.futureField).toBe(7);
    expect([...storage.keys()]).toEqual([GLOBAL_AREA_KEY]);
    // A restart restores it.
    cleanup();
    resetGlobalAreaForTest();
    render(<Shell />);
    expect(useGlobalAreaStore.getState().openPanels.sort()).toEqual([GlobalPanelIds.attention, GlobalPanelIds.hosts].sort());
    act(() => showGlobalArea());
    await flush();
    expect(area().querySelector('[data-hosts-panel]')).not.toBeNull();
    act(() => resetGlobalArea());
    await flush();
    expect(useGlobalAreaStore.getState().openPanels).toEqual([GlobalPanelIds.attention]);
    expect(area().querySelector('[data-hosts-panel]')).toBeNull();
  });
});

describe('rows', () => {
  it('one row per host from the host store: chip, name, address, state in words, the projects and windows that use it', async () => {
    bridge.hosts.list.mockResolvedValue([
      { ...localHost, windowProjectIds: ['p1'] },
      remoteHost({ state: 'failed', detail: 'connection refused', windowProjectIds: ['p3'] }),
    ]);
    await startWithHosts();
    const remote = row('h1');
    expect(remote).toHaveAccessibleName('build, Failed · connection refused');
    // The state is said in words and drawn on the chip with its mark, never by colour alone.
    expect(within(remote).getByRole('img', { name: 'host build, failed' })).toHaveTextContent('!bui');
    expect(remote.querySelector('[data-host-state-text]')).toHaveTextContent('Failed · connection refused');
    expect(remote.querySelector('[data-host-address]')).toHaveTextContent('dev@build:22 → dev@build.example.com:22');
    expect(remote.querySelector('[data-host-projects]')).toHaveTextContent('2 projects: api, web');
    expect(remote.querySelector('[data-host-window-projects]')).toHaveTextContent('Windows of other projects: notes');
    const local = row('local');
    expect(local).toHaveAccessibleName('This computer, Always available');
    expect(local.querySelector('[data-host-projects]')).toHaveTextContent('1 project: notes');
    expect(local.querySelector('[data-host-window-projects]')).toHaveTextContent('Windows of other projects: api');
    // This computer has no connection action.
    expect(within(local).queryByRole('button', { name: /Connect|Disconnect|Reconnect/ })).toBeNull();
    expect(panel().querySelector('[data-hosts-count]')).toHaveTextContent('2 hosts');
    // A labelled list; outcomes are announced politely.
    expect(within(panel()).getByRole('list', { name: 'Hosts' })).toContainElement(remote);
    expect(panel().querySelector('[data-hosts-announcement]')).toHaveAttribute('aria-live', 'polite');
  });

  it('states the host’s own state: an attachment’s status, the active project and a switch change no row', async () => {
    await startWithHosts();
    const before = panel().innerHTML;
    act(() =>
      useScopeStatusStore.getState().apply({
        scopeId: 'p3\0h1',
        projectId: 'p3',
        hostId: 'h1',
        status: { state: 'failed', since: '2026-01-01T00:00:00Z', detail: 'gone' },
      } as never),
    );
    act(() => useProjectsStore.setState({ activeId: 'p1' }));
    await flush();
    expect(row('h1')).toHaveAccessibleName('build, Connected');
    expect(panel().innerHTML).toBe(before);
    // No scope id is ever shown.
    expect(panel().textContent).not.toContain('\0');
  });

  it('a host reconnecting updates its row while another project is active, and the keyboard stays where it is', async () => {
    await startWithHosts();
    projectControl().focus();
    expect(useProjectsStore.getState().activeId).toBe('p3');
    bridge.hosts.list.mockResolvedValue([localHost, remoteHost({ state: 'reconnecting' })]);
    act(() => hostsChanged());
    await flush();
    expect(row('h1')).toHaveAttribute('data-host-state', 'reconnecting');
    expect(row('h1').querySelector('[data-host-state-text]')).toHaveTextContent('Reconnecting…');
    expect(within(row('h1')).getByRole('button', { name: 'build: Connecting…' })).toHaveAttribute('aria-disabled', 'true');
    bridge.hosts.list.mockResolvedValue([localHost, remoteHost({ state: 'connected' })]);
    act(() => hostsChanged());
    await flush();
    expect(row('h1').querySelector('[data-host-state-text]')).toHaveTextContent('Connected');
    expect(document.activeElement).toBe(projectControl());
  });
});

describe('states', () => {
  it('shows the list from the store at once, before any read answers', async () => {
    bridge.hosts.list.mockReturnValue(new Promise(() => {}));
    useHostsStore.setState({ hosts: [remoteHost()], load: 'ready' });
    render(<Shell />);
    act(() => toggleGlobalPanel(GlobalPanelIds.hosts));
    await flush();
    expect(rows().map((r) => r.getAttribute('data-host-row'))).toEqual(['h1']);
  });

  it('loading until the first read, then the hosts', async () => {
    let answer!: (hosts: HostInfo[]) => void;
    bridge.hosts.list.mockReturnValue(new Promise((r) => (answer = r)));
    await startWithHosts();
    expect(within(panel()).getByRole('status')).toHaveTextContent('Reading hosts…');
    await act(async () => answer([remoteHost()]));
    await flush();
    expect(rows()).toHaveLength(1);
  });

  it('"No hosts yet" offers the Hosts dialog, where adding happens', async () => {
    bridge.hosts.list.mockResolvedValue([]);
    await startWithHosts();
    expect(within(panel()).getByRole('status')).toHaveTextContent('No hosts yet');
    fireEvent.click(within(panel()).getByRole('button', { name: 'Open Hosts…' }));
    expect(useHostsStore.getState().dialogOpen).toBe(true);
  });

  it('a read error with no list shows the reason and Retry; a failed re-read keeps the rows and says so', async () => {
    bridge.hosts.list.mockRejectedValueOnce(new Error('store unreadable'));
    await startWithHosts();
    expect(within(panel()).getByRole('alert')).toHaveTextContent('Could not read the hosts');
    expect(within(panel()).getByRole('alert')).toHaveTextContent('store unreadable');
    fireEvent.click(within(panel()).getByRole('button', { name: 'Retry' }));
    await flush();
    expect(rows()).toHaveLength(2);
    bridge.hosts.list.mockRejectedValueOnce(new Error('busy'));
    act(() => hostsChanged());
    await flush();
    expect(rows()).toHaveLength(2);
    expect(within(panel()).getByRole('alert')).toHaveTextContent('Could not refresh the hosts: busy');
  });
});

describe('actions', () => {
  it('Connect connects the host by its id; a project that fails is named in the row', async () => {
    bridge.hosts.list.mockResolvedValue([remoteHost({ state: 'disconnected' })]);
    bridge.hosts.connect.mockResolvedValue({ hostId: 'h1', failures: [{ projectId: 'p2', message: 'no route' }] });
    await startWithHosts();
    fireEvent.click(within(row('h1')).getByRole('button', { name: 'Connect build' }));
    await flush();
    expect(bridge.hosts.connect).toHaveBeenCalledWith('h1');
    expect(within(row('h1')).getByRole('alert')).toHaveTextContent('Could not connect web: no route');
    expect(panel().querySelector('[data-hosts-announcement]')).toHaveTextContent('build: connect failed for web');
  });

  it('a failed host offers Reconnect, with its reason', async () => {
    bridge.hosts.list.mockResolvedValue([remoteHost({ state: 'failed', detail: 'timed out' })]);
    bridge.hosts.connect.mockResolvedValue({ hostId: 'h1', failures: [] });
    await startWithHosts();
    fireEvent.click(within(row('h1')).getByRole('button', { name: 'Reconnect build' }));
    await flush();
    expect(bridge.hosts.connect).toHaveBeenCalledWith('h1');
    expect(panel().querySelector('[data-hosts-announcement]')).toHaveTextContent('Connected build');
  });

  it('Disconnect says what it does first, with Keep connected focused; Disconnect then disconnects', async () => {
    bridge.hosts.disconnect.mockResolvedValue({ hostId: 'h1', failures: [] });
    await startWithHosts();
    const action = within(row('h1')).getByRole('button', { name: 'Disconnect build' });
    action.focus();
    fireEvent.click(action);
    expect(row('h1').querySelector('[data-host-disconnect-note]')).toHaveTextContent('Its 2 projects disconnect');
    expect(document.activeElement).toBe(within(row('h1')).getByRole('button', { name: 'Keep build connected' }));
    expect(bridge.hosts.disconnect).not.toHaveBeenCalled();
    fireEvent.click(within(row('h1')).getByRole('button', { name: 'Disconnect' }));
    await flush();
    expect(bridge.hosts.disconnect).toHaveBeenCalledWith('h1');
  });

  it('Manage hosts… opens the Hosts dialog (adding and editing stay there); the panel offers neither', async () => {
    await startWithHosts();
    expect(within(panel()).queryByRole('button', { name: /^Rename|^Edit the address|^Remove|Add host/ })).toBeNull();
    fireEvent.click(within(panel()).getByRole('button', { name: 'Manage hosts…' }));
    await flush();
    expect(useHostsStore.getState().dialogOpen).toBe(true);
    expect(screen.getByRole('dialog', { name: 'Hosts' })).toBeInTheDocument();
  });
});

describe('the keyboard', () => {
  it('moving the keyboard into the panel lands on the current row; the list is one Tab stop; arrows, Home and End move', async () => {
    bridge.hosts.list.mockResolvedValue([localHost, remoteHost(), remoteHost({ hostId: 'h2', name: 'ci', shortCode: 'ci' })]);
    await startWithHosts();
    projectControl().focus();
    act(() => focusPanelForce(GlobalPanelIds.hosts));
    expect(document.activeElement).toBe(row('local'));
    expect(rows().map((r) => r.tabIndex)).toEqual([0, -1, -1]);
    fireEvent.keyDown(row('local'), { key: 'ArrowDown' });
    expect(document.activeElement).toBe(row('h1'));
    expect(rows().map((r) => r.tabIndex)).toEqual([-1, 0, -1]);
    fireEvent.keyDown(row('h1'), { key: 'End' });
    expect(document.activeElement).toBe(row('h2'));
    fireEvent.keyDown(row('h2'), { key: 'ArrowUp' });
    expect(document.activeElement).toBe(row('h1'));
    fireEvent.keyDown(row('h1'), { key: 'Home' });
    expect(document.activeElement).toBe(row('local'));
    // Keys inside a row's controls are theirs.
    const logs = within(row('h1')).getByRole('button', { name: /^Show in Logs: build$/ });
    logs.focus();
    fireEvent.keyDown(logs, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(logs);
    // Focus elsewhere in the panel is not moved by a second request.
    act(() => focusPanelForce(GlobalPanelIds.hosts));
    expect(document.activeElement).toBe(logs);
  });

  it('a row that leaves the list while it has the keyboard gives it to the list, not the page', async () => {
    await startWithHosts();
    row('h1').focus();
    bridge.hosts.list.mockResolvedValue([localHost]);
    act(() => hostsChanged());
    await flush();
    expect(document.activeElement).not.toBe(document.body);
    expect(area()).toContainElement(document.activeElement as HTMLElement);
  });

  it('a row the keyboard left for the page (a click on nothing) does not take it back when the host leaves the list', async () => {
    await startWithHosts();
    row('h1').focus();
    act(() => row('h1').blur());
    expect(document.activeElement).toBe(document.body);
    // Let the blur's microtask run while the row is still there.
    await flush();
    bridge.hosts.list.mockResolvedValue([localHost]);
    act(() => hostsChanged());
    await flush();
    expect(panel().querySelector('[data-host-row="h1"]')).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  it('an action clicked with the keyboard elsewhere does not pull the keyboard into the row when it settles', async () => {
    bridge.hosts.list.mockResolvedValue([remoteHost({ state: 'disconnected' })]);
    let settle!: (v: unknown) => void;
    bridge.hosts.connect.mockReturnValue(new Promise((r) => (settle = r)));
    await startWithHosts();
    projectControl().focus();
    fireEvent.click(within(row('h1')).getByRole('button', { name: 'Connect build' }));
    await flush();
    await act(async () => settle({ hostId: 'h1', failures: [] }));
    await flush();
    expect(bridge.hosts.connect).toHaveBeenCalledWith('h1');
    expect(document.activeElement).toBe(projectControl());
  });

  it('a focus move the action asked for is dropped when the action goes away, so its return takes nothing', async () => {
    bridge.hosts.list.mockResolvedValue([remoteHost({ state: 'disconnected' })]);
    let settle!: (v: unknown) => void;
    bridge.hosts.connect.mockReturnValue(new Promise((r) => (settle = r)));
    await startWithHosts();
    const action = within(row('h1')).getByRole('button', { name: 'Connect build' });
    action.focus();
    // In one render: the click asks for the keyboard back on the action, and the host loses its projects (no action).
    act(() => {
      fireEvent.click(action);
      useHostsStore.setState({ hosts: [remoteHost({ state: 'disconnected', projectIds: [] })] });
    });
    expect(within(row('h1')).queryByRole('button', { name: /Connect/ })).toBeNull();
    // The user goes elsewhere; later the projects come back and the connect settles.
    projectControl().focus();
    bridge.hosts.list.mockResolvedValue([remoteHost({ state: 'disconnected' })]);
    act(() => useHostsStore.setState({ hosts: [remoteHost({ state: 'disconnected' })] }));
    await act(async () => settle({ hostId: 'h1', failures: [] }));
    await flush();
    expect(within(row('h1')).getByRole('button', { name: 'Connect build' })).toBeInTheDocument();
    expect(document.activeElement).toBe(projectControl());
  });

  it('the panel never takes the keyboard on its own: showing it, an update or a project switch leaves it in the project', async () => {
    stopSync = initHostsSync();
    render(<Shell />);
    projectControl().focus();
    act(() => showGlobalArea({ panel: GlobalPanelIds.hosts }));
    await flush();
    expect(area().querySelector('[data-hosts-panel]')).not.toBeNull();
    bridge.hosts.list.mockResolvedValue([localHost, remoteHost({ state: 'failed', detail: 'x' })]);
    act(() => hostsChanged());
    act(() => useProjectsStore.setState({ activeId: 'p1' }));
    await flush();
    expect(document.activeElement).toBe(projectControl());
    expect(readGlobalAreaRecord().shown).toBe(true);
  });
});
