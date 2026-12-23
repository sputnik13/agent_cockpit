// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentPanesReport } from '@shared/agent/panes';

const h = vi.hoisted(() => ({ reconcilePanes: vi.fn() }));

vi.mock('../providerClient', async () => {
  const { create } = await import('zustand');
  return {
    agentCockpit: { agent: { reconcilePanes: h.reconcilePanes }, events: {} },
    useSessionStore: create(() => ({ statuses: { p1: { state: 'connected' } } as Record<string, { state: string }> })),
  };
});

import { useSessionStore } from '../providerClient';
import { applyAgentPanesReport, syncAgentPanes, useAgentPanesStore } from './agentPanesStore';
import { useHarnessStore } from './harnessStore';

const report = (over: Partial<AgentPanesReport> = {}): AgentPanesReport => ({
  projectId: 'p1',
  supported: true,
  canCreate: true,
  created: [],
  panes: [
    { agentId: 'live1', key: 'agent:live1', state: 'live', paneId: 'p-1', sessionId: 's-1', windowId: 'w1', logicalSessionId: 'L' },
    { agentId: 'gone1', key: 'agent:gone1', state: 'ended', paneId: 'p-2', sessionId: 's-2', windowId: 'w2', logicalSessionId: 'L' },
  ],
  ...over,
});

beforeEach(() => {
  h.reconcilePanes.mockReset();
  useAgentPanesStore.setState({ byProject: {}, pending: {} });
  useHarnessStore.setState({ byProject: {}, listFailed: {} });
  useSessionStore.setState({ statuses: { p1: { state: 'connected' } } });
});

describe('agent panes report', () => {
  it('keeps an ended pane in the strip: a tab for it exists, with no harness, directory or session id to resume from', () => {
    applyAgentPanesReport(report());
    const tabs = useHarnessStore.getState().byProject['p1']!.tabs;
    expect(tabs.map((t) => t.agentId)).toEqual(['gone1']);
    expect(tabs[0]).toMatchObject({ harness: null, sessionId: null });
    expect(tabs[0]!.cwd).toBeUndefined();
  });

  it('never replaces a tab the registry already restored (its harness and session id are what resume uses)', () => {
    useHarnessStore.getState().addTab('p1', { agentId: 'gone1', title: 'mine', harness: 'claude', sessionId: 'sess-12345678', cwd: '/r' }, false);
    applyAgentPanesReport(report());
    expect(useHarnessStore.getState().byProject['p1']!.tabs).toEqual([
      { agentId: 'gone1', title: 'mine', harness: 'claude', sessionId: 'sess-12345678', cwd: '/r' },
    ]);
  });

  it('MAP7 (renderer half): supported:false (unknown-operation daemon, tmux backend) changes nothing: no tab, no placement', async () => {
    h.reconcilePanes.mockResolvedValue({ projectId: 'p1', supported: false, canCreate: false, panes: [], created: [] });
    await syncAgentPanes('p1');
    expect(useAgentPanesStore.getState().byProject['p1']?.supported).toBe(false);
    expect(useHarnessStore.getState().byProject['p1']).toBeUndefined();
  });

  it('MAP7: a reconcile that fails, or an api without it, leaves agent tabs exactly as they were', async () => {
    h.reconcilePanes.mockRejectedValue(new Error('unknown mux operation'));
    await expect(syncAgentPanes('p1')).resolves.toBeUndefined();
    expect(useAgentPanesStore.getState().byProject['p1']).toBeUndefined();
    expect(useHarnessStore.getState().byProject['p1']).toBeUndefined();
  });

  it('a push for a disconnected project is dropped (it must not repopulate a cleared project)', () => {
    useSessionStore.setState({ statuses: { p1: { state: 'disconnected' } } });
    applyAgentPanesReport(report());
    expect(useAgentPanesStore.getState().byProject['p1']).toBeUndefined();
    expect(useHarnessStore.getState().byProject['p1']).toBeUndefined();
  });

  it('MAP4: an ended pane\'s tab carries the resume facts main kept (after an app restart or a helper loss)', () => {
    const base = report();
    applyAgentPanesReport({
      ...base,
      panes: base.panes.map((p) =>
        p.state === 'ended' ? { ...p, resume: { harness: 'codex' as const, cwd: '/work', sessionId: 'thread-1234567890' } } : p,
      ),
    });
    expect(useHarnessStore.getState().byProject['p1']!.tabs).toEqual([
      { agentId: 'gone1', title: 'Codex', harness: 'codex', sessionId: 'thread-1234567890', cwd: '/work' },
    ]);
  });

  it('a failed reconcile keeps the last report (placement is not dropped), and is pending only while asked', async () => {
    applyAgentPanesReport(report());
    let fail!: (e: Error) => void;
    h.reconcilePanes.mockReturnValue(new Promise((_r, reject) => (fail = reject)));
    const sync = syncAgentPanes('p1');
    expect(useAgentPanesStore.getState().pending['p1']).toBe(true);
    fail(new Error('daemon busy'));
    await sync;
    expect(useAgentPanesStore.getState().pending['p1']).toBeUndefined();
    expect(useAgentPanesStore.getState().byProject['p1']).toEqual(report());
  });

  it('a reconcile from before a reconnect settling late does not end the newer one\'s pending state', async () => {
    const settle: Array<(r: AgentPanesReport) => void> = [];
    h.reconcilePanes.mockImplementation(() => new Promise((resolve) => settle.push(resolve)));
    const first = syncAgentPanes('p1');
    useAgentPanesStore.getState().clearForDisconnect('p1');
    const second = syncAgentPanes('p1');
    settle[0]!(report());
    await first;
    expect(useAgentPanesStore.getState().pending['p1']).toBe(true);
    settle[1]!(report());
    await second;
    expect(useAgentPanesStore.getState().pending['p1']).toBeUndefined();
  });
});
