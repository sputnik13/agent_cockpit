// @vitest-environment jsdom
/**
 * One Status per Presence on the surfaces that show it: the status bar, the host list beside it, the project tab
 * and the offline card (docs/ARCHITECTURE.md "One Status per Presence"). Real stores throughout; main is the
 * hoisted bridge. A project on three hosts with one of them down: only that host reads as down, the project tab
 * says so, and Reconnect from any surface is the same call for that host only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

const api = vi.hoisted(() => {
  const fake = {
    windows: { create: vi.fn(), listTerminals: vi.fn(), onChanged: vi.fn(() => () => {}) },
    events: {},
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import type { ProjectInfo } from '@shared/ipc/channels';
import type { ConnectionState, ConnectionStatus } from '@shared/providers/types';
import type { TerminalWindowInfo } from '@shared/windows';
import { terminalScopeId } from '@shared/hostProject/scope';
import { usePresenceStore, useProjectsStore } from '../providerClient';
import { useHostsStore } from '../hosts';
import { TooltipProvider } from '../ui';
import { resetInboxForTest } from '../agent/inboxStore';
import { useActiveTabPlaceStore } from '../presence/activeTabPlaceStore';
import { useTerminalWindowsStore } from '../windows/terminalWindowsStore';
import { useWaitingTabsStore } from '../windows/waitingTabsStore';
import { applyScopeStatus } from '../windows/scopeStatusStore';
import { OfflineCard } from '../windows/OfflineCard';
import { reconnectPresence } from '../presence/reconnect';
import { localProject, seedProjects } from '../testing/locationFixtures';
import { installFakeLocalStorage, removeFakeLocalStorage } from '../testing/dockviewHarness';
import { resetWelcomeForTest } from './welcomeStore';
import { ProjectTabs } from './ProjectTabs';
import { StatusRegion } from './StatusRegion';

const st = (state: ConnectionState, detail?: string): ConnectionStatus =>
  ({ state, since: `t-${state}`, ...(detail ? { detail } : {}) }) as ConnectionStatus;
const scope = (projectId: string, hostId: string, home = 'local'): string => terminalScopeId(projectId, hostId, home) as string;
const host = (hostId: string, name: string, state: ConnectionState = 'connected') =>
  ({ hostId, name, shortCode: name.slice(0, 3), hue: 2, address: `me@${name}:22`, detail: null, since: null, state }) as never;
const rec = (projectId: string, id: string, hostId: string, directory: string): TerminalWindowInfo => ({
  id,
  projectId,
  kind: 'terminal',
  hostId,
  directory,
  backendRef: `key-${id}`,
  title: null,
  scopeId: scope(projectId, hostId),
});
const remoteProject = (id: string, hostId: string, root: string): ProjectInfo =>
  ({
    ...localProject(id, root),
    kind: 'remote',
    connection: { kind: 'remote', host: `${hostId}.example`, user: 'me', port: 22, remotePath: root },
    home: { hostId, root },
  }) as ProjectInfo;
const otherHost = (projectId: string, hostId: string, state: ConnectionState, detail?: string): void =>
  applyScopeStatus({ scopeId: scope(projectId, hostId), projectId, hostId, status: st(state, detail) });

/** p1: this computer (its folder), build-box and gpu-box. p2: this computer and build-box. */
beforeEach(() => {
  installFakeLocalStorage();
  resetWelcomeForTest();
  resetInboxForTest();
  api.windows.create.mockReset().mockResolvedValue({ ok: false, reason: 'host-not-connected', message: 'build-box could not be reached.' });
  api.windows.listTerminals.mockReset().mockResolvedValue([]);
  useHostsStore.setState({ hosts: [host('h2', 'build-box', 'connected'), host('h3', 'gpu-box', 'connected')] });
  seedProjects([localProject('p1', '/repo/one'), localProject('p2', '/repo/two')], 'p1');
  useTerminalWindowsStore.setState({
    byProject: { p1: [rec('p1', 'r1', 'h2', '/srv/app'), rec('p1', 'r2', 'h3', '/data/run')], p2: [rec('p2', 'r3', 'h2', '/srv/two')] },
    opened: {},
  });
  useWaitingTabsStore.setState({ byProject: {} });
  useActiveTabPlaceStore.setState({ byProject: {} });
  usePresenceStore.setState({ statuses: { p1: st('connected'), p2: st('connected') } });
  otherHost('p1', 'h2', 'disconnected', 'connection reset');
  otherHost('p1', 'h3', 'connected');
  otherHost('p2', 'h2', 'connected');
});
afterEach(() => {
  cleanup();
  removeFakeLocalStorage();
});

const bar = (): void => void render(<StatusRegion />, { wrapper: TooltipProvider });
const hostRow = (hostId: string): HTMLElement => document.querySelector(`[data-host-row="${hostId}"]`) as HTMLElement;
const reconnects = (): unknown[] => api.windows.create.mock.calls.map(([req]) => req);

