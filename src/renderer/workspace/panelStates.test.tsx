// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useProjectsStore, useSessionStore } from '@renderer/providerClient';
import { useHostsStore } from '@renderer/hosts/hostsStore';
import { localProject, seedProjects } from '@renderer/testing/locationFixtures';

const { reconnectPresence } = vi.hoisted(() => ({ reconnectPresence: vi.fn(async () => null) }));
vi.mock('@renderer/presence/reconnect', () => ({ reconnectPresence }));

import {
  NoProjectState,
  OfflineState,
  ShownConnectingState,
  ShownOfflineState,
  shownIsConnecting,
  shownIsOffline,
  useShownConnecting,
  useShownOffline,
  type ShownOffline,
} from './panelStates';

afterEach(() => cleanup());

describe('panel states', () => {
  it('no project open says what the panel is for', () => {
    render(<NoProjectState detail="Open a project to see its tasks." />);
    const block = screen.getByRole('status');
    expect(block).toHaveTextContent('No project open');
    expect(block).toHaveTextContent('Open a project to see its tasks.');
  });

  it('offline names the project, says nothing is shown, and Reconnect reconnects that project', () => {
    const original = useProjectsStore.getState();
    const reconnect = vi.fn().mockResolvedValue(undefined);
    useProjectsStore.setState({ projects: [{ id: 'p1', label: 'dev box' }] as never, reconnect });
    try {
      useSessionStore.getState().setStatus('p1', { state: 'disconnected', since: new Date().toISOString() });
      const { rerender } = render(<OfflineState projectId="p1" what="its changes" />);
      expect(screen.getByRole('status')).toHaveTextContent('dev box is disconnected');
      expect(screen.getByRole('status')).toHaveTextContent('Reconnect to see its changes. Nothing is shown rather than old data.');
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
      expect(reconnect).toHaveBeenCalledWith('p1');
      useSessionStore.getState().setStatus('p1', { state: 'failed', since: new Date().toISOString() });
      rerender(<OfflineState projectId="p1" what="its changes" />);
      expect(screen.getByRole('status')).toHaveTextContent('dev box could not connect');
    } finally {
      useProjectsStore.setState({ projects: original.projects, reconnect: original.reconnect });
    }
  });
  it('Show in Logs opens a remote project\'s host problems, else the project\'s own (package 15)', () => {
    const original = useProjectsStore.getState();
    const openDiagnostics = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { api: unknown }).api = { openDiagnostics };
    useProjectsStore.setState({
      projects: [
        { id: 'p1', label: 'dev box', connection: { kind: 'remote' } },
        { id: 'p2', label: 'here', connection: { kind: 'local' } },
      ] as never,
    });
    useHostsStore.setState({ hosts: [{ hostId: 'h9', name: 'build', projectIds: ['p1'] }] as never });
    try {
      useSessionStore.getState().setStatus('p1', { state: 'disconnected', since: new Date().toISOString() });
      render(<OfflineState projectId="p1" what="its changes" />);
      fireEvent.click(screen.getByRole('button', { name: 'Show in Logs' }));
      expect(openDiagnostics).toHaveBeenLastCalledWith({ levels: ['error', 'warn'], host: { id: 'h9', name: 'build' } });
      cleanup();
      render(<OfflineState projectId="p2" what="its changes" />);
      fireEvent.click(screen.getByRole('button', { name: 'Show in Logs' }));
      expect(openDiagnostics).toHaveBeenLastCalledWith({ levels: ['error', 'warn'], project: { id: 'p2', name: 'here' } });
    } finally {
      useProjectsStore.setState({ projects: original.projects });
      useHostsStore.setState({ hosts: [] });
    }
  });
});

