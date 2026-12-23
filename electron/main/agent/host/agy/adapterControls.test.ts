// @vitest-environment node
/**
 * Wave A1 (docs/proposals/_active_agy-harness.md AT-A1-*): agy's `/` list, model and thinking pickers, usage meter
 * and plan, over the in-memory stand-in for the helper's ACP proxy (`fakeAcpProxy.ts`). No agy, no helper, no model.
 */
import { describe, expect, it, vi } from 'vitest';
import { THINKING_SETTING, type AgentEvent, type AgentSetting } from '@shared/agent/types';
import { AGY_GOAL_REFUSAL, type AgyLevel } from '@shared/agent/agy';
import type { BrokerClient } from '../broker';
import type { StartOptions } from '../adapter';
import { AcpClient } from '../acp/client';
import { AgyAdapter, OLD_HELPER_CONFIG_MESSAGE } from './adapter';
import { memoryAgyChoices, type AgyChoiceStore } from './choices';
import { FAKE_SESSION, FakeAcpProxy, MODELS, MODES, type FakeOptions } from './fakeAcpProxy';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
};

function setup(
  opts: FakeOptions = {},
  start: { sessionId?: string; level?: AgyLevel; choices?: AgyChoiceStore; requestTimeoutMs?: number } = {},
) {
  const t = new FakeAcpProxy(opts);
  const events: AgentEvent[] = [];
  const stop = vi.fn(async () => {});
  const client = { stop } as unknown as BrokerClient;
  const choices = start.choices ?? memoryAgyChoices();
  const adapter = new AgyAdapter({
    transport: () => t,
    version: async () => '1.6.1',
    settleWaitMs: 50,
    stateTimeoutMs: 200,
    choices,
    ...(start.requestTimeoutMs ? { requestTimeoutMs: start.requestTimeoutMs } : {}),
  });
  const so = {
    cwd: '/w',
    ...(start.level ? { permissions: { agyLevel: start.level } } : {}),
    broker: { client, id: 'broker-1', from: 0, sessionId: start.sessionId ?? '' },
  } as StartOptions;
  const started = adapter.start(so, (e) => events.push(e));
  started.catch(() => undefined);
  return { adapter, t, events, stop, started, choices };
}

const of = <T extends AgentEvent['type']>(events: AgentEvent[], type: T): Extract<AgentEvent, { type: T }>[] =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);
const settingsOf = (events: AgentEvent[]): AgentSetting[] => of(events, 'settings').at(-1)?.settings ?? [];
const thinkingOf = (events: AgentEvent[]): AgentSetting | undefined => settingsOf(events).find((x) => x.id === THINKING_SETTING);
const notices = (events: AgentEvent[], code?: string): string[] => of(events, 'notice').filter((n) => !code || n.code === code).map((n) => n.text);
const configSent = (t: FakeAcpProxy): unknown[] => t.sent('session/set_config_option').map((m) => m.params);