describe('the host list beside the status bar', () => {
  it('lists every host the project uses, each with THIS project’s own state there, and offers Reconnect only where it is down', () => {
    bar();
    const list = screen.getByRole('group', { name: 'Hosts this project uses' });
    expect([...list.querySelectorAll('[data-host-row]')].map((r) => [r.getAttribute('data-host-row'), r.getAttribute('data-host-row-state')])).toEqual([
      ['local', 'connected'],
      ['h2', 'disconnected'],
      ['h3', 'connected'],
    ]);
    expect(within(hostRow('h2')).getByRole('button', { name: 'Reconnect build-box' })).toBeInTheDocument();
    expect(within(hostRow('local')).queryByRole('button', { name: /Reconnect/ })).toBeNull();
    expect(within(hostRow('h3')).queryByRole('button', { name: /Reconnect/ })).toBeNull();
  });

  it('the state is the shown project’s presence, never another project’s on the same host or the host link’s', () => {
    // build-box is up for p2 (and its link is connected in the hosts store) while p1's own presence there is down.
    bar();
    expect(hostRow('h2').getAttribute('data-host-row-state')).toBe('disconnected');
    act(() => {
      useProjectsStore.setState({ activeId: 'p2' });
      seedProjects(useProjectsStore.getState().projects, 'p2');
    });
    expect(hostRow('h2').getAttribute('data-host-row-state')).toBe('connected');
    expect(hostRow('h3')).toBeNull();
    // A change of p1's presence while p2 is shown moves nothing in p2's list.
    act(() => otherHost('p1', 'h2', 'failed'));
    expect(hostRow('h2').getAttribute('data-host-row-state')).toBe('connected');
  });

  it('Reconnect in a row reaches that host only: one connect-only request naming the project, the host and its folder there', async () => {
    bar();
    fireEvent.click(within(hostRow('h2')).getByRole('button', { name: 'Reconnect build-box' }));
    await waitFor(() => expect(api.windows.create).toHaveBeenCalledTimes(1));
    expect(reconnects()).toEqual([{ projectId: 'p1', hostId: 'h2', kind: 'terminal', directory: '/srv/app', connectOnly: true }]);
    // Main's refusal is said for that row.
    await waitFor(() => expect(within(hostRow('h2')).getByRole('alert')).toHaveTextContent('build-box: build-box could not be reached.'));
  });

  it('a project on one host has no list (the line beside it says it all)', () => {
    useTerminalWindowsStore.setState({ byProject: {}, opened: {} });
    usePresenceStore.setState({ statuses: { p1: st('connected') } });
    bar();
    expect(screen.queryByRole('group', { name: 'Hosts this project uses' })).toBeNull();
  });

  it('one presence going down changes no other presence’s row', () => {
    bar();
    const before = { local: hostRow('local').outerHTML, h2: hostRow('h2').outerHTML };
    act(() => otherHost('p1', 'h3', 'failed', 'gone'));
    expect(hostRow('h3').getAttribute('data-host-row-state')).toBe('failed');
    expect(hostRow('local').outerHTML).toBe(before.local);
    expect(hostRow('h2').outerHTML).toBe(before.h2);
    expect(usePresenceStore.getState().statuses.p1?.state).toBe('connected');
    expect(usePresenceStore.getState().statuses[scope('p2', 'h2')]?.state).toBe('connected');
  });
});

