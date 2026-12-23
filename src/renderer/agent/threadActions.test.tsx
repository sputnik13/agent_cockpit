// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot, type AgentView } from '@shared/agent/fold';
import type { AgentEvent, HarnessCapabilities } from '@shared/agent/types';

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

const goal = { objective: 'ship the login fix', status: 'active', tokenBudget: 10_000, tokensUsed: 1_234 } as const;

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

async function type(r: ReturnType<typeof render>, text: string): Promise<void> {
  fireEvent.change(r.getByRole('textbox'), { target: { value: text } });
  fireEvent.click(r.getByRole('button', { name: 'Send' }));
  await flush();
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

describe('/compact handled by the pane', () => {
  const caps = { compact: true, goal: true };

  it('compacts instead of sending text', async () => {
    const r = await mount([codexSession(caps), { type: 'status', state: 'idle' }]);
    await type(r, '/compact');
    expect(api.agent.compact).toHaveBeenCalledWith(ref);
    expect(api.agent.send).not.toHaveBeenCalled();
    expect((r.getByRole('textbox') as HTMLTextAreaElement).value).toBe('');
  });

  it('is refused while a turn runs or with instructions, keeping the text in the message box', async () => {
    const busy = await mount([codexSession(caps), { type: 'status', state: 'running' }]);
    await type(busy, '/compact');
    expect(busy.getByRole('alert')).toHaveTextContent('Codex is working: compact when the current turn has ended.');
    expect((busy.getByRole('textbox') as HTMLTextAreaElement).value).toBe('/compact');
    busy.unmount();
    const idle = await mount([codexSession(caps), { type: 'status', state: 'idle' }]);
    await type(idle, '/compact keep the API notes');
    expect(idle.getByRole('alert')).toHaveTextContent('Codex compacts without instructions: send /compact on its own.');
    expect((idle.getByRole('textbox') as HTMLTextAreaElement).value).toBe('/compact keep the API notes');
    expect(api.agent.compact).not.toHaveBeenCalled();
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it("shows the session's refusal", async () => {
    api.agent.compact.mockRejectedValue(new Error('Could not compact the conversation: thread not found'));
    const r = await mount([codexSession(caps), { type: 'status', state: 'idle' }]);
    await type(r, '/compact');
    expect(r.getByRole('alert')).toHaveTextContent('Could not compact the conversation: thread not found');
  });
});

describe('/goal handled by the pane', () => {
  const caps = { compact: true, goal: true };

  it('sets, clears and reads the goal, and shows what the session said', async () => {
    api.agent.goal.mockResolvedValue('Goal set. Goal (active): ship it');
    const r = await mount([codexSession(caps), { type: 'status', state: 'running' }]);
    // Setting a goal is fine while Codex works.
    await type(r, '/goal  ship it ');
    expect(api.agent.goal).toHaveBeenLastCalledWith(ref, 'set', 'ship it');
    expect(r.getByText('Goal set. Goal (active): ship it')).toBeInTheDocument();
    api.agent.goal.mockResolvedValue('No goal is set.');
    await type(r, '/goal');
    expect(api.agent.goal).toHaveBeenLastCalledWith(ref, 'get');
    expect(r.getByText('No goal is set.')).toBeInTheDocument();
    await type(r, '/goal clear');
    expect(api.agent.goal).toHaveBeenLastCalledWith(ref, 'clear');
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it("shows the harness's refusal as it is", async () => {
    api.agent.goal.mockRejectedValue(new Error('Codex does not keep goals for this session (goals feature is disabled), so /goal is no longer offered here.'));
    const r = await mount([codexSession(caps), { type: 'status', state: 'idle' }]);
    await type(r, '/goal ship it');
    expect(r.getByRole('alert')).toHaveTextContent('goals feature is disabled');
  });

  it('resumes on a typed /goal resume, and shows the sentence', async () => {
    api.agent.goal.mockResolvedValue('Goal resumed. Goal (active): ship the login fix');
    const r = await mount([codexSession({ ...caps, goalResume: true }), { type: 'status', state: 'idle' }, { type: 'goal', goal: { ...goal, status: 'blocked' } }]);
    await type(r, '/goal resume');
    expect(api.agent.goal).toHaveBeenLastCalledWith(ref, 'resume');
    expect(r.getByText('Goal resumed. Goal (active): ship the login fix')).toBeInTheDocument();
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it('refuses a typed /goal resume the view already knows cannot resume, keeping the text; with no goal known the session answers', async () => {
    const r = await mount([codexSession({ ...caps, goalResume: true }), { type: 'status', state: 'idle' }, { type: 'goal', goal: { ...goal, status: 'complete' } }]);
    await type(r, '/goal resume');
    expect(r.getByRole('alert')).toHaveTextContent('The goal is complete: set a new one with /goal <objective>.');
    expect((r.getByRole('textbox') as HTMLTextAreaElement).value).toBe('/goal resume');
    expect(api.agent.goal).not.toHaveBeenCalled();
    r.unmount();
    api.agent.goal.mockRejectedValue(new Error('No goal is set: set one with /goal <objective>.'));
    const none = await mount([codexSession({ ...caps, goalResume: true }), { type: 'status', state: 'idle' }]);
    await type(none, '/goal resume');
    expect(api.agent.goal).toHaveBeenLastCalledWith(ref, 'resume');
    expect(none.getByRole('alert')).toHaveTextContent('No goal is set');
  });
});

describe('the goal row', () => {
  it('shows the status as a word, the objective and the tokens against the budget, and clears in one click', async () => {
    api.agent.goal.mockResolvedValue('Goal cleared.');
    const r = await mount([codexSession({ goal: true }), { type: 'status', state: 'running' }, { type: 'goal', goal }]);
    const row = r.container.querySelector('[data-agent-goal]')!;
    expect(row.closest('[data-agent-composer]')).not.toBeNull();
    expect(row.getAttribute('data-agent-goal')).toBe('active');
    expect(row.querySelector('[data-agent-goal-status]')).toHaveTextContent('active');
    expect(row.querySelector('[data-agent-goal-objective]')).toHaveTextContent('ship the login fix');
    expect(row.querySelector('[data-agent-goal-objective]')!.getAttribute('title')).toBe('ship the login fix');
    expect(row.querySelector('[data-agent-goal-tokens]')).toHaveTextContent('1,234 / 10,000 tokens');
    fireEvent.click(r.getByRole('button', { name: 'Clear the goal' }));
    await flush();
    expect(api.agent.goal).toHaveBeenCalledWith(ref, 'clear');
    expect(r.getByText('Goal cleared.')).toBeInTheDocument();
  });

  it('names a stopped goal in words, and a status this build does not know as it was reported', async () => {
    const limited = await mount([codexSession({ goal: true }), { type: 'status', state: 'idle' }, { type: 'goal', goal: { ...goal, status: 'budgetLimited' } }]);
    expect(limited.container.querySelector('[data-agent-goal-status]')).toHaveTextContent('token budget used up');
    limited.unmount();
    const odd = await mount([codexSession({ goal: true }), { type: 'status', state: 'idle' }, { type: 'goal', goal: { objective: 'x', status: 'sleeping' } }]);
    expect(odd.container.querySelector('[data-agent-goal-status]')).toHaveTextContent('sleeping');
    expect(odd.container.querySelector('[data-agent-goal-tokens]')).toBeNull();
  });

  it.each(['paused', 'blocked', 'usageLimited', 'budgetLimited'])('offers Resume for a %s goal and resumes it in one click', async (status) => {
    api.agent.goal.mockResolvedValue('Goal resumed. Goal (active): ship the login fix');
    const r = await mount([codexSession({ goal: true, goalResume: true }), { type: 'status', state: 'idle' }, { type: 'goal', goal: { ...goal, status } }]);
    fireEvent.click(r.getByRole('button', { name: 'Resume the goal' }));
    await flush();
    expect(api.agent.goal).toHaveBeenCalledWith(ref, 'resume');
    expect(r.getByText('Goal resumed. Goal (active): ship the login fix')).toBeInTheDocument();
  });

  it.each(['active', 'complete', 'sleeping'])('offers no Resume for a %s goal (Clear stays)', async (status) => {
    const r = await mount([codexSession({ goal: true, goalResume: true }), { type: 'status', state: 'idle' }, { type: 'goal', goal: { ...goal, status } }]);
    expect(r.queryByRole('button', { name: 'Resume the goal' })).toBeNull();
    expect(r.getByRole('button', { name: 'Clear the goal' })).toBeInTheDocument();
  });

  it('disables Resume while a Clear runs', async () => {
    let done!: (n: string) => void;
    api.agent.goal.mockReturnValue(new Promise((r) => (done = r)));
    const r = await mount([codexSession({ goal: true, goalResume: true }), { type: 'status', state: 'idle' }, { type: 'goal', goal: { ...goal, status: 'paused' } }]);
    fireEvent.click(r.getByRole('button', { name: 'Clear the goal' }));
    await flush();
    expect(api.agent.goal).toHaveBeenCalledWith(ref, 'clear');
    expect(r.getByRole('button', { name: 'Resume the goal' })).toBeDisabled();
    fireEvent.click(r.getByRole('button', { name: 'Resume the goal' }));
    expect(api.agent.goal).toHaveBeenCalledTimes(1);
    await act(async () => done('Goal cleared.'));
    await flush();
    expect(r.getByRole('button', { name: 'Resume the goal' })).not.toBeDisabled();
  });

  it('disables Resume and Clear while either runs, and shows a refused resume', async () => {
    let fail!: (e: Error) => void;
    api.agent.goal.mockReturnValue(new Promise((_r, j) => (fail = j)));
    const r = await mount([codexSession({ goal: true, goalResume: true }), { type: 'status', state: 'idle' }, { type: 'goal', goal: { ...goal, status: 'blocked' } }]);
    fireEvent.click(r.getByRole('button', { name: 'Resume the goal' }));
    await flush();
    expect(r.getByRole('button', { name: 'Resume the goal' })).toBeDisabled();
    expect(r.getByRole('button', { name: 'Clear the goal' })).toBeDisabled();
    fireEvent.click(r.getByRole('button', { name: 'Clear the goal' }));
    expect(api.agent.goal).toHaveBeenCalledTimes(1);
    await act(async () => fail(new Error('The goal is already active.')));
    await flush();
    expect(r.getByRole('alert')).toHaveTextContent('The goal is already active.');
    expect(r.getByRole('button', { name: 'Resume the goal' })).not.toBeDisabled();
  });

  it('is gone when the goal is cleared', async () => {
    const r = await mount([codexSession({ goal: true }), { type: 'status', state: 'idle' }, { type: 'goal', goal }, { type: 'goal', goal: null }]);
    expect(r.container.querySelector('[data-agent-goal]')).toBeNull();
  });
});

describe('a session that does not report the capabilities (Claude, or an older host)', () => {
  it('sends /compact and /goal as text, shows no goal row and no Clear', async () => {
    const r = await mount([codexSession({}), { type: 'status', state: 'idle' }], (v) => delete (v as Partial<AgentView>).goal);
    await type(r, '/compact');
    await type(r, '/goal ship it');
    expect(api.agent.send.mock.calls).toEqual([
      [ref, '/compact'],
      [ref, '/goal ship it'],
    ]);
    expect(api.agent.compact).not.toHaveBeenCalled();
    expect(api.agent.goal).not.toHaveBeenCalled();
    expect(r.container.querySelector('[data-agent-goal]')).toBeNull();
  });

  it('shows a goal it reports without Clear when the session no longer keeps goals', async () => {
    const r = await mount([codexSession({ goal: false }), { type: 'status', state: 'idle' }, { type: 'goal', goal }]);
    expect(r.container.querySelector('[data-agent-goal]')).not.toBeNull();
    expect(r.queryByRole('button', { name: 'Clear the goal' })).toBeNull();
  });

  it('offers no Resume without goalResume (an older host), and refuses a typed /goal resume instead of setting it', async () => {
    const r = await mount([codexSession({ goal: true }), { type: 'status', state: 'idle' }, { type: 'goal', goal: { ...goal, status: 'paused' } }]);
    expect(r.getByRole('button', { name: 'Clear the goal' })).toBeInTheDocument();
    expect(r.queryByRole('button', { name: 'Resume the goal' })).toBeNull();
    await type(r, '/goal resume');
    expect(r.getByRole('alert')).toHaveTextContent('This Codex session cannot resume a goal from the pane. Restart it to update.');
    expect((r.getByRole('textbox') as HTMLTextAreaElement).value).toBe('/goal resume');
    expect(api.agent.goal).not.toHaveBeenCalled();
    expect(api.agent.send).not.toHaveBeenCalled();
    // Neither does Resume appear when the goal capability is gone, whatever goalResume says.
    r.unmount();
    const gone = await mount([codexSession({ goal: false, goalResume: true }), { type: 'status', state: 'idle' }, { type: 'goal', goal: { ...goal, status: 'paused' } }]);
    expect(gone.queryByRole('button', { name: 'Resume the goal' })).toBeNull();
  });
});