describe("agy's / list (AT-A1-1)", () => {
  it('is the commands event: names without the slash, descriptions plain, hints, /goal marked refused; a later update replaces it', async () => {
    const s = setup();
    await s.started;
    s.t.update({
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: '/swarm', description: 'Preview & Quota Heavy‮: agents' },
        { name: 'schedule', description: 'timers' },
        { name: 'learn', description: 'skills' },
        { name: 'goal', description: 'a goal' },
        { name: 'my-skill', description: 'the user’s skill' },
        { name: '', description: 'no name' },
        { description: 'no name at all' },
        { name: 'swarm', description: 'a duplicate' },
      ],
    });
    const list = of(s.events, 'commands').at(-1)!.commands;
    expect(list.map((c) => c.name)).toEqual(['swarm', 'schedule', 'learn', 'goal', 'my-skill']);
    expect(list[0]!.description).toBe('Preview & Quota Heavy : agents');
    expect(list[0]!.hint).toMatch(/quota heavy/i);
    expect(list[1]!.hint).toMatch(/timers/);
    expect(list[2]!.hint).toMatch(/writes agy skill or rule files/);
    expect(list[3]!.refused).toBe(AGY_GOAL_REFUSAL);
    expect(list[4]).toEqual({ name: 'my-skill', description: 'the user’s skill', argumentHint: '' });
    // agy announces again after a config or mode change: the list follows.
    s.t.update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'usage', description: 'u' }] });
    expect(of(s.events, 'commands').at(-1)!.commands.map((c) => c.name)).toEqual(['usage']);
    // An unchanged list is not sent again; one that is not a list keeps the last.
    const n = of(s.events, 'commands').length;
    s.t.update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'usage', description: 'u' }] });
    s.t.update({ sessionUpdate: 'available_commands_update', availableCommands: 'x' });
    expect(of(s.events, 'commands')).toHaveLength(n);
  });

  it("a command named like an Object member gets no hint from the prototype; the event stays plain data", async () => {
    const names = ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf'];
    const s = setup();
    await s.started;
    s.t.update({ sessionUpdate: 'available_commands_update', availableCommands: names.map((name) => ({ name, description: 'x' })) });
    const event = of(s.events, 'commands').at(-1)!;
    expect(event.commands.map((c) => c.name)).toEqual(names);
    for (const c of event.commands) expect(c).not.toHaveProperty('hint');
    expect(() => structuredClone(event)).not.toThrow();
  });

  it('a listed command and an unannounced one are sent as typed; capabilities report the slash list', async () => {
    const s = setup();
    await s.started;
    s.t.update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'learn', description: 'x' }] });
    s.adapter.send('/learn this');
    await flush();
    s.t.endPrompt();
    await flush();
    s.adapter.send('/no-such-command');
    expect(s.t.sent('session/prompt').map((m) => (m.params?.['prompt'] as { text: string }[])[0]!.text)).toEqual(['/learn this', '/no-such-command']);
    expect(s.adapter.capabilities().commands).toBe('slash');
  });
});

describe('model and thinking pickers (AT-A1-2)', () => {
  it("offer agy's model and thought_level options (never models' effort ids), with the current values", async () => {
    const s = setup();
    await s.started;
    const models = of(s.events, 'models').at(-1)!;
    expect(models.models.map((m) => m.id)).toEqual(['gemini-neon', 'gemini-carbon', 'claude-sonnet']);
    expect(models.models[0]!.label).toBe('Gemini Neon');
    expect(models.models.map((m) => m.id)).not.toContain(MODELS.currentModelId);
    expect(models.current).toBe('gemini-neon');
    const thinking = thinkingOf(s.events)!;
    expect(thinking.choices.map((c) => c.id)).toEqual(['low', 'medium', 'high', 'extra']);
    expect(thinking.current).toBe('low');
    expect(of(s.events, 'session').at(-1)!.setup?.unsupported?.join(' ')).not.toMatch(/model and thinking/);
  });

  it('a model pick is session/set_config_option for `model` only; the answer resets the thinking options; it is recorded', async () => {
    const s = setup();
    await s.started;
    await s.adapter.setSetting(THINKING_SETTING, 'high');
    await s.adapter.setModel('gemini-carbon');
    expect(configSent(s.t)).toEqual([
      { sessionId: FAKE_SESSION, configId: 'thought_level', value: 'high' },
      { sessionId: FAKE_SESSION, configId: 'model', value: 'gemini-carbon' },
    ]);
    expect(s.t.sent('session/set_model')).toEqual([]);
    expect(of(s.events, 'models').at(-1)!.current).toBe('gemini-carbon');
    expect(thinkingOf(s.events)).toMatchObject({ current: 'low' });
    expect(thinkingOf(s.events)!.choices.map((c) => c.id)).toEqual(['low', 'medium', 'high']);
    expect(of(s.events, 'session').at(-1)!.model).toBe('Gemini Carbon');
    // The model change cleared the thinking pick: the record holds the model alone.
    expect(s.choices.get(FAKE_SESSION)).toEqual({ model: 'gemini-carbon' });
    await s.adapter.setSetting(THINKING_SETTING, 'medium');
    expect(s.choices.get(FAKE_SESSION)).toEqual({ model: 'gemini-carbon', thinking: 'medium' });
  });

  it('a thinking picker only with two levels or more; a model with one has none', async () => {
    const s = setup();
    await s.started;
    await s.adapter.setModel('claude-sonnet');
    expect(thinkingOf(s.events)).toBeUndefined();
    await expect(s.adapter.setSetting(THINKING_SETTING, 'default')).rejects.toThrow(/not one agy offers/);
  });

  it('a value agy did not offer is refused before anything is sent; agy refusing one (-32602) is shown with its text and nothing recorded', async () => {
    const s = setup({ refuseConfig: ['gemini-carbon'] });
    await s.started;
    await expect(s.adapter.setModel('nope')).rejects.toThrow(/not one agy offers/);
    expect(configSent(s.t)).toEqual([]);
    await expect(s.adapter.setModel('gemini-carbon')).rejects.toThrow(/agy refused it: Unknown model ID/);
    expect(s.choices.get(FAKE_SESSION)).toBeUndefined();
    expect(of(s.events, 'models').at(-1)!.current).toBe('gemini-neon');
  });

  it('the client never writes set_config_option for `mode` or any other id, nor with another key', async () => {
    const t = new FakeAcpProxy({ state: false });
    const client = new AcpClient(t, 'n', { notification: () => {}, request: () => {}, record: () => {}, gap: () => {}, exit: () => {} });
    for (const params of [
      { sessionId: FAKE_SESSION, configId: 'mode', value: 'auto' },
      { sessionId: FAKE_SESSION, configId: 'autoReview', value: 'on' },
      { sessionId: FAKE_SESSION, configId: 'model', value: 'm', modeId: 'auto' },
      { sessionId: FAKE_SESSION, configId: 'model', value: 5 },
      { configId: 'model', value: 'm' },
    ]) {
      await expect(client.request('session/set_config_option', params)).rejects.toThrow(/sets only the model and the thinking level/);
    }
    await expect(client.request('session/set_model' as never, { sessionId: FAKE_SESSION, modelId: 'm' })).rejects.toThrow(/does not send/);
    expect(t.written).toEqual([]);
  });

  it("a helper older than wave A1 (no configIds): no picker, a notice, and a pick is refused naming the helper", async () => {
    const s = setup({ oldHelper: true });
    await s.started;
    expect(of(s.events, 'models')).toEqual([]);
    expect(thinkingOf(s.events)).toBeUndefined();
    expect(notices(s.events, 'agy-config')).toEqual([OLD_HELPER_CONFIG_MESSAGE]);
    await expect(s.adapter.setModel('gemini-carbon')).rejects.toThrow(/helper is older/);
    expect(configSent(s.t)).toEqual([]);
  });
});

