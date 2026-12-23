// @vitest-environment jsdom
/** Rewind from a user message: offered only where the session reports it; main does the dry run and the confirm. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';
import type { AgentEvent } from '@shared/agent/types';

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
      rewind: vi.fn(),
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
import { resetAgentStoreForTest } from './agentStore';
import { AgentPane } from './AgentPane';
import { useHarnessStatusStore } from './harnessStatusStore';
import { useSubagentsAreaStore } from './subagentsAreaStore';

const P = 'p-local';
const A = 'a-rewind';
const ref = { projectId: P, agentId: A };

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
};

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
    cleanup();
    resetAgentStoreForTest();
    await mount([caps({}), user('first', 'P1')]);
    expect(rewindButtons()).toEqual([]);
  });
});
