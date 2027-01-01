// @vitest-environment jsdom
/**
 * The body of an agent pane inside a terminal window's split, and the ended-in-place pane
 * (docs/test/mux-agent-panes.md MAP4, renderer half): a live session shows the agent pane; a gone
 * session shows ended where it is, with the harness resume path only when the renderer still knows the session
 * (otherwise Close only, never a guessed resume). The leaf touches no terminal or size API.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentPaneEntry, AgentPanesReport } from '@shared/agent/panes';

const h = vi.hoisted(() => ({
  calls: [] as string[],
  start: vi.fn(),
  close: vi.fn(),
}));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  return {
    agentCockpit: {
      agent: {
        start: (...a: unknown[]) => (h.calls.push('agent.start'), h.start(...a)),
        close: (...a: unknown[]) => (h.calls.push('agent.close'), h.close(...a)),
      },
    },
    useSessionStore: create(() => ({ statuses: { p1: { state: 'connected' } } })),
  };
});
vi.mock('./AgentPane', () => ({
  AgentPane: ({ agentId, active }: { agentId: string; active: boolean }) => <div data-testid="agent-pane" data-id={agentId} data-active={String(active)} />,
}));

import { AgentPaneLeaf } from './AgentPaneLeaf';
import { applyAgentPanesReport, useAgentPanesStore } from './agentPanesStore';
import { useHarnessStore } from './harnessStore';
import { useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';
import { useTerminalTabLabelsStore } from '../workspace/terminalTabLabelsStore';

const report = (state: 'live' | 'ended', resume?: AgentPaneEntry['resume']): AgentPanesReport => ({
  projectId: 'p1',
  supported: true,
  canCreate: true,
  created: [],
  panes: [{ agentId: 'a1', key: 'agent:a1', state, paneId: 'pa1', sessionId: 's', windowId: 'w1', logicalSessionId: 'L', ...(resume ? { resume } : {}) }],
});

beforeEach(() => {
  h.calls.length = 0;
  h.start.mockReset().mockResolvedValue('a2');
  h.close.mockReset().mockResolvedValue({ ok: true });
  useAgentPanesStore.setState({ byProject: {}, pending: {} });
  useTerminalTabLabelsStore.setState({ byProject: {} });
  useHarnessStore.setState({ byProject: {}, listFailed: {} });
  useWorkspaceTabsStore.setState({ byProject: { p1: { order: ['agent:a1'], active: 'agent:a1' } } });
});
afterEach(() => cleanup());

describe('AgentPaneLeaf', () => {
  it('a live session shows the agent pane (active follows the daemon pane), and calls nothing', () => {
    applyAgentPanesReport(report('live'));
    render(<AgentPaneLeaf projectId="p1" agentId="a1" active />);
    expect(screen.getByTestId('agent-pane').getAttribute('data-active')).toBe('true');
    expect(h.calls).toEqual([]);
  });

  it('an ended session with nothing to resume from shows ended in place and offers Close only', () => {
    applyAgentPanesReport(report('ended'));
    render(<AgentPaneLeaf projectId="p1" agentId="a1" active />);
    expect(screen.getByText('This agent session ended')).toBeTruthy();
    expect(screen.queryByText('Resume session')).toBeNull();
    expect(screen.getByText('Close pane')).toBeTruthy();
    expect(screen.queryByTestId('agent-pane')).toBeNull();
  });

  it('an ended session the renderer still knows offers resume: a split of this pane with the harness session id, then closes the old one and keeps the tab slot', async () => {
    useHarnessStore.getState().addTab('p1', { agentId: 'a1', title: 'rev', harness: 'claude', sessionId: 'sess-12345678', cwd: '/repo' }, false);
    applyAgentPanesReport(report('ended'));
    render(<AgentPaneLeaf projectId="p1" agentId="a1" active />);
    // The renderer cannot tell whether the session had a turn: resuming is offered, not the default.
    fireEvent.click(screen.getByText('Try to resume'));
    await waitFor(() => expect(h.close).toHaveBeenCalled());
    expect(h.start).toHaveBeenCalledWith({
      projectId: 'p1',
      cwd: '/repo',
      harness: 'claude',
      resume: 'sess-12345678',
      title: 'rev',
      replaceAgentId: 'a1',
      place: { paneId: 'pa1', direction: 'horizontal' },
    });
    // The new session is placed before the old pane is closed, so its neighbour takes the space.
    expect(h.calls).toEqual(['agent.start', 'agent.close']);
    expect(useWorkspaceTabsStore.getState().byProject['p1']!.order).toEqual(['agent:a2']);
    expect(useHarnessStore.getState().byProject['p1']!.tabs.map((t) => t.agentId)).toEqual(['a2']);
  });

  it('a failed resume leaves the ended pane as it is and says why', async () => {
    h.start.mockRejectedValue(new Error('the directory is gone'));
    useHarnessStore.getState().addTab('p1', { agentId: 'a1', title: 'rev', harness: 'codex', sessionId: 'thread-12345678', cwd: '/repo' }, false);
    applyAgentPanesReport(report('ended'));
    render(<AgentPaneLeaf projectId="p1" agentId="a1" active />);
    fireEvent.click(screen.getByText('Try to resume'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(h.close).not.toHaveBeenCalled();
    expect(useHarnessStore.getState().byProject['p1']!.tabs.map((t) => t.agentId)).toEqual(['a1']);
  });

  it('MAP4: after an app restart (no tab facts in the renderer) Resume uses the facts main kept for the pane', async () => {
    applyAgentPanesReport(report('ended', { harness: 'codex', cwd: '/repo', sessionId: 'thread-12345678', conversed: true }));
    render(<AgentPaneLeaf projectId="p1" agentId="a1" active />);
    fireEvent.click(screen.getByText('Resume session'));
    await waitFor(() => expect(h.close).toHaveBeenCalled());
    expect(h.start).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/repo', harness: 'codex', resume: 'thread-12345678', place: { paneId: 'pa1', direction: 'horizontal' } }),
    );
    // The level it resumes at is main's record of the session: the pane names no approval and no level of its own.
    const sent = h.start.mock.calls.at(-1)![0] as Record<string, unknown>;
    expect(sent.replaceAgentId).toBe('a1');
    expect(Object.keys(sent).sort()).toEqual(['cwd', 'harness', 'place', 'projectId', 'replaceAgentId', 'resume', 'title']);
  });

  it('facts without a session id (the harness never reported one) offer a new session here, never a resume', async () => {
    applyAgentPanesReport(report('ended', { harness: 'claude', cwd: '/repo', sessionId: null }));
    render(<AgentPaneLeaf projectId="p1" agentId="a1" active />);
    expect(screen.queryByText('Resume session')).toBeNull();
    expect(screen.queryByText('Try to resume')).toBeNull();
    fireEvent.click(screen.getByText('Start a new session here'));
    await waitFor(() => expect(h.close).toHaveBeenCalled());
    expect(h.start).toHaveBeenCalledWith({
      projectId: 'p1',
      cwd: '/repo',
      harness: 'claude',
      title: 'Claude',
      replaceAgentId: 'a1',
      place: { paneId: 'pa1', direction: 'horizontal' },
    });
    expect(useHarnessStore.getState().byProject['p1']!.tabs.map((t) => [t.agentId, t.sessionId])).toEqual([['a2', null]]);
  });

  it('shot 13: a session id but no turn seen defaults to a new session (resuming would find no conversation), with resume still on offer', async () => {
    applyAgentPanesReport(report('ended', { harness: 'claude', cwd: '/repo', sessionId: 'sess-12345678' }));
    render(<AgentPaneLeaf projectId="p1" agentId="a1" active />);
    expect(screen.queryByText('Resume session')).toBeNull();
    expect(screen.getByText(/saw no conversation in it/)).toBeTruthy();
    expect(screen.getByText('Try to resume')).toBeTruthy();
    fireEvent.click(screen.getByText('Start a new session here'));
    await waitFor(() => expect(h.close).toHaveBeenCalled());
    expect(h.start.mock.calls[0]![0]).not.toHaveProperty('resume');
  });

  it('a session main saw a turn in resumes by default', () => {
    applyAgentPanesReport(report('ended', { harness: 'claude', cwd: '/repo', sessionId: 'sess-12345678', conversed: true }));
    render(<AgentPaneLeaf projectId="p1" agentId="a1" active />);
    expect(screen.getByText('Resume session')).toBeTruthy();
    expect(screen.queryByText('Start a new session here')).toBeNull();
    expect(screen.queryByText('Try to resume')).toBeNull();
  });

  it('Resume swaps the strip key only after the old pane closed, and carries the user\'s name for the tab', async () => {
    useTerminalTabLabelsStore.getState().rename('p1', 'agent:a1', 'reviewer');
    useWorkspaceTabsStore.setState({ byProject: { p1: { order: ['agent:a1', 'term:mux:e:w1'], active: 'agent:a1' } } });
    let closed!: () => void;
    h.close.mockReturnValue(new Promise((r) => (closed = () => r({ ok: true }))));
    applyAgentPanesReport(report('ended', { harness: 'claude', cwd: '/repo', sessionId: 'sess-12345678', conversed: true }));
    render(<AgentPaneLeaf projectId="p1" agentId="a1" active />);
    fireEvent.click(screen.getByText('Resume session'));
    await waitFor(() => expect(h.close).toHaveBeenCalled());
    // Started, not yet closed: the strip is unchanged.
    expect(useWorkspaceTabsStore.getState().byProject['p1']!.order).toEqual(['agent:a1', 'term:mux:e:w1']);
    closed();
    await waitFor(() => expect(useWorkspaceTabsStore.getState().byProject['p1']!.order).toEqual(['agent:a2', 'term:mux:e:w1']));
    expect(useWorkspaceTabsStore.getState().byProject['p1']!.active).toBe('agent:a2');
    expect(useHarnessStore.getState().byProject['p1']!.tabs.map((t) => t.agentId)).toEqual(['a2']);
    expect(useTerminalTabLabelsStore.getState().byProject['p1']!['agent:a2']).toBe('reviewer');
  });

  it('a close of the old pane that fails leaves a consistent strip: the old tab in place, the new session shown, the reason said', async () => {
    useWorkspaceTabsStore.setState({ byProject: { p1: { order: ['agent:a1', 'term:mux:e:w1'], active: 'agent:a1' } } });
    h.close.mockRejectedValue(new Error('the session refused to stop'));
    applyAgentPanesReport(report('ended', { harness: 'claude', cwd: '/repo', sessionId: 'sess-12345678', conversed: true }));
    render(<AgentPaneLeaf projectId="p1" agentId="a1" active />);
    fireEvent.click(screen.getByText('Resume session'));
    expect((await screen.findByRole('alert')).textContent).toContain('refused to stop');
    expect(useWorkspaceTabsStore.getState().byProject['p1']!.order).toEqual(['agent:a1', 'term:mux:e:w1']);
    expect(useWorkspaceTabsStore.getState().byProject['p1']!.active).toBe('agent:a2');
    expect(useHarnessStore.getState().byProject['p1']!.tabs.map((t) => t.agentId)).toEqual(['a1', 'a2']);
  });
});