describe('a mode inside configOptions is a mode report (AT-A1-3)', () => {
  it('a looser mode in a config_option_update ends the session, as current_mode_update does', async () => {
    const s = setup();
    await s.started;
    s.t.update({ sessionUpdate: 'config_option_update', configOptions: s.t.configOptions('accept-edits') });
    await flush();
    expect(of(s.events, 'error').at(-1)!.message).toMatch(/looser than the Ask level/);
    expect(s.stop).toHaveBeenCalledWith('broker-1');
    expect(of(s.events, 'status').at(-1)).toMatchObject({ state: 'ended' });
  });

  it('a stricter one is adopted with a notice', async () => {
    const s = setup({}, { level: 'accept-edits' });
    await s.started;
    s.t.update({ sessionUpdate: 'config_option_update', configOptions: s.t.configOptions('plan') });
    expect(settingsOf(s.events)[0]!.current).toBe('plan');
    expect(notices(s.events, 'permission-mode').join(' ')).toMatch(/stricter than Accept edits/);
    expect(s.stop).not.toHaveBeenCalled();
  });

  it("a looser mode in the answer to the cockpit's own model pick ends the session", async () => {
    const s = setup({ configMode: 'auto', noConfigUpdate: true });
    await s.started;
    await s.adapter.setModel('gemini-carbon').catch(() => undefined);
    await flush();
    expect(s.stop).toHaveBeenCalled();
    expect(of(s.events, 'status').at(-1)).toMatchObject({ state: 'ended' });
  });

  it('a config answer and a later level answer in one chunk: the answer is judged in stream order (no false looser stop)', async () => {
    // At Accept edits: a model pick, then Ask, both answered together. The model answer names Accept edits (what agy ran
    // when it answered), before the Ask answer: no false "looser" stop.
    const a = setup({ holdConfig: true, noConfigUpdate: true }, { level: 'accept-edits' });
    await a.started;
    a.t.opts.holdSetMode = true;
    const pick = a.adapter.setModel('gemini-carbon');
    const level = a.adapter.setSetting('agyLevel', 'default');
    await flush();
    expect(a.t.sent('session/set_mode').at(-1)!.params).toMatchObject({ modeId: 'default' });
    a.t.answerHeld();
    await pick;
    await level;
    await flush();
    expect(a.stop).not.toHaveBeenCalled();
    expect(of(a.events, 'error')).toEqual([]);
    expect(settingsOf(a.events)[0]!.current).toBe('default');
  });

  it('a config answer naming the stricter level before a looser level answer in one chunk is not adopted as a report', async () => {
    // At Ask: a thinking pick, then Accept edits. The thinking answer names Ask before the Accept edits answer: never
    // adopted as a stricter report, and agy's later report of Accept edits is the level it was set to.
    const b = setup({ holdConfig: true, noConfigUpdate: true });
    await b.started;
    b.t.opts.holdSetMode = true;
    const think = b.adapter.setSetting(THINKING_SETTING, 'high');
    const looser = b.adapter.setSetting('agyLevel', 'accept-edits');
    await flush();
    b.t.answerHeld();
    await think;
    await looser;
    await flush();
    expect(settingsOf(b.events)[0]!.current).toBe('accept-edits');
    expect(notices(b.events, 'permission-mode').join(' ')).not.toMatch(/stricter/);
    b.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' });
    await flush();
    expect(b.stop).not.toHaveBeenCalled();
    expect(of(b.events, 'error')).toEqual([]);
  });

  it("the state line's config mode is a report from a helper that names configIds, never from an older one", async () => {
    // A state line after the start is a gap: the mode is set again, and what agy reported is named.
    const looser = { modes: MODES, models: MODELS, configOptions: [{ id: 'mode', currentValue: 'accept-edits' }] };
    const s = setup();
    await s.started;
    s.t.sendState({ sessionId: FAKE_SESSION, ready: looser });
    await flush();
    expect(notices(s.events, 'permission-mode').join(' ')).toMatch(/agy reported Accept edits; the cockpit set it to Ask/);

    const old = setup({ oldHelper: true });
    await old.started;
    old.t.sendState({ sessionId: FAKE_SESSION, ready: looser });
    await flush();
    expect(notices(old.events, 'permission-mode')).toEqual([]);
  });

  it('a mode in a replayed config_option_update is the level then in force, never a report now', async () => {
    const s = setup({ replay: [{ sessionUpdate: 'config_option_update', configOptions: [{ id: 'mode', currentValue: 'accept-edits' }] }] }, { sessionId: FAKE_SESSION });
    await s.started;
    await flush();
    expect(s.stop).not.toHaveBeenCalled();
    // Not read as agy reporting Accept edits now (which the start's level set would then name).
    expect(notices(s.events, 'permission-mode')).toEqual([]);
  });

  it("a mode in a config_option_update of a from-0 ring replay is the level a reflected call ran at, and a live one afterwards still acts", async () => {
    const upd = (update: Record<string, unknown>): Record<string, unknown> => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: FAKE_SESSION, update } });
    const s = setup({ state: false }, { sessionId: FAKE_SESSION, level: 'default' });
    s.t.seq = 9;
    s.t.sendState({ sessionId: FAKE_SESSION, asOf: 9, ready: { modes: MODES, models: MODELS, configOptions: s.t.configOptions('default') } });
    s.t.frameAt(2, upd({ sessionUpdate: 'config_option_update', configOptions: s.t.configOptions('accept-edits') }));
    s.t.frameAt(3, upd({ sessionUpdate: 'tool_call', toolCallId: 'h1', kind: 'edit', status: 'in_progress', locations: [{ path: '/w/a.txt' }] }));
    s.t.frameAt(4, upd({ sessionUpdate: 'tool_call_update', toolCallId: 'h1', status: 'completed' }));
    s.t.frameAt(5, upd({ sessionUpdate: 'config_option_update', configOptions: s.t.configOptions('default') }));
    await s.started;
    await flush();
    // The edit ran at Accept edits (no request asked): not an un-asked action; nothing reported now.
    expect(notices(s.events, 'unasked-action')).toEqual([]);
    expect(notices(s.events, 'permission-mode')).toEqual([]);
    expect(s.stop).not.toHaveBeenCalled();
    s.t.update({ sessionUpdate: 'config_option_update', configOptions: s.t.configOptions('accept-edits') });
    await flush();
    expect(s.stop).toHaveBeenCalledWith('broker-1');
  });

  it("the mode in a live session-ready frame's configOptions is a report even where its modes say otherwise", async () => {
    const s = setup();
    await s.started;
    // Another view's load: modes say Ask, the config says Accept edits. The level is set again and agy's report named.
    s.t.frame({
      jsonrpc: '2.0',
      method: '_cockpit/session_ready',
      params: { sessionId: FAKE_SESSION, method: 'session/load', attach: 2, id: 'z', models: MODELS, modes: MODES, configOptions: s.t.configOptions('accept-edits') },
    });
    await flush();
    expect(notices(s.events, 'permission-mode').join(' ')).toMatch(/agy reported Accept edits; the cockpit set it to Ask/);
  });
});

