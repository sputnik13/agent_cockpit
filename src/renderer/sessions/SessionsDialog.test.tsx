// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

// `agentCockpit` captures the preload bridge when its module is evaluated.
// Install this narrow Sessions-dialog bridge before importing the component.
const api = vi.hoisted(() => {
  // The mux sessions are the only list the dialog has: the bridge holds nothing else.
  const fake = {
    muxSessions: {
      list: vi.fn().mockResolvedValue([]),
      destroy: vi.fn().mockResolvedValue(undefined),
      pin: vi.fn().mockResolvedValue(undefined),
    },
  };
  (globalThis as unknown as { window: { api: typeof fake } }).window.api = fake;
  return fake;
});

import { fireEvent } from '@testing-library/react';
import { SessionsDialog } from './SessionsDialog';
import { useAgentPanesStore } from '../agent/agentPanesStore';
import { useHarnessStore } from '../agent/harnessStore';
import { useHostsStore } from '../hosts/hostsStore';

afterEach(() => {
  cleanup();
  api.muxSessions.list.mockResolvedValue([]);
  api.muxSessions.destroy.mockClear();
  api.muxSessions.pin.mockClear();
  useHostsStore.setState({ hosts: [] });
});

describe('SessionsDialog', () => {
  it('lists the mux sessions only: no other session list, Copy attach or Kill detached', async () => {
    api.muxSessions.list.mockResolvedValue([
      {
        projectId: 'project-a', sessionId: 'session-1', paneId: 'pane-1', key: 'editor', exited: false, broadcast: false,
        pinned: false, attachedKind: null, logicalSessionId: 'session-1', windowId: 'window-1', broadcastScope: 'window',
        recoveryDiagnostic: null, kind: 'terminal', hostRef: null,
      },
    ]);
    render(<SessionsDialog open onOpenChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('editor')).toBeInTheDocument());
    expect(screen.getByText(/^1 mux session\(s\)\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Kill detached' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Copy attach/ })).toBeNull();
  });

  it('makes an incompatible mux recovery visibly require a cold restart', async () => {
    api.muxSessions.list.mockResolvedValue([
      {
        projectId: 'project-a',
        sessionId: 'session-1',
        paneId: 'pane-1',
        key: 'editor',
        exited: true,
        broadcast: false,
        pinned: false,
        attachedKind: null,
        logicalSessionId: 'session-1',
        windowId: 'window-1',
        broadcastScope: 'window',
        recoveryDiagnostic: 'incompatible mux snapshot engine',
      },
    ]);

    render(<SessionsDialog open onOpenChange={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('cold restart required')).toBeInTheDocument());
    expect(screen.getByTitle('incompatible mux snapshot engine')).toBeInTheDocument();
  });

  it('never lists an agent pane, so its pane cannot be destroyed without stopping its agent session', async () => {
    const row = (sessionId: string, key: string, kind: 'terminal' | 'agent') => ({
      projectId: 'project-a', sessionId, paneId: `pane-${sessionId}`, key, exited: false, broadcast: false, pinned: false,
      attachedKind: null, logicalSessionId: 'L', windowId: 'w', broadcastScope: 'window', recoveryDiagnostic: null,
      kind, hostRef: kind === 'agent' ? 'profile/agent-1' : null,
    });
    api.muxSessions.list.mockResolvedValue([row('s-term', 'term-key', 'terminal'), row('s-agent', 'agent:agent-1', 'agent')]);

    render(<SessionsDialog open onOpenChange={vi.fn()} />);

    await waitFor(() => expect(screen.getByText('term-key')).toBeInTheDocument());
    expect(screen.queryByText('agent:agent-1')).toBeNull();
    expect(screen.queryByLabelText('Destroy mux session s-agent')).toBeNull();
    expect(screen.getByLabelText('Destroy mux session s-term')).toBeInTheDocument();
  });

  it('lists every presence: a session on another host names its host, and its Pin and Destroy are addressed to that presence only', async () => {
    const SCOPE = 'project-a\u0000h2';
    const row = (key: string, over: Record<string, unknown> = {}) => ({
      projectId: 'project-a', sessionId: 'session-1', paneId: 'pane-1', key, exited: false, broadcast: false, pinned: false,
      attachedKind: null, logicalSessionId: 'session-1', windowId: 'window-1', broadcastScope: 'window',
      recoveryDiagnostic: null, kind: 'terminal', hostRef: null, ...over,
    });
    // The same session id on two daemons: the project folder's host and another host.
    api.muxSessions.list.mockResolvedValue([row('here'), row('there', { hostId: 'h2', scopeId: SCOPE })]);
    useHostsStore.setState({ hosts: [{ hostId: 'h2', name: 'build-box' } as never] });
    render(<SessionsDialog open onOpenChange={vi.fn()} />);
    await waitFor(() => expect(screen.getByText('there')).toBeInTheDocument());
    expect(screen.getByText(/^2 mux session\(s\)\./)).toBeInTheDocument();
    // Only the row on another host carries a host; the scope id is never in the DOM.
    const badges = [...document.querySelectorAll('[data-session-host]')];
    expect(badges.map((b) => [b.getAttribute('data-session-host'), b.textContent])).toEqual([['h2', 'on build-box']]);
    expect(document.body.innerHTML).not.toContain('\u0000');

    fireEvent.click(screen.getByLabelText('Pin mux session session-1 on build-box'));
    expect(api.muxSessions.pin).toHaveBeenLastCalledWith(SCOPE, 'session-1', true);
    fireEvent.click(screen.getByLabelText('Destroy mux session session-1 on build-box'));
    await waitFor(() => expect(api.muxSessions.destroy).toHaveBeenLastCalledWith(SCOPE, 'session-1'));
    // The project folder's row is addressed by the project id, as before.
    fireEvent.click(screen.getByLabelText('Destroy mux session session-1'));
    await waitFor(() => expect(api.muxSessions.destroy).toHaveBeenLastCalledWith('project-a', 'session-1'));
    fireEvent.click(screen.getByLabelText('Pin mux session session-1'));
    expect(api.muxSessions.pin).toHaveBeenLastCalledWith('project-a', 'session-1', true);
  });

  describe('an agent pane with no session in this app (another profile\'s, or an older one\'s)', () => {
    const row = (sessionId: string, agentId: string) => ({
      projectId: 'project-a', sessionId, paneId: `pane-${sessionId}`, key: `agent:${agentId}`, exited: false, broadcast: false,
      pinned: false, attachedKind: null, logicalSessionId: 'L', windowId: 'w', broadcastScope: 'window', recoveryDiagnostic: null,
      kind: 'agent', hostRef: `other/${agentId}`,
    });
    const reportListing = (agentId: string | null, supported = true) =>
      useAgentPanesStore.setState({
        byProject: {
          'project-a': {
            projectId: 'project-a', supported, canCreate: true, created: [],
            panes: agentId
              ? [{ agentId, key: `agent:${agentId}`, state: 'live', paneId: 'pane-s-mine', sessionId: 's-mine', windowId: 'w', logicalSessionId: 'L' }]
              : [],
          },
        },
        pending: {},
      } as never);

    afterEach(() => {
      useAgentPanesStore.setState({ byProject: {}, pending: {} });
      useHarnessStore.setState({ byProject: {} });
      api.muxSessions.destroy.mockClear();
    });

    it('offers to remove only the pane, after a confirmation that says no session or host is touched', async () => {
      reportListing('agent-mine');
      api.muxSessions.list.mockResolvedValue([row('s-mine', 'agent-mine'), row('s-theirs', 'agent-theirs')]);
      render(<SessionsDialog open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByText('agent:agent-theirs')).toBeInTheDocument());
      // This profile's pane that the report lists is never offered.
      expect(screen.queryByText('agent:agent-mine')).toBeNull();
      expect(screen.getAllByRole('button', { name: 'Remove pane…' })).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: 'Remove pane…' }));
      expect(screen.getByRole('alert').textContent).toMatch(/only this pane.*nothing is stopped.*no session or host is touched/s);
      // It may be this profile's pane, closed here but not destroyed: the text never claims another profile.
      expect(screen.getByRole('alert').textContent).not.toMatch(/belongs to another/);
      expect(api.muxSessions.destroy).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'Remove pane' }));
      await waitFor(() => expect(api.muxSessions.destroy).toHaveBeenCalledWith('project-a', 's-theirs'));
      expect(api.muxSessions.destroy).toHaveBeenCalledTimes(1);
    });

    it('an agent pane on another host is never offered as an orphan to remove (the report it is judged by is the project folder’s host’s)', async () => {
      reportListing(null);
      api.muxSessions.list.mockResolvedValue([
        {
          projectId: 'project-a', sessionId: 's-away', paneId: 'pane-9', key: 'agent:gone', exited: false, broadcast: false, pinned: false,
          attachedKind: null, logicalSessionId: 'L', windowId: 'w', broadcastScope: 'window', recoveryDiagnostic: null,
          kind: 'agent', hostRef: 'profile/gone', hostId: 'h2', scopeId: 'project-a\u0000h2',
        },
      ]);
      render(<SessionsDialog open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByText('No terminal sessions')).toBeInTheDocument());
      // The same pane on the project folder's host WOULD be offered: only its host differs.
      expect(screen.queryByRole('button', { name: 'Remove pane…' })).toBeNull();
      expect(screen.queryByText('agent:gone')).toBeNull();
      expect(screen.queryByText('agent pane, no session here')).toBeNull();
    });

    it('re-checks at the click: a pane the report has claimed since the list was read is not destroyed', async () => {
      reportListing(null);
      api.muxSessions.list.mockResolvedValue([row('s-theirs', 'agent-theirs')]);
      render(<SessionsDialog open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByText('agent:agent-theirs')).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: 'Remove pane…' }));
      useAgentPanesStore.setState((st) => ({
        byProject: {
          'project-a': {
            ...st.byProject['project-a']!,
            panes: [{ agentId: 'agent-theirs', key: 'agent:agent-theirs', state: 'ended', paneId: 'pane-s-theirs', sessionId: 's-theirs', windowId: 'w', logicalSessionId: 'L' }],
          },
        },
      }));
      fireEvent.click(screen.getByRole('button', { name: 'Remove pane' }));
      await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/close it from its tab/));
      expect(api.muxSessions.destroy).not.toHaveBeenCalled();
    });

    it('shows main\'s refusal instead of silently refreshing', async () => {
      reportListing(null);
      api.muxSessions.list.mockResolvedValue([row('s-theirs', 'agent-theirs')]);
      api.muxSessions.destroy.mockRejectedValueOnce(new Error('this agent session is still running in this app; close it from its tab'));
      render(<SessionsDialog open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByText('agent:agent-theirs')).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: 'Remove pane…' }));
      fireEvent.click(screen.getByRole('button', { name: 'Remove pane' }));
      await waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/still running in this app/));
    });

    it('is not offered for an agent with a tab here, or while the report has not answered (cannot be told)', async () => {
      api.muxSessions.list.mockResolvedValue([row('s-theirs', 'agent-theirs')]);
      // main answered that the daemon cannot hold agent panes for it: nothing can be told apart.
      reportListing(null, false);
      const first = render(<SessionsDialog open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(api.muxSessions.list).toHaveBeenCalled());
      await waitFor(() => expect(screen.getByText('No terminal sessions')).toBeInTheDocument());
      expect(screen.queryByRole('button', { name: 'Remove pane…' })).toBeNull();
      first.unmount();
      reportListing(null);
      useHarnessStore.getState().addTab('project-a', { agentId: 'agent-theirs', title: 't', harness: 'claude', sessionId: null }, false);
      render(<SessionsDialog open onOpenChange={vi.fn()} />);
      await waitFor(() => expect(screen.getByText('No terminal sessions')).toBeInTheDocument());
      expect(screen.queryByRole('button', { name: 'Remove pane…' })).toBeNull();
    });
  });
});
