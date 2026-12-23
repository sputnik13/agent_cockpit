// @vitest-environment jsdom
/**
 * Pi's thinking picker and typed `/thinking`, `/compact` with instructions, its `/` list and Send now
 * (docs/design/agent-pane-controls.md "Current inventory", Pi; agent-harness-inventory.md gaps 17, 19, 20, 21). Each
 * is generic pane plumbing fed by the adapter's events and gated on the capabilities the session reports; a view
 * without them (an older host) sends the text as before.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';
import type { AgentEvent, AgentSetting, HarnessCapabilities } from '@shared/agent/types';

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
import { parseThinkingCommand } from './thinkingCommand';

const LOCAL = 'p-local';
const ref = { projectId: LOCAL, agentId: 'ag' };
const PI_CAPS: Partial<HarnessCapabilities> = { steer: true, compact: true, compactInstructions: true, modelCommand: true, thinkingCommand: true };

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
};

const piSession = (caps: Partial<HarnessCapabilities>): AgentEvent => ({
  type: 'session',
  sessionId: '0b6f4d2e-1a3c-4e5f-8a9b-0c1d2e3f4a5b',
  harness: 'pi',
  model: 'thinker',
  capabilities: caps as HarnessCapabilities,
  setup: { model: 'thinker', permissionMode: 'tools-configured', settingSources: [], mcp: [], notLoaded: [], unsupported: [] },
});

const TOOLS: AgentSetting = {
  id: 'toolAccess',
  label: 'Tools',
  choices: [
    { id: 'tools-configured', label: "Pi's configured tools", tone: 'danger' },
    { id: 'tools-read-only', label: 'Read-only tools' },
  ],
  current: 'tools-configured',
};
const THINKING: AgentSetting = {
  id: 'thinking',
  label: 'Thinking',
  choices: ['off', 'low', 'medium', 'high', 'xhigh'].map((id) => ({ id, label: id === 'xhigh' ? 'Extra high' : id[0]!.toUpperCase() + id.slice(1) })),
  current: 'medium',
  note: "From Pi's next model request",
};
const SETTINGS: AgentEvent = { type: 'settings', settings: [TOOLS, THINKING] };
const IDLE: AgentEvent = { type: 'status', state: 'idle' };

async function mount(events: AgentEvent[]) {
  let view = emptyAgentView('e');
  events.forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
  const snap: AgentSnapshot = { ...view, agentId: 'ag', cwd: '/repo', harness: 'pi', link: 'attached', linkDetail: null };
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

const draftOf = (r: ReturnType<typeof render>): string => (r.getByRole('textbox') as HTMLTextAreaElement).value;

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

describe('the Pi thinking picker', () => {
  it('names the level Pi reports and sends a pick as the thinking setting, for this session only', async () => {
    const r = await mount([piSession(PI_CAPS), SETTINGS, IDLE]);
    const trigger = r.container.querySelector('[data-agent-setting="thinking"]')!;
    expect(trigger).toHaveAccessibleName(/Thinking: Medium/);
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false });
    const menu = screen.getByRole('menu');
    expect(menu).toHaveTextContent('Applies to this session only.');
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: 'Extra high' }));
    expect(api.agent.setSetting).toHaveBeenCalledWith(ref, 'thinking', 'xhigh');
  });

  it('a model without levels (no thinking setting) shows no picker', async () => {
    const r = await mount([piSession(PI_CAPS), { type: 'settings', settings: [TOOLS] }, IDLE]);
    expect(r.container.querySelector('[data-agent-setting="thinking"]')).toBeNull();
  });
});

describe('/thinking typed in a Pi session', () => {
  it('/thinking <level> sets it through the setting, by id or label, never as a message', async () => {
    const r = await mount([piSession(PI_CAPS), SETTINGS, IDLE]);
    await type(r, '/thinking high');
    expect(api.agent.setSetting).toHaveBeenLastCalledWith(ref, 'thinking', 'high');
    expect(r.getByText('Thinking set to High')).toBeInTheDocument();
    await type(r, '/thinking EXTRA HIGH');
    expect(api.agent.setSetting).toHaveBeenLastCalledWith(ref, 'thinking', 'xhigh');
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it('/thinking alone names the level and the levels; the level in use again sends nothing', async () => {
    const r = await mount([piSession(PI_CAPS), SETTINGS, IDLE]);
    await type(r, '/thinking');
    expect(r.getByText(/Pi thinks at Medium\. This model offers off, low, medium, high, xhigh/)).toBeInTheDocument();
    await type(r, '/thinking medium');
    expect(r.getByText('Pi already thinks at Medium.')).toBeInTheDocument();
    expect(api.agent.setSetting).not.toHaveBeenCalled();
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it('a level the model does not offer is refused with the text kept', async () => {
    const r = await mount([piSession(PI_CAPS), SETTINGS, IDLE]);
    await type(r, '/thinking max');
    expect(r.getByRole('alert')).toHaveTextContent('Pi offers no thinking level "max" for this model: choose one of off, low, medium, high, xhigh.');
    expect(draftOf(r)).toBe('/thinking max');
    expect(api.agent.setSetting).not.toHaveBeenCalled();
  });

  it("a refused set shows Pi's reason", async () => {
    api.agent.setSetting.mockRejectedValue(new Error('Could not change the setting: Invalid thinking level'));
    const r = await mount([piSession(PI_CAPS), SETTINGS, IDLE]);
    await type(r, '/thinking high');
    expect(r.getByRole('alert')).toHaveTextContent('Could not change the setting: Invalid thinking level');
  });

  it('an older host without the capability sends /thinking as text, as before', async () => {
    const r = await mount([piSession({}), SETTINGS, IDLE]);
    await type(r, '/thinking high');
    expect(api.agent.send).toHaveBeenCalledWith(ref, '/thinking high');
    expect(api.agent.setSetting).not.toHaveBeenCalled();
  });
});

describe('/compact in a Pi session', () => {
  it('runs with the instructions where the session takes them; alone it sends none', async () => {
    const r = await mount([piSession(PI_CAPS), IDLE]);
    await type(r, '/compact keep the open questions');
    expect(api.agent.compact).toHaveBeenLastCalledWith(ref, 'keep the open questions');
    await type(r, '/compact');
    expect(api.agent.compact).toHaveBeenLastCalledWith(ref);
    expect(api.agent.send).not.toHaveBeenCalled();
  });

  it('is refused while a turn runs, the text kept', async () => {
    const r = await mount([piSession(PI_CAPS), IDLE, { type: 'turn', phase: 'started', turnId: 't1' }, { type: 'status', state: 'running' }]);
    await type(r, '/compact keep it');
    expect(r.getByRole('alert')).toHaveTextContent('Pi is working: compact when the current turn has ended.');
    expect(draftOf(r)).toBe('/compact keep it');
    expect(api.agent.compact).not.toHaveBeenCalled();
  });

  it("Pi's refusal is shown", async () => {
    api.agent.compact.mockRejectedValue(new Error('Could not compact the conversation: Nothing to compact (session too small)'));
    const r = await mount([piSession(PI_CAPS), IDLE]);
    await type(r, '/compact');
    expect(r.getByRole('alert')).toHaveTextContent('Nothing to compact (session too small)');
  });

  it('a session that compacts without instructions still refuses text after /compact', async () => {
    const r = await mount([piSession({ compact: true }), IDLE]);
    await type(r, '/compact keep it');
    expect(r.getByRole('alert')).toHaveTextContent('Pi compacts without instructions: send /compact on its own.');
    expect(api.agent.compact).not.toHaveBeenCalled();
  });
});

describe("Pi's / list and Send now", () => {
  it("offers Pi's commands next to the pane's own; picking one completes it and it is sent as a message", async () => {
    const r = await mount([
      piSession(PI_CAPS),
      {
        type: 'commands',
        commands: [
          { name: 'rename', description: 'Rename this session and its tab', argumentHint: '<name>', source: 'builtin' },
          { name: 'compact', description: 'Compact the conversation now', argumentHint: '[instructions]', source: 'builtin' },
          { name: 'review', description: 'Review the diff', argumentHint: '', source: 'plugin' },
          { name: 'skill:lint', description: 'Lint everything', argumentHint: '', source: 'skill' },
        ],
      },
      IDLE,
    ]);
    fireEvent.change(r.getByRole('textbox'), { target: { value: '/' } });
    await flush();
    const list = r.getByRole('listbox');
    expect(within(list).getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringContaining('/compact'),
      expect.stringContaining('/rename'),
      expect.stringContaining('/review'),
      expect.stringContaining('/skill:lint'),
    ]);
    await type(r, '/review src/');
    expect(api.agent.send).toHaveBeenCalledWith(ref, '/review src/');
  });

  it('a queued message offers Send now where the Pi session reports steer, and it goes through queue send-now', async () => {
    const r = await mount([
      piSession(PI_CAPS),
      IDLE,
      { type: 'turn', phase: 'started', turnId: 't1' },
      { type: 'status', state: 'running' },
      { type: 'queue', items: [{ id: 'q1', text: 'also check the tests' }] },
    ]);
    fireEvent.click(r.getByRole('button', { name: 'Send queued message 1 now' }));
    await flush();
    expect(api.agent.sendQueuedNow).toHaveBeenCalledWith(ref, 'q1');
  });

  it('an older Pi view without steer offers no Send now', async () => {
    const r = await mount([
      piSession({}),
      IDLE,
      { type: 'turn', phase: 'started', turnId: 't1' },
      { type: 'status', state: 'running' },
      { type: 'queue', items: [{ id: 'q1', text: 'later' }] },
    ]);
    expect(r.queryByRole('button', { name: 'Send queued message 1 now' })).toBeNull();
  });
});

describe('parseThinkingCommand', () => {
  it('is null without the capability or for other text', () => {
    expect(parseThinkingCommand('/thinking high', undefined, [THINKING], 'Pi')).toBeNull();
    expect(parseThinkingCommand('/thinking high', { thinkingCommand: false }, [THINKING], 'Pi')).toBeNull();
    expect(parseThinkingCommand('/thinkingly', { thinkingCommand: true }, [THINKING], 'Pi')).toBeNull();
    expect(parseThinkingCommand('think /thinking high', { thinkingCommand: true }, [THINKING], 'Pi')).toBeNull();
  });
  it('says the model has no levels when the setting is absent', () => {
    expect(parseThinkingCommand('/thinking', { thinkingCommand: true }, [TOOLS], 'Pi')).toEqual({
      kind: 'show',
      text: 'The model Pi is using has no thinking levels to choose from.',
    });
    expect(parseThinkingCommand('/thinking high', { thinkingCommand: true }, [], 'Pi')?.kind).toBe('refused');
  });
});
