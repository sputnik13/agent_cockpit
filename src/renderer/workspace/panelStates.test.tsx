// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useProjectsStore, useSessionStore } from '@renderer/providerClient';
import { useHostsStore } from '@renderer/hosts/hostsStore';
import { NoProjectState, OfflineState } from './panelStates';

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
