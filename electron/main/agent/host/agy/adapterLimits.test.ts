// @vitest-environment node
/**
 * Wave A3 rank 35 (docs/proposals/_active_agy-harness.md AT-A3-2): agy's plan limits in the pane, read through the
 * helper's `agent-usage agy` through main's reader of the host (here an {@link AgyUsageReader} over a stub read) over the
 * in-memory stand-in for the helper's ACP proxy. No agy, no helper, no model, and never `/usage` as a prompt. The "wanted"
 * gate (harness.yaml) and the per-host sharing over the production client factory are in `agyManager.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@shared/agent/types';
import { HELPER_TOO_OLD_FOR_AGY_USAGE, type AgyUsageGroup, type BrokerClient } from '../broker';
import type { StartOptions } from '../adapter';
import { AgyAdapter } from './adapter';
import { memoryAgyChoices } from './choices';
import { FakeAcpProxy } from './fakeAcpProxy';
import { AgyUsageReader, agyLimitsWanted, groupOf, limitsOfGroup } from './limits';
import { parseHarnessStatus } from '@shared/agent/harnessStatus';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
};

const GROUPS: AgyUsageGroup[] = [
  { name: 'Gemini', models: ['gemini-neon'], fiveHour: { remaining: 0.75, resetsAt: 1_800_000_000 }, weekly: { remaining: 0.5 } },
  { name: 'Claude and GPT', models: [], fiveHour: { remaining: 0.1 }, weekly: { remaining: 0.9, resetsAt: 1_800_100_000 } },
];

function setup(
  usage: () => Promise<AgyUsageGroup[] | null>,
  o: { reader?: AgyUsageReader; clock?: { t: number }; minMs?: number; noReader?: boolean } = {},
) {
  const t = new FakeAcpProxy();
  const events: AgentEvent[] = [];
  const agyUsage = vi.fn(usage);
  const client = { stop: vi.fn(async () => {}) } as unknown as BrokerClient;
  const clock = o.clock ?? { t: 1_000_000 };
  const reader = o.reader ?? new AgyUsageReader(o.minMs);
  const debug: string[] = [];
  const adapter = new AgyAdapter({
    transport: () => t,
    version: async () => '1.6.1',
    settleWaitMs: 50,
    stateTimeoutMs: 200,
    choices: memoryAgyChoices(),
    now: () => clock.t,
    debug: (m: string) => debug.push(m),
  });
  const broker = { client, id: 'broker-1', from: 0, sessionId: '', ...(o.noReader ? {} : { agyUsage: (now: number) => reader.read('host-1', now, agyUsage) }) };
  const so = { cwd: '/w', broker } as StartOptions;
  const started = adapter.start(so, (e) => events.push(e));
  started.catch(() => undefined);
  return { adapter, t, events, agyUsage, client, clock, started, debug, reader };
}

const limitsEvents = (events: AgentEvent[]) => events.filter((e): e is Extract<AgentEvent, { type: 'limits' }> => e.type === 'limits');
const prompts = (t: FakeAcpProxy): string[] =>
  t.sent('session/prompt').map((m) => ((m.params?.['prompt'] as { text?: string }[]) ?? []).map((b) => b.text ?? '').join(''));

afterEach(() => {
  vi.useRealTimers();
});

describe("agy's plan limits (AT-A3-2)", () => {
  it("are read once the view started and shown for the group of the model in use, as used percentages", async () => {
    const s = setup(async () => GROUPS);
    await s.started;
    await flush();
    expect(s.agyUsage).toHaveBeenCalledTimes(1);
    expect(limitsEvents(s.events).at(-1)).toEqual({
      type: 'limits',
      fiveHour: { used: 25, resetsAt: 1_800_000_000 },
      sevenDay: { used: 50 },
    });
    // Never a `/usage` prompt: the read is the helper's, outside the conversation.
    expect(prompts(s.t)).toEqual([]);
    expect(s.adapter.capabilities().usage?.rateLimits).toBe(true);
  });

  it("follow the model: another group's figures once the user picks a model of it, and none when its group is not certain", async () => {
    const s = setup(async () => GROUPS);
    await s.started;
    await flush();
    await s.adapter.setModel('claude-sonnet');
    await flush();
    expect(limitsEvents(s.events).at(-1)).toEqual({ type: 'limits', fiveHour: { used: 90 }, sevenDay: { used: 10, resetsAt: 1_800_100_000 } });
    // Another view's model change (agy's `config_option_update`, no turn here) moves the figures too.
    s.t.configModel = 'gemini-neon';
    s.t.update({ sessionUpdate: 'config_option_update', configOptions: s.t.configOptions() });
    await flush();
    expect(limitsEvents(s.events).at(-1)!.fiveHour).toEqual({ used: 25, resetsAt: 1_800_000_000 });
    s.t.configModel = 'claude-sonnet';
    s.t.update({ sessionUpdate: 'config_option_update', configOptions: s.t.configOptions() });
    await flush();
    expect(limitsEvents(s.events).at(-1)!.fiveHour).toEqual({ used: 90 });
    // Back to a model its group lists.
    await s.adapter.setModel('gemini-neon');
    await flush();
    expect(limitsEvents(s.events).at(-1)!.fiveHour).toEqual({ used: 25, resetsAt: 1_800_000_000 });
    // A model no group lists and whose family names two groups: no figure is guessed, none is ever sent.
    const two = setup(async () => [
      { name: 'Gemini Pro', models: [], weekly: { remaining: 0.2 } },
      { name: 'Gemini Flash', models: [], weekly: { remaining: 0.8 } },
    ]);
    await two.started;
    await flush();
    expect(two.agyUsage).toHaveBeenCalledTimes(1);
    expect(limitsEvents(two.events)).toEqual([]);
    // Moving from a certain group to an uncertain one clears what was shown (the fold replaces the limits).
    const off = setup(async () => [
      { name: 'Gemini', models: ['gemini-neon'], weekly: { remaining: 0.2 } },
      { name: 'Team A', models: [], weekly: { remaining: 0.8 } },
      { name: 'Team B', models: [], weekly: { remaining: 0.8 } },
    ]);
    await off.started;
    await flush();
    expect(limitsEvents(off.events).at(-1)).toEqual({ type: 'limits', sevenDay: { used: 80 } });
    await off.adapter.setModel('claude-sonnet');
    await flush();
    expect(limitsEvents(off.events).at(-1)).toEqual({ type: 'limits' });
  });

  it('after a turn read again, at most once per bound: a turn within it waits for the bound and reads once', async () => {
    const clock = { t: 1_000_000 };
    let remaining = 0.75;
    const s = setup(async () => [{ name: 'Gemini', models: ['gemini-neon'], fiveHour: { remaining } }], { clock, minMs: 60 });
    await s.started;
    await flush();
    expect(s.agyUsage).toHaveBeenCalledTimes(1);
    // Two turns inside the bound: no new run yet.
    remaining = 0.5;
    for (const text of ['one', 'two']) {
      s.adapter.send(text);
      await flush();
      s.t.endPrompt();
      await flush();
    }
    expect(s.agyUsage).toHaveBeenCalledTimes(1);
    // Once the bound passed, one read is made (not one per turn), and its figures are shown.
    clock.t += 60;
    await new Promise((r) => setTimeout(r, 120));
    await flush();
    expect(s.agyUsage).toHaveBeenCalledTimes(2);
    expect(limitsEvents(s.events).at(-1)!.fiveHour).toEqual({ used: 50 });
    // A turn after the bound reads at once.
    clock.t += 61;
    s.adapter.send('three');
    await flush();
    s.t.endPrompt();
    await flush();
    expect(s.agyUsage).toHaveBeenCalledTimes(3);
  });

  it("the panes of one host share main's read: a second view inside the bound does not run agy usage again", async () => {
    const reader = new AgyUsageReader();
    const clock = { t: 5_000_000 };
    const a = setup(async () => GROUPS, { reader, clock });
    await a.started;
    await flush();
    const b = setup(async () => GROUPS, { reader, clock });
    await b.started;
    await flush();
    expect(a.agyUsage).toHaveBeenCalledTimes(1);
    expect(b.agyUsage).not.toHaveBeenCalled();
    expect(limitsEvents(b.events).at(-1)!.fiveHour).toEqual({ used: 25, resetsAt: 1_800_000_000 });
  });

  it('none is read without main\'s reader (old wiring), and a read that is not wanted (null) shows none and clears what was shown', async () => {
    const bare = setup(async () => GROUPS, { noReader: true });
    await bare.started;
    await flush();
    expect(bare.agyUsage).not.toHaveBeenCalled();
    expect(limitsEvents(bare.events)).toEqual([]);

    const clock = { t: 1_000_000 };
    let wanted = true;
    const s = setup(async () => (wanted ? GROUPS : null), { clock, minMs: 1 });
    await s.started;
    await flush();
    expect(limitsEvents(s.events).at(-1)!.fiveHour).toEqual({ used: 25, resetsAt: 1_800_000_000 });
    // The host's harness.yaml no longer names an agy limit: the next read is null and what was shown goes.
    wanted = false;
    clock.t += 10;
    s.adapter.send('x');
    await flush();
    s.t.endPrompt();
    await flush();
    expect(s.agyUsage).toHaveBeenCalledTimes(2);
    expect(limitsEvents(s.events).at(-1)).toEqual({ type: 'limits' });
  });

  it("a helper too old to read them is not asked again by the view; another failure (a dropped channel too) is only a debug line, never agy's text, and is asked again", async () => {
    const clock = { t: 1_000_000 };
    const old = setup(async () => Promise.reject(new Error(HELPER_TOO_OLD_FOR_AGY_USAGE)), { clock, minMs: 1 });
    await old.started;
    await flush();
    clock.t += 10;
    old.adapter.send('x');
    await flush();
    old.t.endPrompt();
    await flush();
    expect(old.agyUsage).toHaveBeenCalledTimes(1);
    expect(limitsEvents(old.events)).toEqual([]);
    expect(old.events.filter((e) => e.type === 'notice')).toEqual([]);

    const failing = setup(async () => Promise.reject(new Error('agy usage failed: account someone@example.com')), { clock, minMs: 1 });
    await failing.started;
    await flush();
    clock.t += 10;
    failing.adapter.send('x');
    await flush();
    failing.t.endPrompt();
    await flush();
    expect(failing.agyUsage).toHaveBeenCalledTimes(2);
    expect(failing.debug.filter((m) => /plan limits/.test(m)).length).toBeGreaterThan(0);
    expect(failing.debug.join('\n')).not.toMatch(/example\.com/);
    expect(limitsEvents(failing.events)).toEqual([]);
  });

  it('unchanged figures are not sent again', async () => {
    const clock = { t: 1_000_000 };
    const s = setup(async () => GROUPS, { clock, minMs: 1 });
    await s.started;
    await flush();
    clock.t += 10;
    s.adapter.send('x');
    await flush();
    s.t.endPrompt();
    await flush();
    expect(s.agyUsage).toHaveBeenCalledTimes(2);
    expect(limitsEvents(s.events)).toHaveLength(1);
  });
});

describe('fork capability (AT-A3-3)', () => {
  it("is offered only once agy's initialize announced sessionCapabilities.fork (neither null nor false)", async () => {
    const cases: [unknown, boolean][] = [[{}, true], [true, true], [null, false], [false, false]];
    for (const [fork, offered] of cases) {
      const t = new FakeAcpProxy({ sessionFork: fork });
      const events: AgentEvent[] = [];
      const adapter = new AgyAdapter({ transport: () => t, version: async () => '1.6.1', settleWaitMs: 50, stateTimeoutMs: 200, choices: memoryAgyChoices() });
      await adapter.start({ cwd: '/w', broker: { client: { stop: vi.fn(async () => {}) } as unknown as BrokerClient, id: 'b', from: 0, sessionId: '' } } as StartOptions, (e) => events.push(e));
      expect(adapter.capabilities().fork).toBe(offered);
      expect((events.filter((e) => e.type === 'session').at(-1) as Extract<AgentEvent, { type: 'session' }>).capabilities.fork).toBe(offered);
    }
    // Not announced at all: none.
    const s = setup(async () => GROUPS);
    await s.started;
    expect(s.adapter.capabilities().fork).toBe(false);
  });
});

describe('limits helpers', () => {
  it('groupOf: the listing group, else the one family group, else the only group, else none', () => {
    const g = (name: string, models: string[] = []): AgyUsageGroup => ({ name, models, weekly: { remaining: 1 } });
    // B2: the model's family names a group with no window (kept by the helper and client): THAT group, so no figure,
    // never the other group's figures.
    const gemini: AgyUsageGroup = { name: 'Gemini Models', models: [], weekly: { remaining: 0.4 } };
    const claudeNoWindow: AgyUsageGroup = { name: 'Claude and GPT models', models: [] };
    expect(groupOf([gemini, claudeNoWindow], { value: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' })).toBe(claudeNoWindow);
    expect(limitsOfGroup(groupOf([gemini, claudeNoWindow], { value: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }))).toEqual({});
    // The model's family names no group: none (never the only other group).
    expect(groupOf([gemini], { value: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' })).toBeNull();
    // The only group lists models without this one: not its group.
    expect(groupOf([g('Models', ['gemini-3-pro'])], { value: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' })).toBeNull();
    expect(groupOf([g('Models', ['gemini-3-pro'])], { value: 'opaque', name: 'Opaque' })).toBeNull();
    expect(groupOf([g('Models', ['gemini-3-pro'])], null)).toBeNull();
    // A family group that lists other models is not the model's group either.
    expect(groupOf([g('Claude', ['claude-opus']), g('Gemini')], { value: 'claude-sonnet-4-5', name: '' })).toBeNull();
    expect(groupOf([], { value: 'x', name: 'X' })).toBeNull();
    expect(groupOf([g('A', ['m1']), g('B', ['m2'])], { value: 'm2', name: '' })!.name).toBe('B');
    expect(groupOf([g('Gemini'), g('Claude and GPT')], { value: 'opaque', name: 'Gemini 3 Pro' })!.name).toBe('Gemini');
    expect(groupOf([g('Gemini'), g('Claude and GPT')], { value: 'gpt-oss', name: '' })!.name).toBe('Claude and GPT');
    expect(groupOf([g('Gemini'), g('Claude and GPT')], { value: 'other', name: 'Other' })).toBeNull();
    expect(groupOf([g('Only')], { value: 'other', name: 'Other' })!.name).toBe('Only');
    expect(groupOf([g('Only')], null)!.name).toBe('Only');
    expect(groupOf([g('A'), g('B')], null)).toBeNull();
    // Two groups listing one model: not certain.
    expect(groupOf([g('A', ['m']), g('B', ['m'])], { value: 'm', name: '' })).toBeNull();
  });

  it('limitsOfGroup: used percentage with one decimal, clamped, reset time only when known', () => {
    expect(limitsOfGroup(null)).toEqual({});
    expect(limitsOfGroup({ name: 'g', models: [], fiveHour: { remaining: 0.333 }, weekly: { remaining: 1.5, resetsAt: 7 } })).toEqual({
      fiveHour: { used: 66.7 },
      sevenDay: { used: 0, resetsAt: 7 },
    });
    expect(limitsOfGroup({ name: 'g', models: [], weekly: { remaining: -1 } })).toEqual({ sevenDay: { used: 100 } });
  });

  it('AgyUsageReader: shares a read per host inside the bound (failed ones too), runs a new one after it; hosts apart', async () => {
    const agyUsage = vi.fn(async (): Promise<AgyUsageGroup[]> => Promise.reject(new Error('no')));
    const reader = new AgyUsageReader(50);
    const first = reader.read('h', 100, agyUsage);
    await expect(first.result).rejects.toThrow('no');
    expect(first).toMatchObject({ fresh: true, at: 100, nextAt: 150 });
    const second = reader.read('h', 149, agyUsage);
    expect(second).toMatchObject({ fresh: false, at: 100, nextAt: 150 });
    await flush();
    expect(agyUsage).toHaveBeenCalledTimes(1);
    // Another host has its own read.
    await reader.read('other', 149, agyUsage).result.catch(() => undefined);
    expect(agyUsage).toHaveBeenCalledTimes(2);
    const third = reader.read('h', 150, agyUsage);
    expect(third.fresh).toBe(true);
    await third.result.catch(() => undefined);
    expect(agyUsage).toHaveBeenCalledTimes(3);
    // The bound by default is a minute.
    const def = new AgyUsageReader();
    def.read('h', 0, agyUsage);
    expect(def.read('h', 59_999, agyUsage).fresh).toBe(false);
    expect(def.read('h', 60_000, agyUsage).fresh).toBe(true);
  });

  it('agyLimitsWanted: only an agy section naming a limit item', () => {
    const wanted = (yaml: string) => agyLimitsWanted(parseHarnessStatus(yaml));
    expect(wanted('version: 1\nagy:\n  lines:\n    - [five-hour-limit]\n')).toBe(true);
    expect(wanted('version: 1\nagy:\n  lines:\n    - [model, weekly-limit]\n')).toBe(true);
    expect(wanted('version: 1\nagy:\n  lines:\n    - [model, context-used]\n')).toBe(false);
    expect(wanted('version: 1\nclaude:\n  lines:\n    - [five-hour-limit, weekly-limit]\n')).toBe(false);
    expect(agyLimitsWanted({ config: null, notices: [] })).toBe(false);
  });
});
