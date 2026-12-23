// @vitest-environment jsdom
/**
 * agy's controls in the pane (docs/proposals/_active_agy-harness.md wave A1, AT-A1-7): the `/` list with its cost and
 * risk hints and a refused `/goal`, the model and thinking pickers, the context meter with no cost, and the plan with
 * skipped and failed steps. Generic pane plumbing fed by the adapter's events.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';
import { AGY_GOAL_REFUSAL } from '@shared/agent/agy';
import { THINKING_SETTING, type AgentEvent, type HarnessCapabilities } from '@shared/agent/types';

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
      sendQueuedNow: vi.fn(),
      cancelQueued: vi.fn(),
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

const agySession: AgentEvent = {
  type: 'session',
  sessionId: '3f2a9c4e-5b6d-4e7f-8a9b-0c1d2e3f4a5b',
  harness: 'agy',
  model: 'Gemini Neon',
  capabilities: { commands: 'slash', usage: { tokens: true, contextWindow: true, costUsd: false, rateLimits: false } } as HarnessCapabilities,
  setup: { model: 'Gemini Neon', permissionMode: 'Ask', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
};
const IDLE: AgentEvent = { type: 'status', state: 'idle' };
const COMMANDS: AgentEvent = {
  type: 'commands',
  commands: [
    { name: 'swarm', description: 'agents in parallel', argumentHint: '', hint: 'quota heavy: agy runs several agents in parallel ("Preview & Quota Heavy")' },
    { name: 'goal', description: 'a goal', argumentHint: '', refused: AGY_GOAL_REFUSAL },
    { name: 'usage', description: 'context and quota', argumentHint: '' },
  ],
};
const MODELS: AgentEvent = {
  type: 'models',
  models: [
    { id: 'gemini-neon', label: 'Gemini Neon' },
    { id: 'gemini-carbon', label: 'Gemini Carbon' },
  ],
  current: 'gemini-neon',
};
const SETTINGS: AgentEvent = {
  type: 'settings',
  settings: [
    { id: 'agyLevel', label: 'Permissions', choices: [{ id: 'default', label: 'Ask' }], current: 'default' },
    {
      id: THINKING_SETTING,
      label: 'Thinking',
      choices: [
        { id: 'low', label: 'Low' },
        { id: 'high', label: 'High' },
      ],
      current: 'low',
    },
  ],
};

async function mount(events: AgentEvent[]) {
  let view = emptyAgentView('e');
  events.forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
  const snap = { ...view, agentId: 'ag', cwd: '/repo', harness: 'agy', link: 'attached', linkDetail: null } as AgentSnapshot;
  api.agent.snapshot.mockResolvedValue(snap);
  const r = render(<AgentPane projectId={LOCAL} agentId="ag" active />);
  await flush();
  return r;
}

const box = (r: ReturnType<typeof render>): HTMLTextAreaElement => r.getByRole('textbox') as HTMLTextAreaElement;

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

describe("agy's / list", () => {
  it("lists agy's commands with their cost or risk hint, and /goal as not run from the pane", async () => {
    const r = await mount([agySession, IDLE, COMMANDS]);
    fireEvent.change(box(r), { target: { value: '/' } });
    const list = r.getByRole('listbox', { name: 'Commands and skills' });
    const options = within(list).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining('/goal'),
      expect.stringContaining('/swarm'),
      expect.stringContaining('/usage'),
    ]);
    expect(options[1]!.querySelector('[data-agent-command-hint]')).toHaveTextContent(/quota heavy/);
    expect(options[0]!.querySelector('[data-agent-command-refused]')).toHaveTextContent('not run from the pane');
    expect(options[0]).toHaveAttribute('aria-disabled', 'true');
    expect(options[2]!.querySelector('[data-agent-command-hint], [data-agent-command-refused]')).toBeNull();
  });

  it('a listed command is sent as typed; /goal is refused with why and stays in the box', async () => {
    const r = await mount([agySession, IDLE, COMMANDS]);
    fireEvent.change(box(r), { target: { value: '/swarm build it' } });
    fireEvent.keyDown(box(r), { key: 'Enter' });
    await flush();
    expect(api.agent.send).toHaveBeenCalledWith(ref, '/swarm build it');
    fireEvent.change(box(r), { target: { value: 'first\n/goal ship it' } });
    fireEvent.keyDown(box(r), { key: 'Enter' });
    await flush();
    expect(api.agent.send).toHaveBeenCalledTimes(1);
    expect(r.getByRole('alert')).toHaveTextContent('/goal is not run from the pane');
    expect(box(r).value).toBe('first\n/goal ship it');
    // In any case, after a no-break space too.
    for (const text of ['/GOAL x', ' /goal x']) {
      fireEvent.change(box(r), { target: { value: text } });
      fireEvent.keyDown(box(r), { key: 'Enter' });
      await flush();
      expect(api.agent.send).toHaveBeenCalledTimes(1);
      expect(box(r).value).toBe(text);
    }
  });

  it("a message the session refuses (agy's list not yet announced) comes back to the box with why", async () => {
    const r = await mount([agySession, IDLE]);
    api.agent.send.mockRejectedValueOnce(new Error(AGY_GOAL_REFUSAL));
    fireEvent.change(box(r), { target: { value: '/goal ship it' } });
    fireEvent.keyDown(box(r), { key: 'Enter' });
    await flush();
    expect(api.agent.send).toHaveBeenCalledWith(ref, '/goal ship it');
    expect(r.getByRole('alert')).toHaveTextContent('/goal is not run from the pane');
    expect(box(r).value).toBe('/goal ship it');
  });
});

describe("agy's model and thinking pickers", () => {
  it("the model picker sends agy's option value; the thinking picker the thinking setting", async () => {
    const r = await mount([agySession, IDLE, MODELS, SETTINGS]);
    const model = r.container.querySelector('[data-agent-model]')!;
    expect(model).toHaveAccessibleName('Model: Gemini Neon');
    fireEvent.pointerDown(model, { button: 0, ctrlKey: false });
    const menu = screen.getByRole('menu');
    expect(menu).toHaveTextContent("Antigravity's own settings are not changed.");
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: 'Gemini Carbon' }));
    expect(api.agent.setModel).toHaveBeenCalledWith(ref, 'gemini-carbon');
    const thinking = r.container.querySelector(`[data-agent-setting="${THINKING_SETTING}"]`)!;
    fireEvent.pointerDown(thinking, { button: 0, ctrlKey: false });
    fireEvent.click(within(screen.getByRole('menu')).getByRole('menuitemcheckbox', { name: 'High' }));
    expect(api.agent.setSetting).toHaveBeenCalledWith(ref, THINKING_SETTING, 'high');
  });
});

describe("agy's usage meter and plan", () => {
  it('the context meter shows, never a cost', async () => {
    const r = await mount([agySession, IDLE, { type: 'usage', input: 900, output: 40, cachedInput: 300, contextUsed: 104858, contextWindow: 1048576 }]);
    const meter = r.container.querySelector('[data-agent-usage]');
    expect(meter?.querySelector('[data-agent-usage-context]')).not.toBeNull();
    expect(meter?.textContent).toContain('10%');
    expect(meter?.querySelector('[data-agent-usage-cost]')).toBeNull();
  });

  it('a skipped and a failed step read as such and are not counted done', async () => {
    const r = await mount([
      agySession,
      IDLE,
      {
        type: 'plan',
        steps: [
          { text: 'Read', status: 'done' },
          { text: 'Edit', status: 'active' },
          { text: 'Docs', status: 'skipped' },
          { text: 'Ship', status: 'failed' },
        ],
      },
    ]);
    const plan = r.getByRole('region', { name: 'Plan' });
    expect(plan).toHaveTextContent('1/4 done');
    expect(plan).toHaveTextContent('1 failed');
    const words = [...plan.querySelectorAll('[data-agent-plan-word]')].map((w) => w.textContent);
    expect(words).toEqual(['skipped', 'failed']);
    expect(within(plan).getAllByRole('listitem')[2]).toHaveTextContent('(skipped)');
  });
});

describe("agy's plan limits (wave A3, AT-A3-2)", () => {
  const LIMITS: AgentEvent = { type: 'limits', fiveHour: { used: 25 }, sevenDay: { used: 50 } };

  it("are drawn when the host's harness.yaml has an agy section naming them, beside the usage meter", async () => {
    api.agent.harnessStatus.mockResolvedValue({
      config: { agy: { colors: true, separator: ' | ', lines: [['five-hour-limit', 'weekly-limit', 'context-used']] } },
      notices: [],
    });
    const r = await mount([agySession, IDLE, LIMITS, { type: 'usage', input: 1, output: 1, cachedInput: 0, contextUsed: 10, contextWindow: 100 }]);
    const limits = r.container.querySelector('[data-agent-limits]')!;
    expect([...limits.querySelectorAll('[data-agent-limit]')].map((e) => e.textContent)).toEqual(['5h 75% left', '7d 50% left']);
    expect(r.container.querySelector('[data-agent-usage-context]')).not.toBeNull();
  });

  it("are not drawn with no agy section, nor by another harness's section", async () => {
    api.agent.harnessStatus.mockResolvedValue({
      config: { claude: { colors: true, separator: ' | ', lines: [['five-hour-limit', 'weekly-limit']] } },
      notices: [],
    });
    const r = await mount([agySession, IDLE, LIMITS]);
    expect(r.container.querySelector('[data-agent-limits]')).toBeNull();
  });
});