describe('the recorded choice is set again after a load (AT-A1-4)', () => {
  it('after the start load, before the start resolves: the model, then the thinking level', async () => {
    const choices = memoryAgyChoices();
    choices.set(FAKE_SESSION, { model: 'gemini-carbon', thinking: 'high' });
    const s = setup({}, { sessionId: FAKE_SESSION, choices });
    await s.started;
    expect(configSent(s.t)).toEqual([
      { sessionId: FAKE_SESSION, configId: 'model', value: 'gemini-carbon' },
      { sessionId: FAKE_SESSION, configId: 'thought_level', value: 'high' },
    ]);
    expect(s.t.methods().indexOf('session/set_config_option')).toBeGreaterThan(s.t.methods().indexOf('session/set_mode'));
    expect(of(s.events, 'models').at(-1)!.current).toBe('gemini-carbon');
    expect(thinkingOf(s.events)!.current).toBe('high');
  });

  it('a new session or a live one is not set again; a value already in force is not sent', async () => {
    const choices = memoryAgyChoices();
    choices.set(FAKE_SESSION, { model: 'gemini-carbon' });
    const fresh = setup({}, { choices });
    await fresh.started;
    expect(configSent(fresh.t)).toEqual([]);

    const same = memoryAgyChoices();
    same.set(FAKE_SESSION, { model: 'gemini-neon', thinking: 'low' });
    const s = setup({}, { sessionId: FAKE_SESSION, choices: same });
    await s.started;
    expect(configSent(s.t)).toEqual([]);
  });

  it("one agy refuses or no longer offers leaves agy's default, with a notice; the record is kept", async () => {
    const choices = memoryAgyChoices();
    choices.set(FAKE_SESSION, { model: 'gemini-carbon', thinking: 'high' });
    const s = setup({ refuseConfig: ['gemini-carbon'] }, { sessionId: FAKE_SESSION, choices });
    await s.started;
    expect(notices(s.events, 'agy-config').join(' ')).toMatch(/model chosen for this session \(gemini-carbon\) could not be set again: agy refused it: Unknown model ID\. agy runs its default, Gemini Neon/);
    // The thinking level belongs to the model: not tried.
    expect(configSent(s.t)).toHaveLength(1);
    expect(choices.get(FAKE_SESSION)).toEqual({ model: 'gemini-carbon', thinking: 'high' });

    const gone = memoryAgyChoices();
    gone.set(FAKE_SESSION, { model: 'retired-model' });
    const g = setup({}, { sessionId: FAKE_SESSION, choices: gone });
    await g.started;
    expect(notices(g.events, 'agy-config').join(' ')).toMatch(/no longer offers it/);
    expect(configSent(g.t)).toEqual([]);
  });

  it('one agy does not answer leaves the start going, with a notice', async () => {
    const choices = memoryAgyChoices();
    choices.set(FAKE_SESSION, { model: 'gemini-carbon' });
    const s = setup({ dropConfig: true }, { sessionId: FAKE_SESSION, choices, requestTimeoutMs: 30 });
    await s.started;
    expect(notices(s.events, 'agy-config').join(' ')).toMatch(/could not be set again/);
    expect(s.stop).not.toHaveBeenCalled();
  });

  it("after another view's load of the session (agy runs its defaults again)", async () => {
    const s = setup();
    await s.started;
    await s.adapter.setModel('gemini-carbon');
    expect(configSent(s.t)).toHaveLength(1);
    s.t.resetConfig();
    s.t.frame({
      jsonrpc: '2.0',
      method: '_cockpit/session_ready',
      params: { sessionId: FAKE_SESSION, method: 'session/load', attach: 2, id: 'z', models: MODELS, modes: MODES, configOptions: s.t.configOptions() },
    });
    await flush();
    expect(configSent(s.t)).toEqual([
      { sessionId: FAKE_SESSION, configId: 'model', value: 'gemini-carbon' },
      { sessionId: FAKE_SESSION, configId: 'model', value: 'gemini-carbon' },
    ]);
    expect(of(s.events, 'models').at(-1)!.current).toBe('gemini-carbon');
  });

  it("at the start of a view that waited on another view's load, not on another view's new session", async () => {
    const ready = (t: FakeAcpProxy, method: string): void =>
      t.frame({ jsonrpc: '2.0', method: '_cockpit/session_ready', params: { sessionId: FAKE_SESSION, method, attach: 2, id: 'x', models: MODELS, modes: MODES, configOptions: t.configOptions() } });
    const choices = memoryAgyChoices();
    choices.set(FAKE_SESSION, { model: 'gemini-carbon' });
    const s = setup({ state: { loadInFlight: true, sessionId: FAKE_SESSION } }, { sessionId: FAKE_SESSION, choices });
    await flush();
    ready(s.t, 'session/load');
    await s.started;
    expect(configSent(s.t)).toEqual([{ sessionId: FAKE_SESSION, configId: 'model', value: 'gemini-carbon' }]);

    const n = setup({ state: { newInFlight: true, sessionId: FAKE_SESSION } }, { sessionId: FAKE_SESSION, choices });
    await flush();
    ready(n.t, 'session/new');
    await n.started;
    expect(configSent(n.t)).toEqual([]);
  });

  it("never on a helper older than wave A1: agy's default stays, with a notice", async () => {
    const choices = memoryAgyChoices();
    choices.set(FAKE_SESSION, { model: 'gemini-carbon', thinking: 'high' });
    const s = setup({ oldHelper: true }, { sessionId: FAKE_SESSION, choices });
    await s.started;
    expect(configSent(s.t)).toEqual([]);
    expect(notices(s.events, 'agy-config').join(' ')).toMatch(/model chosen for this session \(gemini-carbon\) could not be set again: this host's helper is older/);
  });

  it("after a gap's reload, holding the turn until agy took it", async () => {
    const choices = memoryAgyChoices();
    choices.set(FAKE_SESSION, { model: 'gemini-carbon' });
    const s = setup({}, { sessionId: FAKE_SESSION, choices });
    await s.started;
    expect(configSent(s.t)).toHaveLength(1);
    // A new agy process behind the same helper would run its defaults again.
    s.t.resetConfig();
    s.t.opts.dropConfig = true;
    s.t.gap();
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS, configOptions: s.t.configOptions() } });
    await flush();
    expect(s.t.sent('session/load')).toHaveLength(2);
    expect(configSent(s.t)).toHaveLength(2);
    expect(() => s.adapter.send('next')).toThrow(/a turn is running/);
  });
});

