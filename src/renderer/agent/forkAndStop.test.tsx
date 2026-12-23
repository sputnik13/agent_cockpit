// @vitest-environment jsdom
/** Fork into a new tab (pane header) and Stop this subagent (Subagents area), each offered only where the session reports it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';
import type { AgentEvent, AgentItem } from '@shared/agent/types';

// `agentCockpit` captures `window.api` at import time: install the fake first.
const api = vi.hoisted(() => {
  const fake = {
    provider: { listDir: vi.fn().mockResolvedValue([]) },
    agent: {
      attach: vi.fn(),
      snapshot: vi.fn(),
      harnessStatus: vi.fn(),
      send: vi.fn(),
      approve: vi.fn(),
      decline: vi.fn(),
      answer: vi.fn(),
      interrupt: vi.fn(),
      fork: vi.fn(),
      stopSubagent: vi.fn(),
    },
    events: { onTmux: () => () => {}, onAgent: () => () => {} },
  };
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
  w.api = fake;
  w.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  return fake;
});

import { useProjectsStore } from '../providerClient';
import { applyAgentPush, resetAgentStoreForTest } from './agentStore';
import { AgentPane } from './AgentPane';
import { useHarnessStore } from './harnessStore';
import { useHarnessStatusStore } from './harnessStatusStore';
import { useSubagentsAreaStore } from './subagentsAreaStore';
import { useWorkspaceTabsStore } from '../workspace/workspaceTabsStore';

const P = 'p-local';
const A = 'a-fork';
const ref = { projectId: P, agentId: A };

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
};

const item = (over: Partial<AgentItem> & { id: string }): AgentEvent => ({
  type: 'item',
  item: { kind: 'tool', title: over.id, status: 'completed', ...over },
});
const sub = (id: string, over: Partial<AgentItem> = {}): AgentEvent =>
  item({ id, kind: 'subagent', title: `task ${id}`, status: 'running', ...over });
let seq = 0;
const mount = async (events: AgentEvent[], over: Partial<AgentSnapshot> = {}) => {
  let view = emptyAgentView('e');
  seq = 0;
  for (const event of [{ type: 'status', state: 'idle' } as AgentEvent, ...events]) {
    seq += 1;
    view = foldAgentEvent(view, { epoch: 'e', seq, event });
  }
  api.agent.snapshot.mockResolvedValue({ ...view, agentId: A, cwd: '/repo', harness: 'claude', link: 'attached', linkDetail: null, ...over });
  const got = render(<AgentPane projectId={P} agentId={A} active />);
  await flush();
  return got;
};
const push = (event: AgentEvent): void => {
  seq += 1;
  act(() => applyAgentPush({ ...ref, epoch: 'e', seq, event }));
};

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const markers = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>('[data-agent-subagents-marker]'));

beforeEach(() => {
  for (const fn of Object.values(api.agent)) {
    fn.mockReset();
    fn.mockResolvedValue(undefined);
  }
  resetAgentStoreForTest();
  useSubagentsAreaStore.setState({ byKey: {} });
  useHarnessStatusStore.setState({ byProject: {} });
  useProjectsStore.setState({
    projects: [{ id: P, label: P, kind: 'local', connection: { kind: 'local', rootPath: '/repo' } }] as never,
    activeId: P,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const caps = (c: Record<string, boolean>): AgentEvent =>
  ({ type: 'session', sessionId: 's', harness: 'claude', capabilities: c, setup: { permissionMode: 'default', settingSources: [], mcp: [], notLoaded: [], unsupported: [] } }) as never;
const forkButton = (): HTMLButtonElement | null => q<HTMLButtonElement>('[data-agent-fork]');
const openDetail = (id: string): HTMLElement => {
  fireEvent.click(markers().find((m) => m.dataset['agentSubagentsMarker'] === id)!);
  return q('[data-subagent-detail]')!;
};

describe('Stop one subagent (Subagents area)', () => {
  it('stops a running subagent from its detail; its state changes only when the harness reports the end', async () => {
    await mount([caps({ stopSubagent: true }), sub('s1')]);
    const detail = openDetail('s1');
    const stop = within(detail).getByRole('button', { name: 'Stop this subagent' });
    let settle: () => void = () => {};
    api.agent.stopSubagent.mockImplementationOnce(() => new Promise<void>((r) => (settle = r)));
    fireEvent.click(stop);
    expect(api.agent.stopSubagent).toHaveBeenCalledWith(ref, 's1');
    expect(stop.textContent).toBe('Stopping…');
    expect(stop).toBeDisabled();
    await act(async () => settle());
    await flush();
    // Still running until the harness says otherwise.
    expect(q('[data-subagent-stop]')).not.toBeNull();
    push(sub('s1', { status: 'interrupted' }));
    expect(q('[data-subagent-stop]')).toBeNull();
  });

  it('shows why a stop was refused and leaves the subagent running', async () => {
    await mount([caps({ stopSubagent: true }), sub('s1')]);
    const detail = openDetail('s1');
    api.agent.stopSubagent.mockRejectedValueOnce(new Error('Could not stop the subagent: it is not running'));
    fireEvent.click(within(detail).getByRole('button', { name: 'Stop this subagent' }));
    await flush();
    expect(within(detail).getByRole('alert').textContent).toBe('Could not stop the subagent: it is not running');
    expect(within(detail).getByRole('button', { name: 'Stop this subagent' })).not.toBeDisabled();
  });

  it('is not offered without the capability (an older host, Pi), for an ended subagent, or while the session is not running', async () => {
    await mount([caps({}), sub('s1')]);
    expect(within(openDetail('s1')).queryByRole('button', { name: 'Stop this subagent' })).toBeNull();
    cleanup();
    await mount([caps({ stopSubagent: true }), sub('s2', { status: 'completed' })]);
    expect(within(openDetail('s2')).queryByRole('button', { name: 'Stop this subagent' })).toBeNull();
    cleanup();
    await mount([caps({ stopSubagent: true }), sub('s3')], { link: 'not-running' });
    expect(within(openDetail('s3')).queryByRole('button', { name: 'Stop this subagent' })).toBeNull();
  });
});

describe('Fork into a new tab', () => {
  beforeEach(() => {
    useHarnessStore.setState({ byProject: {} });
    useWorkspaceTabsStore.setState({ byProject: {} });
  });

  it('forks an idle session with a conversation: the new tab is added and selected, the source tab stays', async () => {
    useHarnessStore.getState().addTab(P, { agentId: A, title: 'fix login', harness: 'claude', sessionId: 's', cwd: '/repo' }, true);
    await mount([caps({ fork: true }), { type: 'user', text: 'hi' } as AgentEvent]);
    api.agent.fork.mockResolvedValueOnce({ agentId: 'a-new', harness: 'claude', cwd: '/repo', title: 'fix login (fork)' });
    expect(forkButton()!.getAttribute('aria-disabled')).toBe('false');
    fireEvent.click(forkButton()!);
    await flush();
    expect(api.agent.fork).toHaveBeenCalledWith(ref, 'fix login');
    const tabs = useHarnessStore.getState().byProject[P]!.tabs;
    expect(tabs.map((t) => [t.agentId, t.title])).toEqual([
      [A, 'fix login'],
      ['a-new', 'fix login (fork)'],
    ]);
    expect(useWorkspaceTabsStore.getState().byProject[P]?.active).toBe('agent:a-new');
  });

  it('forks an agy session too (wave A3): the new tab is added and selected', async () => {
    useHarnessStore.getState().addTab(P, { agentId: A, title: 'agy work', harness: 'agy', sessionId: 's', cwd: '/repo' }, true);
    await mount([caps({ fork: true }), { type: 'user', text: 'hi' } as AgentEvent], { harness: 'agy' });
    api.agent.fork.mockResolvedValueOnce({ agentId: 'a-new', harness: 'agy', cwd: '/repo', title: 'agy work (fork)' });
    expect(forkButton()!.getAttribute('aria-disabled')).toBe('false');
    fireEvent.click(forkButton()!);
    await flush();
    expect(api.agent.fork).toHaveBeenCalledWith(ref, 'agy work');
    expect(useHarnessStore.getState().byProject[P]!.tabs.map((t) => t.agentId)).toEqual([A, 'a-new']);
    expect(useWorkspaceTabsStore.getState().byProject[P]?.active).toBe('agent:a-new');
  });

  it('shows a refused fork as an error and adds no tab', async () => {
    await mount([caps({ fork: true }), { type: 'user', text: 'hi' } as AgentEvent]);
    api.agent.fork.mockRejectedValueOnce(new Error("this session's directory now resolves to another path; it was not forked"));
    fireEvent.click(forkButton()!);
    await flush();
    expect(document.body.textContent).toContain('resolves to another path');
    expect(useHarnessStore.getState().byProject[P]?.tabs ?? []).toEqual([]);
  });

  it('is held while a turn runs or before any conversation, and absent without the capability or for Pi', async () => {
    await mount([caps({ fork: true })]);
    expect(forkButton()!.getAttribute('aria-disabled')).toBe('true');
    expect(forkButton()!.title).toBe('Nothing to fork yet: send a message first');
    fireEvent.click(forkButton()!);
    expect(api.agent.fork).not.toHaveBeenCalled();
    push({ type: 'user', text: 'hi' } as AgentEvent);
    push({ type: 'status', state: 'running' } as AgentEvent);
    expect(forkButton()!.title).toBe('A turn is running: fork when it has ended');
    cleanup();
    await mount([caps({}), { type: 'user', text: 'hi' } as AgentEvent]);
    expect(forkButton()).toBeNull();
    cleanup();
    await mount([caps({ fork: true }), { type: 'user', text: 'hi' } as AgentEvent], { harness: 'pi' });
    expect(forkButton()).toBeNull();
  });
});