describe('the status bar line: the shown tab’s host, folder and presence', () => {
  it('with no tab published it is the project’s own folder and its own presence', () => {
    bar();
    const region = document.querySelector('[data-testid="status-region"], footer, [data-status-region]') ?? document.body;
    expect(region.querySelector('[data-status-folder]')).toHaveTextContent('/repo/one');
    expect(region.querySelector('[data-status-tab]')).toBeNull();
    expect(region.querySelector('[data-presence-state]')).toHaveAttribute('data-presence-state', 'connected');
  });

  it('reads "project · tab · host folder" for the tab the project’s workspace published, with that host’s state and Reconnect', async () => {
    useActiveTabPlaceStore.getState().set('p1', { label: 'logs', hostId: 'h2', directory: '/srv/app' });
    bar();
    expect(document.querySelector('[data-status-tab]')).toHaveTextContent('logs');
    expect(document.querySelector('[data-status-folder]')).toHaveTextContent('/srv/app');
    // The tab's host is down for this project although the project's own folder is connected.
    const line = document.querySelector('[data-presence-state]')!;
    expect(line).toHaveAttribute('data-presence-state', 'disconnected');
    expect(line).toHaveTextContent('not connected');
    const reconnect = screen.getAllByRole('button', { name: 'Reconnect build-box' })[0]!;
    fireEvent.click(reconnect);
    await waitFor(() => expect(api.windows.create).toHaveBeenCalledTimes(1));
    expect(reconnects()).toEqual([{ projectId: 'p1', hostId: 'h2', kind: 'terminal', directory: '/srv/app', connectOnly: true }]);
  });

  it('another project’s published tab is never shown for this one', () => {
    useActiveTabPlaceStore.getState().set('p2', { label: 'theirs', hostId: 'h2', directory: '/srv/two' });
    bar();
    expect(document.querySelector('[data-status-tab]')).toBeNull();
    expect(document.querySelector('[data-status-folder]')).toHaveTextContent('/repo/one');
  });

  it('the project folder’s presence of a remote project offers Disconnect (after a confirm); a local one and another host’s do not', () => {
    const disconnect = vi.fn(async () => undefined);
    seedProjects([remoteProject('r1', 'h2', '/srv/far')], 'r1');
    useProjectsStore.setState({ disconnect } as never);
    useTerminalWindowsStore.setState({ byProject: {}, opened: {} });
    usePresenceStore.setState({ statuses: { r1: st('connected') } });
    bar();
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect build-box' }));
    expect(disconnect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));
    expect(disconnect).toHaveBeenCalledWith('r1');
    cleanup();
    // A local project's own presence and a presence on another host: no Disconnect here.
    seedProjects([localProject('p1', '/repo/one')], 'p1');
    usePresenceStore.setState({ statuses: { p1: st('connected'), [scope('p1', 'h3')]: st('connected') } });
    useActiveTabPlaceStore.getState().set('p1', { label: 'run', hostId: 'h3', directory: '/data/run' });
    bar();
    expect(screen.queryByRole('button', { name: /^Disconnect/ })).toBeNull();
  });
});

describe('the project tab', () => {
  const tabs = (): void => void render(<ProjectTabs />, { wrapper: TooltipProvider });
  const tabOf = (label: string): HTMLElement => screen.getAllByRole('tab').find((t) => t.textContent?.includes(label))!;

  it('one host of three down: the tab shows the badge naming that host, and the dot is every presence together', () => {
    tabs();
    const badge = tabOf('p1').querySelector('[data-project-host-badge]')!;
    expect(badge).toHaveAttribute('data-project-host-badge', '1');
    expect(badge).toHaveTextContent('! host');
    expect(badge).toHaveAttribute('title', 'build-box not connected (1 of 3 hosts)');
    expect(tabOf('p1').querySelector('.rounded-full.bg-warn')).not.toBeNull();
    // The other project uses the same host and is connected there: no badge.
    expect(tabOf('p2').querySelector('[data-project-host-badge]')).toBeNull();
    expect(tabOf('p2').querySelector('.rounded-full.bg-added')).not.toBeNull();
  });

  it('the badge follows the project’s OWN presences whichever project is shown', () => {
    tabs();
    act(() => {
      seedProjects(useProjectsStore.getState().projects, 'p2');
    });
    expect(tabOf('p1').querySelector('[data-project-host-badge]')).not.toBeNull();
    expect(tabOf('p2').querySelector('[data-project-host-badge]')).toBeNull();
    act(() => otherHost('p1', 'h2', 'connected'));
    expect(tabOf('p1').querySelector('[data-project-host-badge]')).toBeNull();
    act(() => otherHost('p2', 'h2', 'failed', 'gone'));
    expect(tabOf('p2').querySelector('[data-project-host-badge]')).toHaveTextContent('! host');
    expect(tabOf('p1').querySelector('[data-project-host-badge]')).toBeNull();
  });
});

describe('the offline card: the same card and the same Reconnect for every presence', () => {
  it('the project folder’s presence and another host’s render the same card from their own status', () => {
    usePresenceStore.setState((s) => ({ statuses: { ...s.statuses, p1: st('failed', 'auth refused') } }));
    const { unmount } = render(<OfflineCard hostId="local" scopeId="p1" onReconnect={async () => null} others={[]} />);
    const own = screen.getByRole('group');
    expect(own).toHaveTextContent('auth refused');
    expect(own).not.toHaveTextContent('connection reset');
    expect(within(own).getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
    unmount();
    render(<OfflineCard hostId="h2" scopeId={scope('p1', 'h2')} onReconnect={async () => null} others={[]} />);
    const other = screen.getByRole('group', { name: 'build-box is offline' });
    expect(other).toHaveTextContent('connection reset');
    expect(other).not.toHaveTextContent('auth refused');
    expect(within(other).getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
  });

  it('Reconnect is one call for both kinds of presence: connect-only, naming the project and the host', async () => {
    await reconnectPresence('p1', 'local', '/repo/one');
    await reconnectPresence('p1', 'h2', '/srv/app');
    expect(reconnects()).toEqual([
      { projectId: 'p1', hostId: 'local', kind: 'terminal', directory: '/repo/one', connectOnly: true },
      { projectId: 'p1', hostId: 'h2', kind: 'terminal', directory: '/srv/app', connectOnly: true },
    ]);
  });
});