describe('the usage meter (AT-A1-5)', () => {
  it('usage_update gives the context and agy`s token counts; a prompt answer`s usage the turn`s; never a cost', async () => {
    const s = setup();
    await s.started;
    expect(s.adapter.capabilities().usage).toEqual({ tokens: true, contextWindow: true, costUsd: false, rateLimits: true });
    s.t.update({ sessionUpdate: 'usage_update', used: 0, size: 1048576 });
    expect(of(s.events, 'usage').at(-1)).toEqual({ type: 'usage', input: 0, output: 0, cachedInput: 0, contextUsed: 0, contextWindow: 1048576 });
    s.t.update({
      sessionUpdate: 'usage_update',
      used: 12000,
      size: 1048576,
      _meta: { antigravity: { turnUsage: { inputTokens: 900, outputTokens: 40, cachedReadTokens: 300, cachedWriteTokens: 5, thoughtTokens: 70, totalTokens: 1315 } } },
    });
    expect(of(s.events, 'usage').at(-1)).toEqual({ type: 'usage', input: 900, output: 40, cachedInput: 300, reasoning: 70, contextUsed: 12000, contextWindow: 1048576 });
    s.adapter.send('hi');
    const id = s.t.sent('session/prompt')[0]!.id!;
    s.t.frame({ jsonrpc: '2.0', method: '_cockpit/prompt_ended', params: { sessionId: FAKE_SESSION, attach: 1, id, stopReason: 'end_turn' } });
    s.t.direct({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn', usage: { input_tokens: 1000, output_tokens: 50, cached_read_tokens: 0 } } });
    await flush();
    expect(of(s.events, 'usage').at(-1)).toEqual({ type: 'usage', input: 1000, output: 50, cachedInput: 0, contextUsed: 12000, contextWindow: 1048576 });
    expect(of(s.events, 'usage').some((u) => u.costUsd !== undefined)).toBe(false);
  });

  it('an unreadable usage_update changes nothing', async () => {
    const s = setup();
    await s.started;
    s.t.update({ sessionUpdate: 'usage_update', used: -1, size: 'x', _meta: { antigravity: { turnUsage: 'x' } } });
    expect(of(s.events, 'usage')).toEqual([]);
  });
});

describe('the plan from update_steps (AT-A1-6)', () => {
  const steps = [
    { title: 'Read', status: 'done' },
    { title: 'Edit', status: 'in_progress' },
    { title: 'Test', status: 'pending' },
    { title: 'Docs', status: 'skipped' },
    { title: 'Ship', status: 'failed' },
  ];
  const call = (rawInput: unknown, id = 'c1'): Record<string, unknown> => ({
    sessionUpdate: 'tool_call',
    toolCallId: id,
    kind: 'other',
    title: 'Run update_steps',
    status: 'completed',
    rawInput,
  });

  it('is the plan event, the tool row unchanged; each call replaces the last', async () => {
    const s = setup();
    await s.started;
    s.t.update(call({ steps }));
    expect(of(s.events, 'plan').at(-1)!.steps).toEqual([
      { text: 'Read', status: 'done' },
      { text: 'Edit', status: 'active' },
      { text: 'Test', status: 'pending' },
      { text: 'Docs', status: 'skipped' },
      { text: 'Ship', status: 'failed' },
    ]);
    expect(of(s.events, 'item').at(-1)!.item).toMatchObject({ kind: 'tool', title: 'Run update_steps', status: 'completed' });
    s.t.update(call({ steps: [{ title: 'Read', status: 'done' }] }, 'c2'));
    expect(of(s.events, 'plan').at(-1)!.steps).toEqual([{ text: 'Read', status: 'done' }]);
  });

  it('an unknown or changed shape is no plan, only the tool row, and nothing breaks', async () => {
    const s = setup();
    await s.started;
    for (const raw of [{ steps: [{ title: 'x', status: 'blocked' }] }, { steps: [{ status: 'done' }] }, { steps: 'x' }, { items: steps }, 'x', null]) {
      s.t.update(call(raw, `c-${JSON.stringify(raw)}`));
    }
    s.t.update({ sessionUpdate: 'tool_call', toolCallId: 'other', kind: 'other', title: 'Run read_file', status: 'completed', rawInput: { steps } });
    expect(of(s.events, 'plan')).toEqual([]);
    expect(of(s.events, 'item').filter((e) => e.item.kind === 'tool')).toHaveLength(7);
    s.adapter.send('still works');
    expect(s.t.sent('session/prompt')).toHaveLength(1);
  });

  it("the same plan is shown again after a gap's reload clears the transcript", async () => {
    const s = setup({ replay: [call({ steps })] }, { sessionId: FAKE_SESSION });
    await s.started;
    await flush();
    const before = s.events.length;
    s.t.gap();
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    const after = s.events.slice(before);
    const reset = after.findIndex((e) => e.type === 'reset');
    expect(reset).toBeGreaterThanOrEqual(0);
    expect(after.slice(reset).some((e) => e.type === 'plan')).toBe(true);
  });

  it('a plan in a load replay is shown after the reset', async () => {
    const s = setup({ replay: [call({ steps })] }, { sessionId: FAKE_SESSION });
    await s.started;
    await flush();
    const reset = s.events.findIndex((e) => e.type === 'reset');
    const plan = s.events.findIndex((e) => e.type === 'plan');
    expect(reset).toBeGreaterThanOrEqual(0);
    expect(plan).toBeGreaterThan(reset);
  });
});
