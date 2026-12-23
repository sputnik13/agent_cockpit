// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot, type AgentView } from '@shared/agent/fold';
import { EARLIER_HISTORY_CODE, type AgentEvent, type HarnessCapabilities } from '@shared/agent/types';

// `agentCockpit` captures `window.api` at import time: install the fake first.
const api = vi.hoisted(() => {
  const fake = {
    homeDir: vi.fn(),
    provider: { listDir: vi.fn().mockResolvedValue([]), resolvePath: vi.fn() },
    agent: {
      attach: vi.fn(),
      close: vi.fn(),
      send: vi.fn(),
      rename: vi.fn(),
      compact: vi.fn(),
      goal: vi.fn(),
      earlierHistory: vi.fn(),
      interrupt: vi.fn(),
      setModel: vi.fn(),
      setSetting: vi.fn(),
      harnessStatus: vi.fn(),
      snapshot: vi.fn(),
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

const LOCAL = 'p-local';
const ref = { projectId: LOCAL, agentId: 'ag' };

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
};

const codexSession = (caps: Partial<HarnessCapabilities>): AgentEvent => ({
  type: 'session',
  sessionId: 'T',
  harness: 'codex',
  capabilities: caps as HarnessCapabilities,
  setup: { permissionMode: 'on-request', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
});

async function mount(events: AgentEvent[], strip?: (v: AgentView) => void) {
  let view = emptyAgentView('e');
  events.forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
  strip?.(view);
  const snap: AgentSnapshot = { ...view, agentId: 'ag', cwd: '/repo', harness: 'codex', link: 'attached', linkDetail: null };
  api.agent.snapshot.mockResolvedValue(snap);
  const r = render(<AgentPane projectId={LOCAL} agentId="ag" active />);
  await flush();
  return r;
}

beforeEach(() => {
  for (const fn of Object.values(api.agent)) {
    fn.mockReset();
    fn.mockResolvedValue(undefined);
  }
  resetAgentStoreForTest();
  useHarnessStatusStore.setState({ byProject: {} });
  useProjectsStore.setState({ projects: [{ id: LOCAL, label: LOCAL, kind: 'local', connection: { kind: 'local', rootPath: '/repo' } }] as never, activeId: LOCAL });
});

afterEach(() => cleanup());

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
