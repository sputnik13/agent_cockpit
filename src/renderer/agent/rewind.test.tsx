// @vitest-environment jsdom
/** Rewind from a user message: offered only where the session reports it; main does the dry run and the confirm. */
import { describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { agentApi as api, flush, mountAgentPane, setupAgentPaneTest } from '../testing/agentPaneHarness';
import type { AgentSnapshot } from '@shared/agent/fold';
import type { AgentEvent } from '@shared/agent/types';

import { applyAgentPush, resetAgentStoreForTest } from './agentStore';
import { useSubagentsAreaStore } from './subagentsAreaStore';

const P = 'p-local';
const A = 'a-rewind';
const ref = { projectId: P, agentId: A };

const IDLE_FIRST: AgentEvent = { type: 'status', state: 'idle' };
const mount = (events: AgentEvent[], over: Partial<AgentSnapshot> = {}) => mountAgentPane([IDLE_FIRST, ...events], { agentId: A, projectId: P, over });

setupAgentPaneTest({ reset: () => useSubagentsAreaStore.setState({ byKey: {} }), after: () => vi.useRealTimers() });

const caps = (c: Record<string, unknown>): AgentEvent =>
  ({ type: 'session', sessionId: 's', harness: 'claude', capabilities: c, setup: { permissionMode: 'default', settingSources: [], mcp: [], notLoaded: [], unsupported: [] } }) as never;

const rewindButtons = (): HTMLButtonElement[] => Array.from(document.querySelectorAll<HTMLButtonElement>('[data-agent-rewind]'));
const user = (text: string, point?: string): AgentEvent => ({ type: 'user', text, ...(point ? { point } : {}) });

describe('Rewind from a user message', () => {
  it('is offered on rows with a point, says what it does, and asks main (which confirms) with the point only', async () => {
    await mount([caps({ rewind: 'files' }), user('first', 'P1'), user('steered'), user('second', 'P2')]);
    const buttons = rewindButtons();
    expect(buttons).toHaveLength(2);
    expect(buttons[0]!.title).toBe('Restore the files Claude changed since this message');
    let settle: (r: { status: string; note: string }) => void = () => {};
    api.agent.rewind.mockImplementationOnce(() => new Promise((r) => (settle = r)));
    fireEvent.click(buttons[1]!);
    expect(api.agent.rewind).toHaveBeenCalledWith(ref, 'P2');
    // While main asks, another rewind is held.
    expect(rewindButtons()[0]).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(rewindButtons()[0]!);
    expect(api.agent.rewind).toHaveBeenCalledTimes(1);
    await act(async () => settle({ status: 'done', note: 'Claude rewound the 2 files it listed' }));
    await flush();
    expect(document.body.textContent).toContain('Claude rewound the 2 files it listed');
    expect(rewindButtons()[0]).toHaveAttribute('aria-disabled', 'false');
  });

  it("Codex's says it removes history; a refusal is shown", async () => {
    await mount([{ ...(caps({ rewind: 'history' }) as object), harness: 'codex' } as AgentEvent, user('first', 'T1')], { harness: 'codex' });
    expect(rewindButtons()[0]!.title).toBe("Remove this message and everything after it from Codex's history");
    api.agent.rewind.mockRejectedValueOnce(new Error('Another tab holds this session; nothing was rewound'));
    fireEvent.click(rewindButtons()[0]!);
    await flush();
    expect(document.body.textContent).toContain('Another tab holds this session; nothing was rewound');
  });

  it('is held while a turn runs, and not offered without the capability (an older host, Pi)', async () => {
    await mount([caps({ rewind: 'files' }), user('first', 'P1'), { type: 'status', state: 'running' }]);
    expect(rewindButtons()[0]).toHaveAttribute('aria-disabled', 'true');
    expect(rewindButtons()[0]!.title).toBe('A turn is running: rewind when it has ended');
    fireEvent.click(rewindButtons()[0]!);
    expect(api.agent.rewind).not.toHaveBeenCalled();
    // The turn ends: the same row is offered again, with what it does as its tip.
    act(() => applyAgentPush({ projectId: P, agentId: A, epoch: 'e', seq: 5, event: { type: 'status', state: 'idle' } }));
    await flush();
    expect(rewindButtons()[0]).toHaveAttribute('aria-disabled', 'false');
    expect(rewindButtons()[0]!.title).toBe('Restore the files Claude changed since this message');
    cleanup();
    resetAgentStoreForTest();
    await mount([caps({}), user('first', 'P1')]);
    expect(rewindButtons()).toEqual([]);
  });
});
