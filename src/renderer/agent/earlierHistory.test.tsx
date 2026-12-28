// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { act, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { LOCAL, agentApi as api, flush, mountAgentPane, setupAgentPaneTest } from '../testing/agentPaneHarness';
import type { AgentView } from '@shared/agent/fold';
import { EARLIER_HISTORY_CODE, type AgentEvent, type HarnessCapabilities } from '@shared/agent/types';

const ref = { projectId: LOCAL, agentId: 'ag' };

const codexSession = (caps: Partial<HarnessCapabilities>): AgentEvent => ({
  type: 'session',
  sessionId: 'T',
  harness: 'codex',
  capabilities: caps as HarnessCapabilities,
  setup: { permissionMode: 'on-request', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
});

const mount = (events: AgentEvent[], strip?: (v: AgentView) => void) => mountAgentPane(events, { harness: 'codex', strip });

setupAgentPaneTest();

const earlier: AgentEvent = { type: 'notice', level: 'info', code: EARLIER_HISTORY_CODE, text: 'Earlier items are not shown' };
const row: AgentEvent = { type: 'item', item: { id: 'a1', kind: 'message', title: '', status: 'completed', output: 'the last answer' } };

describe('Show earlier items', () => {
  it('is offered on the notice where the session can read earlier items, and asks main for them', async () => {
    let resolve: () => void = () => {};
    api.agent.earlierHistory.mockReturnValue(new Promise<void>((r) => (resolve = r)));
    const r = await mount([codexSession({ earlierHistory: true }), earlier, row, { type: 'status', state: 'idle' }]);
    expect(r.getByText('Earlier items are not shown')).toBeInTheDocument();
    fireEvent.click(r.getByRole('button', { name: 'Show earlier items' }));
    expect(api.agent.earlierHistory).toHaveBeenCalledWith(ref);
    expect(r.getByRole('button', { name: 'Loading…' })).toBeDisabled();
    await act(async () => resolve());
    expect(r.getByRole('button', { name: 'Show earlier items' })).toBeEnabled();
  });

  it('shows Loading… disabled while a read runs, and a click meanwhile asks for nothing more', async () => {
    let resolve: () => void = () => {};
    api.agent.earlierHistory.mockReturnValue(new Promise<void>((r) => (resolve = r)));
    const r = await mount([codexSession({ earlierHistory: true }), earlier, row, { type: 'status', state: 'idle' }]);
    const button = r.container.querySelector<HTMLButtonElement>('[data-agent-earlier-load]')!;
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toHaveTextContent('Loading…');
    expect(button).toBeDisabled();
    fireEvent.click(button);
    await flush();
    expect(button).toHaveTextContent('Loading…');
    expect(api.agent.earlierHistory).toHaveBeenCalledTimes(1);
    await act(async () => resolve());
    expect(button).toHaveTextContent('Show earlier items');
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(api.agent.earlierHistory).toHaveBeenCalledTimes(2);
  });

  it('says why nothing was read, and can be asked again', async () => {
    api.agent.earlierHistory.mockRejectedValue(new Error('Could not show earlier items: busy'));
    const r = await mount([codexSession({ earlierHistory: true }), earlier, row, { type: 'status', state: 'idle' }]);
    fireEvent.click(r.getByRole('button', { name: 'Show earlier items' }));
    await flush();
    expect(r.container.querySelector('[data-agent-earlier-error]')).toHaveTextContent('Could not show earlier items: busy');
    expect(r.getByText('the last answer')).toBeInTheDocument();
    api.agent.earlierHistory.mockResolvedValue(undefined);
    fireEvent.click(r.getByRole('button', { name: 'Show earlier items' }));
    await flush();
    expect(r.container.querySelector('[data-agent-earlier-error]')).toBeNull();
    expect(api.agent.earlierHistory).toHaveBeenCalledTimes(2);
  });

  it('is text only for a session (or an older host) that does not report the capability', async () => {
    const r = await mount([codexSession({}), earlier, row, { type: 'status', state: 'idle' }]);
    expect(r.getByText('Earlier items are not shown')).toBeInTheDocument();
    expect(r.queryByRole('button', { name: 'Show earlier items' })).toBeNull();
  });
});
