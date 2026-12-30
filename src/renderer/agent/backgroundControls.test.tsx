// @vitest-environment jsdom
/** Stop a background command, Stop all and Withdraw, each offered only where the session reports it (grok). */
import { describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { agentApi as api, flush, mountAgentPane, setupAgentPaneTest } from '../testing/agentPaneHarness';
import type { AgentSnapshot } from '@shared/agent/fold';
import type { AgentEvent, AgentItem } from '@shared/agent/types';

import { applyAgentPush } from './agentStore';

const P = 'p-local';
const A = 'a-bg';
const ref = { projectId: P, agentId: A };

const item = (over: Partial<AgentItem> & { id: string }): AgentEvent => ({
  type: 'item',
  item: { kind: 'command', title: over.id, status: 'running', meta: { background: true }, ...over },
});
const caps = (c: Record<string, boolean>): AgentEvent =>
  ({ type: 'session', sessionId: 's', harness: 'grok', capabilities: c, setup: { permissionMode: 'Ask', settingSources: [], mcp: [], notLoaded: [], unsupported: [] } }) as never;
const BOTH = caps({ stopBackground: true, withdrawSendNow: true });
const SENT: AgentEvent = { type: 'send-now', items: [{ id: 'i1', text: 'also this' }] };

let seq = 0;
const mount = (events: AgentEvent[], over: Partial<AgentSnapshot> = {}) => {
  seq = events.length + 1;
  return mountAgentPane([{ type: 'status', state: 'idle' }, ...events], { agentId: A, projectId: P, over });
};
const push = (event: AgentEvent): void => {
  seq += 1;
  act(() => applyAgentPush({ ...ref, epoch: 'e', seq, event }));
};
const q = (selector: string): HTMLElement | null => document.querySelector<HTMLElement>(selector);
const background = (): HTMLElement | null => q('[data-agent-background]');
const sentNow = (): HTMLElement | null => q('[data-agent-sent-now]');

setupAgentPaneTest({ after: () => vi.useRealTimers() });

describe('background work controls', () => {
  it('stops one command and everything, naming this pane; a row leaves only when the harness reports its end', async () => {
    await mount([BOTH, item({ id: 'c1', title: 'sleep 9' }), item({ id: 's1', kind: 'subagent', title: 'helper' })]);
    const row = background()!;
    expect(row.textContent).toContain('In the background: 1 command, 1 subagent');
    fireEvent.click(within(row).getByRole('button', { name: 'Stop background command sleep 9' }));
    expect(api.agent.stopTask).toHaveBeenCalledWith(ref, 'c1');
    await flush();
    expect(q('[data-agent-background-command="c1"]')).not.toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: 'Stop all' }));
    expect(api.agent.stopBackground).toHaveBeenCalledWith(ref);
    await flush();
    push(item({ id: 'c1', title: 'sleep 9', status: 'completed' }));
    expect(q('[data-agent-background-command="c1"]')).toBeNull();
    expect(background()!.textContent).toContain('In the background: 1 subagent');
    push(item({ id: 's1', kind: 'subagent', title: 'helper', status: 'interrupted' }));
    expect(background()).toBeNull();
  });

  it('shows why a stop was refused', async () => {
    await mount([BOTH, item({ id: 'c1' })]);
    api.agent.stopTask.mockRejectedValueOnce(new Error('Could not stop the background command: it ended'));
    fireEvent.click(within(background()!).getByRole('button', { name: /Stop background command/ }));
    await flush();
    expect(within(background()!).getByRole('alert').textContent).toBe('Could not stop the background command: it ended');
  });

  it('counts only running background rows, and offers nothing without the capability or a running session', async () => {
    await mount([BOTH, item({ id: 'fg', meta: {} }), item({ id: 'done', status: 'completed' })]);
    expect(background()).toBeNull();
    cleanup();
    await mount([caps({}), item({ id: 'c1' })]);
    expect(background()).toBeNull();
    cleanup();
    await mount([BOTH, item({ id: 'c1' })], { link: 'not-running' });
    expect(background()).toBeNull();
  });
});

describe('Withdraw a Send now', () => {
  it('lists what is not read yet and withdraws it by its id; the list follows the session', async () => {
    await mount([BOTH, SENT]);
    fireEvent.click(within(sentNow()!).getByRole('button', { name: 'Withdraw also this' }));
    expect(api.agent.withdrawSendNow).toHaveBeenCalledWith(ref, 'i1');
    await flush();
    expect(sentNow()).not.toBeNull();
    push({ type: 'send-now', items: [] });
    expect(sentNow()).toBeNull();
  });

  it('shows why it was refused, also once the message left the list', async () => {
    await mount([BOTH, SENT]);
    api.agent.withdrawSendNow.mockRejectedValueOnce(new Error('Could not withdraw the message: grok already read that message'));
    fireEvent.click(within(sentNow()!).getByRole('button', { name: 'Withdraw also this' }));
    push({ type: 'send-now', items: [] });
    await flush();
    expect(within(sentNow()!).getByRole('alert').textContent).toContain('grok already read that message');
  });

  it('is not offered without the capability, and a view without the field (an older host) shows none', async () => {
    await mount([caps({}), SENT]);
    expect(sentNow()).toBeNull();
    cleanup();
    await mount([BOTH], { sendNow: undefined as never });
    expect(sentNow()).toBeNull();
  });
});
