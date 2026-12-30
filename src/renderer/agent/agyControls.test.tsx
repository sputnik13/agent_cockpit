// @vitest-environment jsdom
/**
 * agy's controls in the pane (docs/design/agent-pane-controls.md wave A1, AT-A1-7): the `/` list with its cost and
 * risk hints and a refused `/goal`, the model and thinking pickers, the context meter with no cost, and the plan with
 * skipped and failed steps. Generic pane plumbing fed by the adapter's events.
 */
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { LOCAL, agentApi as api, flush, mountAgentPane, setupAgentPaneTest } from '../testing/agentPaneHarness';

import { AGY_GOAL_REFUSAL } from '@shared/agent/agy';
import { settingMenuEntries } from './SessionPickers';
import { THINKING_SETTING, type AgentEvent, type HarnessCapabilities } from '@shared/agent/types';

const ref = { projectId: LOCAL, agentId: 'ag' };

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

const mount = (events: AgentEvent[]) => mountAgentPane(events, { harness: 'agy' });

const box = (r: ReturnType<typeof render>): HTMLTextAreaElement => r.getByRole('textbox') as HTMLTextAreaElement;

setupAgentPaneTest();

describe("agy's / list", () => {
  it("lists agy's commands with their cost or risk hint, and /goal as not run from the pane", async () => {
    const r = await mount([agySession, IDLE, COMMANDS]);
    fireEvent.change(box(r), { target: { value: '/' } });
    const list = r.getByRole('listbox', { name: 'Commands and skills' });
    const options = within(list).getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining('/goal'),
      expect.stringContaining('/restart'),
      expect.stringContaining('/swarm'),
      expect.stringContaining('/usage'),
    ]);
    expect(options[2]!.querySelector('[data-agent-command-hint]')).toHaveTextContent(/quota heavy/);
    expect(options[0]!.querySelector('[data-agent-command-refused]')).toHaveTextContent('not run from the pane');
    expect(options[0]).toHaveAttribute('aria-disabled', 'true');
    expect(options[3]!.querySelector('[data-agent-command-hint], [data-agent-command-refused]')).toBeNull();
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

describe("agy's Permissions picker: a restart only when nothing would be cut", () => {
  const LEVELS = (current: string): AgentEvent => ({
    type: 'settings',
    settings: [
      {
        id: 'agyLevel',
        label: 'Permissions',
        current,
        choices: [
          { id: 'plan', label: 'Plan', tone: 'changed' },
          { id: 'default', label: 'Ask' },
          { id: 'auto', label: 'Auto', tone: 'changed' },
          { id: 'skip-permissions', label: 'Skip permissions', tone: 'danger' },
        ],
      },
    ],
  });
  const APPROVAL: AgentEvent = {
    type: 'approval',
    requestId: 'perm-1',
    kind: 'tool',
    title: 'echo placeholder',
    detail: 'echo placeholder',
    choices: [
      { id: 'allow', label: 'Allow', scope: 'once' },
      { id: 'deny', label: 'Deny', scope: 'deny' },
    ],
  };
  const open = (r: ReturnType<typeof render>): HTMLElement => {
    fireEvent.pointerDown(r.container.querySelector('[data-agent-setting="agyLevel"]')!, { button: 0, ctrlKey: false });
    return screen.getByRole('menu');
  };
  const choice = (menu: HTMLElement, name: string): HTMLElement => within(menu).getByRole('menuitemcheckbox', { name });

  it('idle: Skip permissions is offered, and picking it is its confirm', async () => {
    const r = await mount([agySession, IDLE, LEVELS('auto')]);
    const skip = choice(open(r), 'Skip permissions');
    expect(skip).not.toHaveAttribute('data-disabled');
    fireEvent.click(skip);
    expect(api.agent.setSetting).toHaveBeenCalledWith(ref, 'agyLevel', 'skip-permissions', true);
  });

  it('agy asking for an approval: Skip permissions is disabled with what to do, and the modes stay offered', async () => {
    const r = await mount([agySession, IDLE, LEVELS('auto'), { type: 'status', state: 'waiting' }, APPROVAL]);
    const menu = open(r);
    const skip = choice(menu, 'Skip permissions');
    expect(skip).toHaveAttribute('data-disabled');
    expect(skip).toHaveAccessibleDescription('Switching to Skip permissions restarts agy on this session: answer or stop the pending request first.');
    fireEvent.click(skip);
    expect(api.agent.setSetting).not.toHaveBeenCalled();
    // A mode is agy's own set_mode, no restart: still offered.
    expect(choice(menu, 'Plan')).not.toHaveAttribute('data-disabled');
    fireEvent.click(choice(menu, 'Plan'));
    expect(api.agent.setSetting).toHaveBeenCalledWith(ref, 'agyLevel', 'plan');
  });

  it('a turn running, or agy still starting: disabled with the reason', async () => {
    const running = await mount([agySession, IDLE, LEVELS('default'), { type: 'status', state: 'running' }]);
    expect(choice(open(running), 'Skip permissions')).toHaveAccessibleDescription(
      'Switching to Skip permissions restarts agy on this session: wait for the turn to end, or interrupt it.',
    );
    running.unmount();
    const starting = await mount([agySession, LEVELS('default')]);
    expect(choice(open(starting), 'Skip permissions')).toHaveAccessibleDescription(
      'Switching to Skip permissions restarts agy on this session: wait until agy has finished starting.',
    );
  });

  it('at Skip permissions with a turn running, leaving it is disabled for every mode', async () => {
    const r = await mount([agySession, IDLE, LEVELS('skip-permissions'), { type: 'status', state: 'running' }]);
    const menu = open(r);
    for (const name of ['Plan', 'Ask', 'Auto']) {
      expect(choice(menu, name)).toHaveAttribute('data-disabled');
      expect(choice(menu, name)).toHaveAccessibleDescription('Leaving Skip permissions restarts agy on this session: wait for the turn to end, or interrupt it.');
    }
  });

  it('a blocked choice sends nothing even if its menu item is selected (the entry itself refuses, not only the menu)', () => {
    const picked: string[] = [];
    const settings = (LEVELS('auto') as Extract<AgentEvent, { type: 'settings' }>).settings[0]!;
    const entries = settingMenuEntries(settings, 'Antigravity', (v) => picked.push(v), 'turn');
    const skip = entries.find((e) => 'label' in e && e.label === 'Skip permissions' && 'onSelect' in e) as { onSelect: () => void; disabled?: boolean };
    expect(skip.disabled).toBe(true);
    skip.onSelect();
    expect(picked).toEqual([]);
  });

  it("a change main still refuses (a race) reads as main's words, never Electron's wrapper", async () => {
    const r = await mount([agySession, IDLE, LEVELS('auto')]);
    api.agent.setSetting.mockRejectedValueOnce(
      new Error(
        "Error invoking remote method 'agent:set-setting': Error: Switching to Skip permissions restarts agy on this session: answer or stop the pending request first.",
      ),
    );
    fireEvent.click(choice(open(r), 'Skip permissions'));
    await flush();
    expect(r.getByRole('alert')).toHaveTextContent(/^Switching to Skip permissions restarts agy on this session: answer or stop the pending request first\.$/);
  });
});