describe('the offline state of the location the panels show', () => {
  const FAR = { hostId: 'h-other', root: '/work/far' };
  const THERE = 'A\u0000h-other';
  const at = (state: string, detail?: string) => ({ state, since: 'x', ...(detail ? { detail } : {}) }) as never;

  let seen: ShownOffline | null = null;
  function Probe({ what = 'its changes' }: { what?: string }): JSX.Element | null {
    seen = useShownOffline();
    return seen ? <ShownOfflineState offline={seen} what={what} /> : <div data-testid="not-offline" />;
  }

  afterEach(() => {
    useSessionStore.setState({ statuses: {} });
    useHostsStore.setState({ hosts: [] });
    seedProjects([], null);
  });

  it('which states are down: disconnected and failed; nothing reported yet only for another host', () => {
    for (const projectFolder of [true, false]) {
      expect(shownIsOffline(projectFolder, 'disconnected')).toBe(true);
      expect(shownIsOffline(projectFolder, 'failed')).toBe(true);
      expect(shownIsOffline(projectFolder, 'connected')).toBe(false);
      expect(shownIsOffline(projectFolder, 'connecting')).toBe(false);
      expect(shownIsOffline(projectFolder, 'reconnecting')).toBe(false);
    }
    // A project still being opened has no status yet; a presence on another host nothing is connecting is down.
    expect(shownIsOffline(true, null)).toBe(false);
    expect(shownIsOffline(false, null)).toBe(true);
  });

  it('a location on the project folder\'s host follows the project\'s own presence, whatever another host does', () => {
    seedProjects([localProject('A', '/a')], 'A');
    useSessionStore.setState({ statuses: { A: at('connected'), [THERE]: at('failed') } });
    render(<Probe />);
    expect(screen.getByTestId('not-offline')).toBeInTheDocument();
    act(() => useSessionStore.setState({ statuses: { A: at('disconnected'), [THERE]: at('connected') } }));
    expect(seen).toMatchObject({ projectId: 'A', hostId: 'local', root: '/a', projectFolder: true, state: 'disconnected' });
    // The project's own block, with the project's own Reconnect.
    expect(screen.getByRole('status')).toHaveTextContent('A is disconnected');
  });

  it('a location on another host follows the presence there: its host\'s block, its reason, and a Reconnect of that presence', () => {
    {
      seedProjects([localProject('A', '/a', { mode: 'pinned', ...FAR })], 'A');
      useHostsStore.setState({ hosts: [{ hostId: 'h-other', name: 'host-b', projectIds: [] }] as never });
      // The project folder's host is up; nothing reported the other host yet: down, not "still opening".
      useSessionStore.setState({ statuses: { A: at('connected') } });
      render(<Probe what="its files" />);
      expect(seen).toMatchObject({ projectId: 'A', hostId: 'h-other', root: '/work/far', projectFolder: false, state: null });
      expect(screen.getByRole('status')).toHaveTextContent('host-b is not connected');
      expect(screen.getByRole('status')).toHaveTextContent(
        'The panels show /work/far on host-b. Reconnect to see its files. Nothing is shown rather than old data.',
      );

      act(() => useSessionStore.setState({ statuses: { A: at('connected'), [THERE]: at('connecting') } }));
      expect(screen.getByTestId('not-offline')).toBeInTheDocument();
      act(() => useSessionStore.setState({ statuses: { A: at('connected'), [THERE]: at('connected') } }));
      expect(screen.getByTestId('not-offline')).toBeInTheDocument();
      // The project folder's host going down does not make it offline.
      act(() => useSessionStore.setState({ statuses: { A: at('failed'), [THERE]: at('connected') } }));
      expect(screen.getByTestId('not-offline')).toBeInTheDocument();

      act(() => useSessionStore.setState({ statuses: { A: at('connected'), [THERE]: at('failed', 'connection refused') } }));
      expect(screen.getByRole('status')).toHaveTextContent('host-b could not connect');
      expect(screen.getByRole('status')).toHaveTextContent('connection refused. The panels show /work/far on host-b.');
      fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
      // The one Reconnect every surface uses, for THAT presence (never the project's own reconnect).
      expect(reconnectPresence).toHaveBeenCalledWith('A', 'h-other', '/work/far');
    }
  });
});

describe('the connecting state of a shown location on another host', () => {
  const FAR = { hostId: 'h-other', root: '/work/far' };
  const THERE = 'A\u0000h-other';
  const at = (state: string) => ({ state, since: 'x' }) as never;

  function Probe(): JSX.Element {
    const connecting = useShownConnecting();
    return connecting ? <ShownConnectingState connecting={connecting} /> : <div data-testid="not-connecting" />;
  }

  afterEach(() => {
    useSessionStore.setState({ statuses: {} });
    useHostsStore.setState({ hosts: [] });
    seedProjects([], null);
  });

  it('which states are on their way: connecting and reconnecting, and only for a presence on another host', () => {
    expect(shownIsConnecting(false, 'connecting')).toBe(true);
    expect(shownIsConnecting(false, 'reconnecting')).toBe(true);
    for (const state of ['connected', 'disconnected', 'failed', null] as const) expect(shownIsConnecting(false, state), String(state)).toBe(false);
    for (const state of ['connecting', 'reconnecting', 'connected', 'disconnected', 'failed', null] as const) {
      expect(shownIsConnecting(true, state), String(state)).toBe(false);
    }
  });

  it('names the host and the directory while that presence is on its way, and nothing once it is up or down', () => {
    seedProjects([localProject('A', '/a', { mode: 'pinned', ...FAR })], 'A');
    useHostsStore.setState({ hosts: [{ hostId: 'h-other', name: 'host-b', projectIds: [] }] as never });
    useSessionStore.setState({ statuses: { A: at('connected'), [THERE]: at('connecting') } });
    render(<Probe />);
    expect(screen.getByRole('status')).toHaveTextContent('Connecting to host-b…');
    expect(screen.getByRole('status')).toHaveTextContent('The panels show /work/far on host-b.');
    expect(screen.getByRole('status')).toHaveAttribute('aria-busy', 'true');
    act(() => useSessionStore.setState({ statuses: { A: at('connecting'), [THERE]: at('reconnecting') } }));
    expect(screen.getByRole('status')).toHaveTextContent('Connecting to host-b…');
    for (const state of ['connected', 'disconnected', 'failed']) {
      act(() => useSessionStore.setState({ statuses: { A: at('connected'), [THERE]: at(state) } }));
      expect(screen.getByTestId('not-connecting')).toBeInTheDocument();
    }
  });

  it("the project's own presence on its way is not this state (its panels behave as before)", () => {
    seedProjects([localProject('A', '/a')], 'A');
    useSessionStore.setState({ statuses: { A: at('connecting'), [THERE]: at('connecting') } });
    render(<Probe />);
    expect(screen.getByTestId('not-connecting')).toBeInTheDocument();
  });
});
