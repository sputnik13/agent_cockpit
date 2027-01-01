// @vitest-environment node
/**
 * The grok adapter over the in-memory proxy (P3; docs/proposals/_active_grok-harness.md "Test Plan"): the start and
 * version check (GT11), approvals by the option rule (GT9), other requests (GT10), Interrupt, Stop this subagent and
 * Stop this task (GT12), Stop all and the stop order (GT13, GT33), turns grok starts itself (GT35), grok's own notices
 * (GT36), the un-asked-action rule (GT39), the model (GT21), Send now (GT22), the rate limit (GT40), typed configuration
 * commands (GT42), child sessions (GT44, GT45), one writer (GT50) and the conversation modes (GT18, GT48).
 */
import { describe, expect, it, vi } from 'vitest';
import { emptyAgentView, foldAgentEvent } from '@shared/agent/fold';
import type { AgentEvent } from '@shared/agent/types';
import type { StartOptions } from '../adapter';
import type { BrokerClient } from '../broker';
import { GrokAdapter, GROK_ALREADY_READ, GROK_NOT_WITHDRAWN, GROK_STEER_HELD, GROK_NO_TURN_TO_STEER, GROK_NOTHING_TO_STOP, GROK_LEVEL_RESTART } from './adapter';
import { FakeGrokProxy, GROK_FAKE_CHILD, GROK_FAKE_SESSION, OPTION_SETS, type GrokFakeOptions } from './fakeGrokProxy';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
};
const of = <T extends AgentEvent['type']>(events: AgentEvent[], type: T): Extract<AgentEvent, { type: T }>[] =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);

function startGrok(opts: GrokFakeOptions = {}, sessionId = '', profileBound = false) {
  const t = new FakeGrokProxy(opts);
  const events: AgentEvent[] = [];
  const stop = vi.fn(async () => {});
  const client = { stop, profileBound } as unknown as BrokerClient;
  const adapter = new GrokAdapter({ transport: () => t, settleWaitMs: 50, stateTimeoutMs: 200 });
  const so = { cwd: '/w', broker: { client, id: 'broker-1', from: 0, sessionId } } as StartOptions;
  const started = adapter.start(so, (e) => events.push(e));
  started.catch(() => undefined);
  return { adapter, t, events, stop, started };
}

async function running(opts: GrokFakeOptions = {}) {
  const rig = startGrok(opts);
  await rig.started;
  rig.adapter.send('go');
  await flush();
  return rig;
}

const writeCall = (id = 'call-1', status?: string, readOnly: unknown = false, name = 'write', kind = 'write') => ({
  sessionUpdate: id && status === undefined ? 'tool_call' : 'tool_call_update',
  toolCallId: id,
  title: 'write',
  rawInput: { file_path: '/w/a.txt', content: 'hi' },
  ...(status ? { status, kind: kind === 'execute' ? 'execute' : 'edit' } : {}),
  _meta: { 'x.ai/tool': { version: 1, name, kind, namespace: 'grok_build', label: name, read_only: readOnly } },
});

describe('GrokAdapter start', () => {
  it('initializes with no client capability and opens a session with no _meta (Ask is the process environment)', async () => {
    const { t, started, events } = startGrok();
    await started;
    const init = t.sent('initialize')[0]!.params!;
    expect(init['clientCapabilities']).toEqual({});
    expect(init['protocolVersion']).toBe(1);
    expect(t.sent('session/new')[0]!.params).toEqual({ cwd: '/w', mcpServers: [] });
    const session = of(events, 'session')[0]!;
    expect(session.sessionId).toBe(GROK_FAKE_SESSION);
    expect(session.harness).toBe('grok');
    expect(session.setup.permissionMode).toBe('Ask');
  });

  it.each([
    [{ agentVersion: '2.0.30' }, /version 2\.0\.30 speaking ACP protocol version 1.*grok 2\.0\.31 or newer speaking protocol version 1/],
    [{ agentVersion: null }, /version unknown speaking ACP protocol version 1/],
    [{ agentVersion: 'garbage' }, /version garbage/],
    [{ protocolVersion: 2 }, /version 2\.0\.31 speaking ACP protocol version 2/],
  ])('refuses %o, naming both versions (GT11)', async (opts, re) => {
    const { started, stop, t } = startGrok(opts as GrokFakeOptions);
    await expect(started).rejects.toThrow(re);
    expect(t.sent('session/new')).toHaveLength(0);
    expect(stop).toHaveBeenCalled();
  });

  it('loads a session with no _meta (no autoMode)', async () => {
    const { t, started } = startGrok({}, GROK_FAKE_SESSION);
    await started;
    expect(t.sent('session/load')[0]!.params).toEqual({ sessionId: GROK_FAKE_SESSION, cwd: '/w', mcpServers: [] });
  });

  it('reads the version from _meta.agentVersion, never agentInfo', async () => {
    const { started } = startGrok({ agentVersion: '2.1.0' });
    await expect(started).resolves.toBeUndefined();
  });

  it('a load grok refuses as held by another process fails naming the holder, stops its own session-less broker, is not a gone session (GT50)', async () => {
    const { started, adapter, stop, t } = startGrok(
      { loadError: { code: -32600, message: 'Invalid request', data: { code: 'held_by_other_process', heldBy: 'other_window', message: 'open elsewhere' } } },
      GROK_FAKE_SESSION,
    );
    await expect(started).rejects.toThrow(/open in another grok process on this host \(other_window\)/);
    expect(adapter.sessionGone()).toBe(false);
    // The broker holds no session (its own load was refused): left running, it would be listed as that session's holder.
    expect(stop).toHaveBeenCalledWith('broker-1');
    expect(t.sent('session/load')).toHaveLength(1);
  });

  it('a -32002 to its own load is a gone session', async () => {
    const { started, adapter } = startGrok({ loadError: { code: -32002, message: 'not found' } }, GROK_FAKE_SESSION);
    await expect(started).rejects.toThrow(/grok-session-gone/);
    expect(adapter.sessionGone()).toBe(true);
  });

  it("a trust request is the user's to answer in grok, never the cockpit's", async () => {
    const { started, t } = startGrok({ newError: { code: -32600, message: 'Invalid request: Workspace Trust Required: /w is not trusted' } });
    await expect(started).rejects.toThrow(/does not trust folders for grok/);
    expect(t.methods()).not.toContain('_x.ai/hooks/trust');
  });

  it.each([
    [-32600, 'Workspace Trust Required', /this window's profile home and working directory/u],
    [-32000, 'Authentication required', /Open New agent, select this host and profile/u],
  ] as const)('keeps named Grok recovery in the profile after a %s refusal', async (code, message, recovery) => {
    const { started, t } = startGrok({ newError: { code, message } }, '', true);
    await expect(started).rejects.toThrow(recovery);
    expect(t.methods()).not.toContain('_x.ai/hooks/trust');
  });
});

describe('approvals by the option rule (GT9)', () => {
  it.each(Object.entries(OPTION_SETS))('%s: offers only allow_once, reject_once and allow-edits-session', async (_name, set) => {
    const { t, events } = await running();
    t.update(writeCall('c1'));
    const id = t.ask({ toolCallId: 'c1', title: 'write', kind: 'edit' }, set);
    await flush();
    const card = of(events, 'approval')[0]!;
    const ids = card.choices.map((c) => c.id).sort();
    const want = set.filter((o) => o.kind === 'allow_once' || o.kind === 'reject_once' || o.optionId === 'allow-edits-session').map((o) => o.optionId).sort();
    expect(ids).toEqual(want);
    for (const bad of ['always-allow', 'reject-always', 'allow-always']) expect(ids).not.toContain(bad);
    expect(t.answerTo(id)).toBeUndefined();
  });

  it('never answers with an option outside the rule', async () => {
    const { t, events, adapter } = await running();
    t.ask({ toolCallId: 'c1', title: 'rm', kind: 'execute' }, OPTION_SETS.shell);
    await flush();
    const card = of(events, 'approval')[0]!;
    for (const bad of ['always-allow', 'reject-always', 'nope']) expect(() => adapter.approve(card.requestId, bad)).toThrow(/not one of the choices/);
    expect(t.answers).toHaveLength(0);
    adapter.approve(card.requestId, 'allow-once');
    expect(t.answers[0]!['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
  });

  it('a request with no option the rule allows is cancelled, with no card', async () => {
    const { t, events } = await running();
    const id = t.ask({ toolCallId: 'c1', title: 'x' }, [{ optionId: 'always-allow', kind: 'allow_always' }, { optionId: 'reject-always', kind: 'reject_always' }, { optionId: 'odd', kind: 'mystery' }]);
    await flush();
    expect(of(events, 'approval')).toHaveLength(0);
    expect(t.answerTo(id)!['result']).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('Deny answers reject-once; the turn grok then ends cancelled reads as the denial, not an Interrupt', async () => {
    const { t, events, adapter } = await running();
    t.ask({ toolCallId: 'c1', title: 'rm', kind: 'execute' }, OPTION_SETS.shell);
    await flush();
    adapter.decline(of(events, 'approval')[0]!.requestId);
    expect(t.answers[0]!['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-once' } });
    t.endPrompt('cancelled', undefined, { cancellationCategory: 'PermissionRejected' });
    await flush();
    const ended = of(events, 'turn').filter((e) => e.phase === 'ended');
    expect(ended.at(-1)!.outcome).toBe('ok');
    expect(of(events, 'error')).toHaveLength(0);
    expect(of(events, 'notice').some((n) => n.code === 'denied')).toBe(true);
  });

  it('a cancel after an Interrupt is an Interrupt', async () => {
    const { t, events, adapter } = await running();
    await adapter.interrupt();
    t.endPrompt('cancelled');
    await flush();
    expect(of(events, 'turn').at(-1)!.outcome).toBe('interrupted');
  });
});

describe('other requests (GT10)', () => {
  it.each(['fs/read_text_file', 'terminal/create', '_x.ai/plan/create', 'elicitation/create'])('%s is answered -32601 at once', async (method) => {
    const { t, events } = await running();
    const id = t.request(method, {});
    await flush();
    expect(t.answerTo(id)!['error']).toEqual({ code: -32601, message: 'method not found' });
    expect(of(events, 'approval')).toHaveLength(0);
    expect(of(events, 'question')).toHaveLength(0);
  });
});

describe('Interrupt and the per-row stops (GT12)', () => {
  it('Interrupt sends session/cancel with cancelSubagents false and leaves background rows running', async () => {
    const { t, events, adapter } = await running();
    t.notify('_x.ai/task_backgrounded', { update: { sessionUpdate: 'task_backgrounded', task_id: 'task\n1', command: 'sh hb.sh', description: 'heartbeat' } });
    await flush();
    await adapter.interrupt();
    expect(t.sent('session/cancel').map((m) => m.params)).toEqual([{ sessionId: GROK_FAKE_SESSION, _meta: { cancelSubagents: false } }]);
    const rows = of(events, 'item').filter((e) => e.item.meta?.['background']);
    expect(rows.at(-1)!.item.status).toBe('running');
  });

  it("Stop this task and Stop this subagent send their exact keys; a row ends only on grok's report", async () => {
    const { t, events, adapter } = await running();
    t.notify('_x.ai/task_backgrounded', { update: { sessionUpdate: 'task_backgrounded', task_id: 'task\n1', command: 'sh hb.sh' } });
    t.notify('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_spawned', subagent_id: 'sub-1', child_session_id: GROK_FAKE_CHILD, description: 'helper' } });
    await flush();
    const task = of(events, 'item').find((e) => e.item.kind === 'command')!.item;
    const sub = of(events, 'item').find((e) => e.item.kind === 'subagent')!.item;
    await adapter.stopTask(task.id);
    await adapter.stopSubagent(sub.id);
    expect(t.sent('_x.ai/task/kill')[0]!.params).toEqual({ sessionId: GROK_FAKE_SESSION, taskId: 'task\n1' });
    expect(t.sent('_x.ai/subagent/cancel')[0]!.params).toEqual({ sessionId: GROK_FAKE_SESSION, subagentId: 'sub-1' });
    // Still running until grok says otherwise.
    expect(of(events, 'item').filter((e) => e.item.id === task.id).at(-1)!.item.status).toBe('running');
    t.notify('_x.ai/task_completed', { update: { sessionUpdate: 'task_completed', task_snapshot: { task_id: 'task\n1', exit_code: 0 } } });
    t.notify('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_finished', subagent_id: 'sub-1', status: 'cancelled' } });
    await flush();
    expect(of(events, 'item').filter((e) => e.item.id === task.id).at(-1)!.item.status).toBe('completed');
    expect(of(events, 'item').filter((e) => e.item.id === sub.id).at(-1)!.item.status).toBe('interrupted');
    await expect(adapter.stopTask(task.id)).rejects.toThrow(/not a running/);
    await expect(adapter.stopSubagent('nope')).rejects.toThrow(/not a running/);
  });
});

describe('Stop all and the stop order (GT13, GT33)', () => {
  it('is refused with no background work', async () => {
    const { adapter, t } = await running();
    await expect(adapter.stopAll()).rejects.toThrow(GROK_NOTHING_TO_STOP);
    expect(t.sent('session/cancel')).toHaveLength(0);
  });

  it('sends cancel with cancelSubagents true, then background_work/kill', async () => {
    const { adapter, t } = await running();
    t.notify('_x.ai/task_backgrounded', { update: { sessionUpdate: 'task_backgrounded', task_id: 't1', command: 'sleep 9' } });
    await flush();
    expect(adapter.hasBackground()).toBe(true);
    await adapter.stopAll();
    const order = t.methods().filter((m) => m === 'session/cancel' || m === '_x.ai/session/background_work/kill');
    expect(order).toEqual(['session/cancel', '_x.ai/session/background_work/kill']);
    expect(t.sent('session/cancel')[0]!.params).toEqual({ sessionId: GROK_FAKE_SESSION, _meta: { cancelSubagents: true } });
    expect(t.sent('_x.ai/session/background_work/kill')[0]!.params).toEqual({ sessionId: GROK_FAKE_SESSION });
  });

  it('Close (stopSession) sends Stop all before the stop of grok', async () => {
    const { adapter, t, stop } = await running({ cancelEnds: true });
    const order: string[] = [];
    stop.mockImplementation(async () => void order.push(`stop after ${t.methods().filter((m) => m === 'session/cancel' || m.endsWith('background_work/kill')).join(',')}`));
    await adapter.stopSession();
    expect(order).toEqual(['stop after session/cancel,_x.ai/session/background_work/kill']);
    expect(t.sent('session/cancel')[0]!.params).toEqual({ sessionId: GROK_FAKE_SESSION, _meta: { cancelSubagents: true } });
  });
});

describe('turns grok starts itself (GT35)', () => {
  it('runs as a turn: a message waits, Interrupt cancels it, its end ends the turn', async () => {
    const { adapter, t, events, started } = startGrok();
    await started;
    t.selfTurn();
    await flush();
    expect(of(events, 'turn').at(-1)!.phase).toBe('started');
    expect(() => adapter.send('hi')).toThrow(/a turn is running/);
    await adapter.interrupt();
    expect(t.sent('session/cancel')[0]!.params).toEqual({ sessionId: GROK_FAKE_SESSION, _meta: { cancelSubagents: false } });
    t.selfTurnEnd();
    await flush();
    expect(of(events, 'turn').at(-1)!.phase).toBe('ended');
    adapter.send('hi');
    expect(t.sent('session/prompt')).toHaveLength(1);
  });

  it('one the proxy stopped with no view attached is told', async () => {
    const { events, started } = startGrok({ state: { selfTurnsStopped: 2 } });
    await started;
    expect(of(events, 'notice').some((n) => n.code === 'self-turn' && /2 turns/.test(n.text))).toBe(true);
  });
});

describe("grok's own notices (GT36)", () => {
  it('a live user_message_chunk is never a user turn: a reminder is a notice, anything else is dropped', async () => {
    const { t, events } = await running();
    const usersBefore = of(events, 'user').length;
    t.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<system-reminder> Background task "x" completed </system-reminder>' }, _meta: { hideFromScrollback: true } });
    t.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<timestamp>Tuesday</timestamp>' }, _meta: { hideFromScrollback: true } });
    await flush();
    expect(of(events, 'user')).toHaveLength(usersBefore);
    expect(of(events, 'notice').filter((n) => n.code === 'grok-notice')).toHaveLength(1);
  });

  it("in a load's replay the user's message is a user row, a hidden or reminder chunk is not", async () => {
    const { events, started } = startGrok(
      {
        replay: [
          { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hello there' }, _meta: { messageId: 'm1' } },
          { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: '<system-reminder>x</system-reminder>' }, _meta: { messageId: 'm2' } },
          { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hidden' }, _meta: { messageId: 'm3', hideFromScrollback: true } },
        ],
      },
      GROK_FAKE_SESSION,
    );
    await started;
    expect(of(events, 'user').map((u) => u.text)).toEqual(['hello there']);
  });
});

describe('the un-asked-action rule (GT39)', () => {
  it('a tool call that is not read-only and ran with no request ends the session with Stop all and the stop', async () => {
    const { t, events, stop } = await running();
    t.update(writeCall('c1'));
    t.update(writeCall('c1', 'completed'));
    await flush();
    const n = of(events, 'notice').find((x) => x.code === 'unasked-action')!;
    expect(n.text).toMatch(/without asking, at Ask.*grok's own settings/);
    expect(t.sent('session/cancel')[0]!.params).toEqual({ sessionId: GROK_FAKE_SESSION, _meta: { cancelSubagents: true } });
    expect(t.methods()).toContain('_x.ai/session/background_work/kill');
    await flush();
    expect(stop).toHaveBeenCalled();
    expect(of(events, 'status').at(-1)!.state).toBe('ended');
  });

  it('a call with no x.ai/tool classification counts as not read-only', async () => {
    const { t, events } = await running();
    t.update({ sessionUpdate: 'tool_call', toolCallId: 'c2', title: 'mystery' });
    t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'c2', status: 'completed' });
    await flush();
    expect(of(events, 'notice').some((x) => x.code === 'unasked-action')).toBe(true);
  });

  it.each([
    ['allowed once', true, false, 'write', 'write', false],
    ['read-only', false, true, 'read_file', 'read', false],
    ['search_tool', false, false, 'search_tool', 'search_tool', false],
    ['spawn_subagent', false, false, 'spawn_subagent', 'task', false],
    ['an edit after allow-edits-session', false, false, 'write', 'write', true],
  ])('not ended: %s', async (_name, ask, readOnly, name, kind, editsSession) => {
    const { t, events, adapter } = await running();
    if (editsSession) t.sendState({ sessionId: GROK_FAKE_SESSION, asOf: t.seq, prompts: t.ownOpenList(), editsSession: true });
    t.update(writeCall('c1', undefined, readOnly, name, kind));
    if (ask) {
      t.ask({ toolCallId: 'c1', title: 'write', kind: 'edit' });
      await flush();
      adapter.approve(of(events, 'approval')[0]!.requestId, 'allow-once');
    }
    t.update(writeCall('c1', 'completed', readOnly, name, kind));
    await flush();
    expect(of(events, 'notice').some((x) => x.code === 'unasked-action')).toBe(false);
  });

  it('a run of read_only "true" (a string) is not read-only', async () => {
    const { t, events } = await running();
    t.update(writeCall('c1', undefined, 'true', 'read_file', 'read'));
    t.update(writeCall('c1', 'completed', 'true', 'read_file', 'read'));
    await flush();
    expect(of(events, 'notice').some((x) => x.code === 'unasked-action')).toBe(true);
  });

  it.each([
    ['asked and never answered', 'none'],
    ['cancelled by Interrupt', 'interrupt'],
    ['cancelled because no option was on offer', 'no-option'],
    ['cancelled for a duplicate option id', 'duplicate'],
    ['declined by the helper (the answer of attach 0)', 'proxy'],
  ])('ended: a request %s is not an allow', async (_name, how) => {
    const { t, events, adapter } = await running();
    t.update(writeCall('c1'));
    const options =
      how === 'no-option'
        ? [{ optionId: 'always-allow', kind: 'allow_always' }]
        : how === 'duplicate'
          ? [{ optionId: 'allow-once', kind: 'allow_once' }, { optionId: 'allow-once', kind: 'reject_once' }]
          : OPTION_SETS.write;
    const id = t.ask({ toolCallId: 'c1', title: 'write', kind: 'edit' }, options);
    await flush();
    if (how === 'interrupt') await adapter.interrupt();
    if (how === 'proxy') t.frame({ jsonrpc: '2.0', method: '_cockpit/request_answered', params: { id, attach: 0 } });
    if (how === 'no-option' || how === 'duplicate') {
      expect(of(events, 'approval')).toHaveLength(0);
      expect(t.answerTo(id)!['result']).toEqual({ outcome: { outcome: 'cancelled' } });
    }
    t.update(writeCall('c1', 'completed'));
    await flush();
    const n = of(events, 'notice').find((x) => x.code === 'unasked-action');
    expect(n).toBeDefined();
    // A request the cockpit cancelled (or the helper declined) was refused: the notice says it ran after a denial.
    expect(n!.text).toMatch(how === 'none' ? /without asking/ : /after it was denied/);
  });

  it("not ended: another view's answer the helper reported", async () => {
    const { t, events } = await running();
    t.update(writeCall('c1'));
    const id = t.ask({ toolCallId: 'c1', title: 'write', kind: 'edit' });
    await flush();
    t.frame({ jsonrpc: '2.0', method: '_cockpit/request_answered', params: { id, attach: 2 } });
    t.update(writeCall('c1', 'completed'));
    await flush();
    expect(of(events, 'notice').some((x) => x.code === 'unasked-action')).toBe(false);
  });

  it('a call denied and completed anyway ends the session', async () => {
    const { t, events, adapter } = await running();
    t.update(writeCall('c1'));
    t.ask({ toolCallId: 'c1', title: 'write', kind: 'edit' });
    await flush();
    adapter.decline(of(events, 'approval')[0]!.requestId);
    t.update(writeCall('c1', 'completed'));
    await flush();
    expect(of(events, 'notice').find((x) => x.code === 'unasked-action')!.text).toMatch(/after it was denied/);
  });
});

/**
 * grok's read of its own output (`get_command_or_subagent_output`), from frames captured from grok 2.0.31 (placeholder
 * ids and content): it runs with no request, carries no `x.ai/tool`, and grok calls it by itself in a turn it starts
 * after a background command ended, or a subagent calls it to wait for its own command.
 */
const ownReadInput = { task_ids: ['task-1'], timeout_ms: 0 };
const ownRead = (id: string, over: { first?: Record<string, unknown>; later?: Record<string, unknown> } = {}) => [
  { sessionUpdate: 'tool_call', toolCallId: id, title: 'get_command_or_subagent_output', rawInput: ownReadInput, ...over.first },
  { sessionUpdate: 'tool_call_update', toolCallId: id, kind: 'other', title: 'get_command_or_subagent_output', locations: [], rawInput: ownReadInput },
  {
    sessionUpdate: 'tool_call_update',
    toolCallId: id,
    kind: 'other',
    status: 'completed',
    title: 'get_command_or_subagent_output',
    rawInput: ownReadInput,
    rawOutput: { type: 'TaskOutput', Result: { task_id: 'task-1', command: 'sh job.sh', status: 'completed', exit_code: 0, output: 'placeholder output' } },
    ...over.later,
  },
];

describe("grok's read of its own output under the un-asked-action rule (GT39)", () => {
  const unasked = (events: AgentEvent[]) => of(events, 'notice').some((x) => x.code === 'unasked-action');
  // The main session's case: a background command ends, grok starts a turn by itself and reads the command's output.
  const afterBackgroundEnd = async () => {
    const rig = await running();
    rig.t.notify('_x.ai/task_backgrounded', { update: { sessionUpdate: 'task_backgrounded', task_id: 'task-1', command: 'sh job.sh' } });
    rig.t.endPrompt();
    rig.t.notify('_x.ai/task_completed', { update: { sessionUpdate: 'task_completed', task_snapshot: { task_id: 'task-1', exit_code: 0 } } });
    rig.t.selfTurn();
    await flush();
    return rig;
  };

  it('not ended: grok reads a finished background command in a turn it started itself', async () => {
    const { t, events, stop } = await afterBackgroundEnd();
    for (const u of ownRead('r1')) t.update(u);
    t.selfTurnEnd();
    await flush();
    expect(unasked(events)).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    expect(of(events, 'status').some((x) => x.state === 'ended')).toBe(false);
  });

  it.each<[string, { first?: Record<string, unknown>; later?: Record<string, unknown> }]>([
    ['an input it does not take', { first: { rawInput: { ...ownReadInput, command: 'rm -rf x' } } }],
    ['a grok classification that is not read-only', { first: { _meta: { 'x.ai/tool': { version: 1, name: 'run_terminal_command', kind: 'execute', namespace: 'grok_build', read_only: false } } } }],
    ['a later frame that is a command', { later: { kind: 'execute', title: 'Execute `sh job.sh`' } }],
    ['another title', { first: { title: 'get_command_output' } }],
  ])('ended: a call with its title and %s', async (_name, over) => {
    const { t, events } = await afterBackgroundEnd();
    for (const u of ownRead('r1', over)) t.update(u);
    await flush();
    expect(unasked(events)).toBe(true);
  });

  it('ended: a call first seen as another tool, then announced again as the own read', async () => {
    const { t, events } = await afterBackgroundEnd();
    const other = { sessionUpdate: 'tool_call', toolCallId: 'r1', title: 'kill_command_or_subagent', rawInput: ownReadInput };
    t.update(other);
    for (const u of ownRead('r1')) t.update(u);
    await flush();
    expect(unasked(events)).toBe(true);
  });

  it("not ended: a subagent's read of its own command's output", async () => {
    const { t, events, stop } = await running();
    t.notify('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_spawned', subagent_id: 's1', child_session_id: GROK_FAKE_CHILD } });
    await flush();
    for (const u of ownRead('k1')) t.update(u, GROK_FAKE_CHILD);
    await flush();
    expect(unasked(events)).toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });
});

describe('model (GT21)', () => {
  it('with one listed model nothing is offered and a pick is refused', async () => {
    const { adapter, events, t, started } = startGrok({ models: 1 });
    await started;
    expect(of(events, 'models').every((m) => m.models.length === 0)).toBe(true);
    await expect(adapter.setModel('model-one')).rejects.toThrow(/one model/);
    expect(t.sent('session/set_config_option')).toHaveLength(0);
  });

  it('with two, only a listed model is sent, as the model config option', async () => {
    const { adapter, t, started } = startGrok({ models: 2 });
    await started;
    await expect(adapter.setModel('model-three')).rejects.toThrow(/not one grok offered/);
    await adapter.setModel('model-two');
    expect(t.sent('session/set_config_option').map((m) => m.params)).toEqual([{ sessionId: GROK_FAKE_SESSION, configId: 'model', value: 'model-two' }]);
  });
});

describe('Send now (GT22)', () => {
  it('is refused while idle and before the prompt started', async () => {
    const { adapter, started } = startGrok();
    await started;
    await expect(adapter.steer('more')).rejects.toThrow(GROK_NO_TURN_TO_STEER);
    adapter.send('go');
    await expect(adapter.steer('more')).rejects.toThrow(GROK_STEER_HELD);
  });

  it('sends _x.ai/interject with exact keys and a fresh id, and withdraw with that id', async () => {
    const { adapter, t, events } = await running();
    await adapter.steer('also this');
    const m = t.sent('_x.ai/interject')[0]!.params!;
    expect(Object.keys(m).sort()).toEqual(['interjectionId', 'sessionId', 'text']);
    expect(m['interjectionId']).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    await adapter.withdraw(m['interjectionId'] as string);
    expect(t.sent('_x.ai/interject/withdraw')[0]!.params).toEqual({ sessionId: GROK_FAKE_SESSION, interjectionId: m['interjectionId'] });
    t.notify('_x.ai/session/steer_settled', { interjectionId: m['interjectionId'], state: 'cancelled' });
    await flush();
    expect(of(events, 'notice').some((n) => n.code === 'send-now')).toBe(true);
    await expect(adapter.withdraw(m['interjectionId'] as string)).rejects.toThrow(/not waiting/);
  });
});

/** What a view of these events holds (the fold main and the pane use). */
const folded = (events: AgentEvent[]) => events.reduce((v, event, i) => foldAgentEvent(v, { epoch: 'e', seq: i + 1, event }), emptyAgentView());
const interjectionId = (t: FakeGrokProxy): string => t.sent('_x.ai/interject').at(-1)!.params!['interjectionId'] as string;

describe('the pane controls grok offers (P4b)', () => {
  it('reports that background work can be stopped and a Send now withdrawn', async () => {
    const { adapter } = await running();
    expect(adapter.capabilities()).toMatchObject({ stopSubagent: true, stopBackground: true, withdrawSendNow: true });
  });

  it('lists a Send now until grok settles it; grok\'s interjection frame alone does not take it off the list', async () => {
    const { adapter, t, events } = await running();
    await adapter.steer('also this');
    const id = interjectionId(t);
    expect(folded(events).sendNow).toEqual([{ id, text: 'also this' }]);
    t.notify('_x.ai/session/interjection', { interjectionId: id, text: 'also this' });
    await flush();
    expect(folded(events).sendNow).toHaveLength(1);
    // Still withdrawable, and the host's own row is not shown a second time.
    await adapter.withdraw(id);
    expect(of(events, 'user')).toHaveLength(0);
    t.notify('_x.ai/session/steer_settled', { interjectionId: id, state: 'cancelled' });
    await flush();
    expect(folded(events).sendNow).toEqual([]);
    expect(of(events, 'notice').find((n) => n.code === 'send-now')!.text).toContain('also this');
  });

  it('a delivered Send now leaves the list with no notice, and its interjection frame adds no second row', async () => {
    const { adapter, t, events } = await running();
    await adapter.steer('also this');
    const id = interjectionId(t);
    t.notify('_x.ai/session/steer_settled', { interjectionId: id, state: 'delivered' });
    t.notify('_x.ai/session/interjection', { interjectionId: id, text: 'also this' });
    await flush();
    expect(folded(events).sendNow).toEqual([]);
    expect(of(events, 'notice').filter((n) => n.code === 'send-now')).toHaveLength(0);
    expect(of(events, 'user')).toHaveLength(0);
    await expect(adapter.withdraw(id)).rejects.toThrow(/not waiting/);
    expect(t.sent('_x.ai/interject/withdraw')).toHaveLength(0);
  });

  it('a settle that arrives before grok\'s answer leaves nothing listed', async () => {
    const { adapter, events } = await running({ settleFirst: 'delivered' });
    await adapter.steer('quick');
    expect(folded(events).sendNow).toEqual([]);
  });

  it('a Send now grok refused is not listed', async () => {
    const { adapter, t, events } = await running({ interjectError: { code: -32603, message: 'no' } });
    await expect(adapter.steer('x')).rejects.toThrow(/did not take/);
    expect(of(events, 'send-now').flatMap((e) => e.items)).toEqual([]);
    await expect(adapter.withdraw(interjectionId(t))).rejects.toThrow(/not waiting/);
  });

  it('a refused Send now that another settle had already listed leaves the list', async () => {
    const opts: GrokFakeOptions = {};
    const { adapter, t, events } = await running(opts);
    await adapter.steer('first');
    const first = interjectionId(t);
    opts.interjectError = { code: -32603, message: 'no' };
    const refused = adapter.steer('second');
    // The settle of the first lands while the second is unanswered, so the list is published with the second in it.
    t.notify('_x.ai/session/steer_settled', { interjectionId: first, state: 'delivered' });
    await expect(refused).rejects.toThrow(/did not take/);
    expect(of(events, 'send-now').some((e) => e.items.some((i) => i.text === 'second'))).toBe(true);
    expect(folded(events).sendNow).toEqual([]);
  });

  it('a withdraw grok answers not_pending takes it off the list and says grok read it', async () => {
    const { adapter, t, events } = await running({ withdrawStatus: 'not_pending' });
    await adapter.steer('late');
    await expect(adapter.withdraw(interjectionId(t))).rejects.toThrow(GROK_ALREADY_READ);
    expect(folded(events).sendNow).toEqual([]);
  });

  it('a withdraw answer it does not know is an error, and the message stays listed', async () => {
    const { adapter, t, events } = await running({ withdrawStatus: 'something' });
    await adapter.steer('odd');
    await expect(adapter.withdraw(interjectionId(t))).rejects.toThrow(GROK_NOT_WITHDRAWN);
    expect(folded(events).sendNow).toHaveLength(1);
  });

  const withBackground = async (opts: GrokFakeOptions = {}) => {
    const rig = await running(opts);
    rig.t.notify('_x.ai/task_backgrounded', { update: { sessionUpdate: 'task_backgrounded', task_id: 't1', command: 'sleep 9' } });
    rig.t.notify('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_spawned', subagent_id: 's1', child_session_id: GROK_FAKE_CHILD, description: 'helper' } });
    await flush();
    return rig;
  };
  const rows = (events: AgentEvent[]) => folded(events).entries.flatMap((e) => (e.type === 'item' && e.item.meta?.['background'] ? [e.item.status] : []));

  it('the view keeps the background rows running after an Interrupt ends the turn', async () => {
    const { adapter, t, events } = await withBackground();
    await adapter.interrupt();
    t.endPrompt('cancelled');
    await flush();
    expect(of(events, 'turn').at(-1)!.outcome).toBe('interrupted');
    expect(rows(events)).toEqual(['running', 'running']);
  });

  it("a running subagent's steps stay running after an Interrupt ends the main turn; the main turn's own do not", async () => {
    const { adapter, t, events } = await withBackground();
    const sub = of(events, 'item').find((e) => e.item.kind === 'subagent')!.item.id;
    const shell = (status?: string) => writeCall('k1', status, false, 'run_terminal_command', 'execute');
    // The subagent's command, asked and allowed, running (captured shape: grok's update with no status, then output).
    t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'running it' } }, GROK_FAKE_CHILD);
    t.update(shell(), GROK_FAKE_CHILD);
    t.ask({ toolCallId: 'k1', title: 'Execute `sh job.sh`', kind: 'execute', _meta: { 'x.ai/requestingSessionId': GROK_FAKE_CHILD } }, OPTION_SETS.shell);
    await flush();
    adapter.approve(of(events, 'approval')[0]!.requestId, 'allow-once');
    t.update({ ...shell(), sessionUpdate: 'tool_call_update', kind: 'execute' }, GROK_FAKE_CHILD);
    // The main turn's own command, running too.
    t.update(writeCall('m1', undefined, false, 'run_terminal_command', 'execute'));
    await flush();
    await adapter.interrupt();
    t.endPrompt('cancelled');
    await flush();
    const status = (pred: (i: { parentId?: string; kind: string }) => boolean) =>
      folded(events).entries.flatMap((e) => (e.type === 'item' && pred(e.item) ? [e.item.status] : []));
    expect(status((i) => i.parentId === sub)).toEqual(['running', 'running']);
    expect(status((i) => !i.parentId && i.kind === 'command' && !('background' in ((i as { meta?: object }).meta ?? {})))).toEqual(['interrupted']);
    // grok reports the subagent's command done later: it reads done.
    t.update(shell('completed'), GROK_FAKE_CHILD);
    await flush();
    expect(status((i) => i.parentId === sub && i.kind === 'command')).toEqual(['completed']);
    expect(of(events, 'notice').some((x) => x.code === 'unasked-action')).toBe(false);
  });

  it('Stop all of a running turn reads as the user\'s stop, even after a denial, and rows end only on grok\'s report', async () => {
    const { adapter, t, events } = await withBackground();
    t.ask({ toolCallId: 'c1', title: 'rm', kind: 'execute' }, OPTION_SETS.shell);
    await flush();
    adapter.decline(of(events, 'approval')[0]!.requestId);
    await adapter.stopAll();
    t.endPrompt('cancelled');
    await flush();
    expect(of(events, 'turn').at(-1)!.outcome).toBe('interrupted');
    expect(rows(events)).toEqual(['running', 'running']);
    t.notify('_x.ai/task_completed', { update: { sessionUpdate: 'task_completed', task_snapshot: { task_id: 't1', exit_code: 0 } } });
    t.notify('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_finished', subagent_id: 's1', status: 'cancelled' } });
    await flush();
    expect(rows(events)).toEqual(['completed', 'interrupted']);
  });

  it('ending the session does not say its background rows run again', async () => {
    const { adapter, t, events } = await withBackground();
    t.update(writeCall('c9'));
    t.update(writeCall('c9', 'completed'));
    await flush();
    expect(of(events, 'error')).toHaveLength(1);
    expect(of(events, 'turn').at(-1)!.outcome).toBe('interrupted');
    expect(rows(events)).toEqual(['interrupted', 'interrupted']);
    await adapter.stop();
  });
});

describe('rate limit (GT40)', () => {
  it('a -32003 turn end is a notice naming the limit; the turn ends and nothing is retried', async () => {
    const { t, events } = await running();
    t.endPrompt('end_turn', { code: -32003, message: 'Rate limited', data: { message: "You've hit your usage limit" } });
    await flush();
    expect(of(events, 'notice').find((n) => n.code === 'rate-limit')!.text).toMatch(/usage limit was reached: You've hit your usage limit/);
    expect(of(events, 'turn').at(-1)!.outcome).toBe('failed');
    expect(t.sent('session/prompt')).toHaveLength(1);
  });
});

describe('typed configuration commands (GT42)', () => {
  it.each(['/always-approve on', '/hooks-trust', '  /HOOKS-ADD x', 'first line\n/auto-review', '/hooks-remove', '/hooks-untrust'])('%j is refused', async (text) => {
    const { adapter, t } = await running();
    t.endPrompt();
    await flush();
    expect(adapter.refusesMessage(text)).toMatch(/not run from the pane/);
    expect(() => adapter.send(text)).toThrow(/not run from the pane/);
    expect(t.sent('session/prompt')).toHaveLength(1);
  });

  it('none is in the / list', async () => {
    const { t, events, started } = startGrok();
    await started;
    t.update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'c' }, { name: 'always-approve', description: 'x' }, { name: 'hooks-trust' }, { name: 'auto-review' }] });
    await flush();
    expect(of(events, 'commands').at(-1)!.commands.map((c) => c.name)).toEqual(['compact']);
  });
});

describe('child sessions (GT44, GT45)', () => {
  it("a running subagent's updates nest under its row; an unknown session's are dropped", async () => {
    const { t, events } = await running();
    t.notify('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_spawned', subagent_id: 's1', child_session_id: GROK_FAKE_CHILD, description: 'helper' } });
    await flush();
    const row = of(events, 'item').find((e) => e.item.kind === 'subagent')!.item;
    t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'child says' } }, GROK_FAKE_CHILD);
    t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'stranger' } }, 'ffffffff-ffff-4fff-8fff-ffffffffffff');
    await flush();
    const nested = of(events, 'item').filter((e) => e.item.parentId === row.id);
    expect(nested.length).toBeGreaterThan(0);
    expect(of(events, 'delta').map((d) => d.text)).toEqual(['child says']);
  });

  it("a subagent's request is a card on its row, and Interrupt leaves it waiting", async () => {
    const { t, events, adapter } = await running();
    t.notify('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_spawned', subagent_id: 's1', child_session_id: GROK_FAKE_CHILD } });
    await flush();
    const row = of(events, 'item').find((e) => e.item.kind === 'subagent')!.item;
    const id = t.ask({ toolCallId: 'cc', title: 'rm', kind: 'execute', _meta: { 'x.ai/requestingSessionId': GROK_FAKE_CHILD } }, OPTION_SETS.shell);
    await flush();
    const card = of(events, 'approval')[0]!;
    expect(card.itemId).toBe(row.id);
    await adapter.interrupt();
    expect(t.answerTo(id)).toBeUndefined();
    t.endPrompt('cancelled');
    await flush();
    expect(of(events, 'resolved').some((r) => r.requestId === card.requestId)).toBe(false);
    adapter.approve(card.requestId, 'allow-once');
    expect(t.answerTo(id)!['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'allow-once' } });
  });
});

describe("a child session's calls under the un-asked-action rule (GT39, GT44)", () => {
  const spawn = (t: FakeGrokProxy, sub = 's1', child = GROK_FAKE_CHILD) =>
    t.notify('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_spawned', subagent_id: sub, child_session_id: child } });
  const finish = (t: FakeGrokProxy, sub = 's1', child = GROK_FAKE_CHILD) =>
    t.notify('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_finished', subagent_id: sub, child_session_id: child, status: 'completed' } });
  const shell = (id: string, status?: string) => writeCall(id, status, false, 'run_command', 'execute');
  const ended = (events: AgentEvent[]) => of(events, 'notice').some((x) => x.code === 'unasked-action');

  it("a child's command that ran with no request ends the session", async () => {
    const { t, events, stop } = await running();
    spawn(t);
    t.update(shell('k1'), GROK_FAKE_CHILD);
    t.update(shell('k1', 'completed'), GROK_FAKE_CHILD);
    await flush();
    expect(ended(events)).toBe(true);
    expect(t.methods()).toContain('_x.ai/session/background_work/kill');
    await flush();
    expect(stop).toHaveBeenCalled();
  });

  it("a child's call denied and run anyway ends the session", async () => {
    const { t, events, adapter } = await running();
    spawn(t);
    t.update(shell('k1'), GROK_FAKE_CHILD);
    t.ask({ toolCallId: 'k1', title: 'rm', kind: 'execute', _meta: { 'x.ai/requestingSessionId': GROK_FAKE_CHILD } }, OPTION_SETS.shell);
    await flush();
    adapter.decline(of(events, 'approval')[0]!.requestId);
    t.update(shell('k1', 'completed'), GROK_FAKE_CHILD);
    await flush();
    expect(of(events, 'notice').find((x) => x.code === 'unasked-action')!.text).toMatch(/after it was denied/);
  });

  it("a child's call allowed once does not end it", async () => {
    const { t, events, adapter } = await running();
    spawn(t);
    t.update(shell('k1'), GROK_FAKE_CHILD);
    t.ask({ toolCallId: 'k1', title: 'ls', kind: 'execute', _meta: { 'x.ai/requestingSessionId': GROK_FAKE_CHILD } }, OPTION_SETS.shell);
    await flush();
    adapter.approve(of(events, 'approval')[0]!.requestId, 'allow-once');
    t.update(shell('k1', 'completed'), GROK_FAKE_CHILD);
    await flush();
    expect(ended(events)).toBe(false);
  });

  it("a child's call that completes after its subagent finished is still judged", async () => {
    const { t, events } = await running();
    spawn(t);
    t.update(shell('k1'), GROK_FAKE_CHILD);
    finish(t);
    t.update(shell('k1', 'completed'), GROK_FAKE_CHILD);
    await flush();
    expect(ended(events)).toBe(true);
  });

  it("the parent's answer never covers a child's call of the same id", async () => {
    const { t, events, adapter } = await running();
    spawn(t);
    t.update(shell('c1'));
    t.ask({ toolCallId: 'c1', title: 'ls', kind: 'execute' }, OPTION_SETS.shell);
    await flush();
    adapter.approve(of(events, 'approval')[0]!.requestId, 'allow-once');
    t.update(shell('c1', 'completed'));
    await flush();
    expect(ended(events)).toBe(false);
    t.update(shell('c1'), GROK_FAKE_CHILD);
    t.update(shell('c1', 'completed'), GROK_FAKE_CHILD);
    await flush();
    expect(ended(events)).toBe(true);
  });

  it('a child the state line lists is judged although this view saw no spawn', async () => {
    const { t, events, started } = startGrok({ state: { background: { tasks: [], subagents: [{ subagentId: 's1', childSessionId: GROK_FAKE_CHILD }], overflow: false } } });
    await started;
    t.update(shell('k1'), GROK_FAKE_CHILD);
    t.update(shell('k1', 'completed'), GROK_FAKE_CHILD);
    await flush();
    expect(ended(events)).toBe(true);
  });
});

describe('a load after a gap while background work runs', () => {
  const spawnFrame = { jsonrpc: '2.0', method: '_x.ai/session/update', params: { sessionId: GROK_FAKE_SESSION, update: { sessionUpdate: 'subagent_spawned', subagent_id: 's1', child_session_id: GROK_FAKE_CHILD } } };
  const bg = { tasks: ['t1'], subagents: [{ subagentId: 's1', childSessionId: GROK_FAKE_CHILD }], overflow: false };

  it('keeps the running rows across the reset and the replayed spawn; Stop all and the child rule still hold', async () => {
    const { t, events, adapter, started } = startGrok({ state: { background: bg }, replayFrames: [spawnFrame] });
    await started;
    const rows = of(events, 'item').filter((e) => e.item.meta?.['background']);
    expect(rows.map((r) => r.item.status)).toEqual(['running', 'running']);
    t.gap();
    t.sendState({ sessionId: GROK_FAKE_SESSION, asOf: t.seq, background: bg });
    await flush();
    expect(t.sent('session/load')).toHaveLength(1);
    const resetAt = events.map((e) => e.type).lastIndexOf('reset');
    expect(resetAt).toBeGreaterThan(-1);
    for (const r of rows) {
      const last = events.filter((e, i) => i > resetAt && e.type === 'item' && e.item.id === r.item.id).at(-1);
      expect(last && last.type === 'item' && last.item.status).toBe('running');
    }
    expect(adapter.hasBackground()).toBe(true);
    await expect(adapter.stopAll()).resolves.toBeUndefined();
    t.update(writeCall('k1', undefined, false, 'run_command', 'execute'), GROK_FAKE_CHILD);
    t.update(writeCall('k1', 'completed', false, 'run_command', 'execute'), GROK_FAKE_CHILD);
    await flush();
    expect(of(events, 'notice').some((x) => x.code === 'unasked-action')).toBe(true);
  });

  it("the helper's background frame after the load trues the rows up: a replayed spawn grok lists runs again", async () => {
    const { t, events, adapter, started } = startGrok({ replayFrames: [spawnFrame] }, GROK_FAKE_SESSION);
    await started;
    const row = of(events, 'item').find((e) => e.item.kind === 'subagent')!.item;
    expect(row.status).toBe('completed');
    expect(adapter.hasBackground()).toBe(false);
    t.frame({ jsonrpc: '2.0', method: '_cockpit/background', params: { sessionId: GROK_FAKE_SESSION, background: { tasks: [], subagents: [{ subagentId: 's1', childSessionId: GROK_FAKE_CHILD }], overflow: false } } });
    await flush();
    expect(of(events, 'item').filter((e) => e.item.id === row.id).at(-1)!.item.status).toBe('running');
    expect(adapter.hasBackground()).toBe(true);
    t.frame({ jsonrpc: '2.0', method: '_cockpit/background', params: { sessionId: GROK_FAKE_SESSION, background: { tasks: [], subagents: [], overflow: false } } });
    await flush();
    expect(adapter.hasBackground()).toBe(false);
  });
});

/**
 * A load of a session whose history holds a subagent's command, from frames captured from grok 2.0.31 (placeholder ids
 * and content). Before its answer grok replays the spawn (`_x.ai/session/update`, its finish in `_meta`); each child
 * session's history follows on its own, marked `_meta.isReplay`: on one host before the load's answer, on another after
 * `_cockpit/session_ready`, interleaved when there are several children. A command that was cut short (Stop this
 * subagent, Close tab) replays as its `tool_call` and an update that says only `failed`; one that finished as its
 * `tool_call` and a `completed` update.
 */
describe("a load's replay of a subagent's history", () => {
  const CHILD2 = '2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e';
  const spawned = (childId = GROK_FAKE_CHILD, finish: string | null = 'cancelled') => ({
    jsonrpc: '2.0',
    method: '_x.ai/session/update',
    params: {
      sessionId: GROK_FAKE_SESSION,
      update: { sessionUpdate: 'subagent_spawned', subagent_id: childId, parent_session_id: GROK_FAKE_SESSION, child_session_id: childId, description: 'run a job' },
      _meta: {
        ...(finish
          ? { 'x.ai/replaySubagentFinish': { sessionId: GROK_FAKE_SESSION, update: { sessionUpdate: 'subagent_finished', subagent_id: childId, child_session_id: childId, status: finish }, _meta: { isReplay: true } } }
          : {}),
        isReplay: true,
      },
    },
  });
  const child = (update: Record<string, unknown>, replay: boolean, childId = GROK_FAKE_CHILD) => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: childId, update, ...(replay ? { _meta: { isReplay: true } } : {}) } });
  const command = (replay: boolean, end: 'failed' | 'completed' = 'failed', childId = GROK_FAKE_CHILD, id = 'k1') => [
    child(
      {
        sessionUpdate: 'tool_call',
        toolCallId: id,
        title: 'Execute `sh job.sh`',
        kind: 'execute',
        rawInput: { variant: 'Bash', command: 'sh job.sh', description: '', is_background: false },
        _meta: { 'x.ai/tool': { version: 1, name: 'run_terminal_command', kind: 'execute', namespace: 'grok_build', label: 'Run Command', read_only: false } },
      },
      replay,
      childId,
    ),
    child({ sessionUpdate: 'tool_call_update', toolCallId: id, status: end }, replay, childId),
  ];
  const unasked = (events: AgentEvent[]) => of(events, 'notice').some((x) => x.code === 'unasked-action');
  const nestedStatuses = (events: AgentEvent[], row: string) => folded(events).entries.flatMap((e) => (e.type === 'item' && e.item.parentId === row ? [e.item.status] : []));

  it('is history when it comes before the load answers: shown, never judged, the session not stopped', async () => {
    const { events, stop, started } = startGrok({ replayFrames: [spawned(), ...command(true)] }, GROK_FAKE_SESSION);
    await started;
    await flush();
    expect(unasked(events)).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    const sub = of(events, 'item').find((e) => e.item.kind === 'subagent')!.item.id;
    expect(nestedStatuses(events, sub)).toEqual(['failed']);
  });

  it.each(['failed', 'completed'] as const)('is history when it comes after session_ready (a command that %s)', async (end) => {
    const { t, events, stop, started } = startGrok({ replayFrames: [spawned()] }, GROK_FAKE_SESSION);
    await started;
    for (const f of command(true, end)) t.frame(f);
    await flush();
    expect(unasked(events)).toBe(false);
    expect(stop).not.toHaveBeenCalled();
    expect(of(events, 'status').some((x) => x.state === 'ended')).toBe(false);
  });

  it('is history for several children whose replays interleave', async () => {
    const { t, events, started } = startGrok({ replayFrames: [spawned(), spawned(CHILD2, 'completed')] }, GROK_FAKE_SESSION);
    await started;
    const [a1, a2] = command(true, 'completed');
    const [b1, b2] = command(true, 'failed', CHILD2, 'k2');
    for (const f of [a1, b1, a2, b2]) t.frame(f!);
    await flush();
    expect(unasked(events)).toBe(false);
  });

  it('an unmarked child call is judged as live, during the load or after it', async () => {
    const during = startGrok({ replayFrames: [spawned(), ...command(false)] }, GROK_FAKE_SESSION);
    await during.started.catch(() => undefined);
    await flush();
    expect(unasked(during.events)).toBe(true);
    const after = startGrok({ replayFrames: [spawned()] }, GROK_FAKE_SESSION);
    await after.started;
    for (const f of command(false, 'completed')) after.t.frame(f);
    await flush();
    expect(unasked(after.events)).toBe(true);
  });

  it("a gap's load that replays a subagent this view saw spawn live does not stop the session", async () => {
    const { t, events, stop } = await running({ replayFrames: [spawned()] });
    t.notify('_x.ai/session_notification', { update: { sessionUpdate: 'subagent_spawned', subagent_id: GROK_FAKE_CHILD, child_session_id: GROK_FAKE_CHILD } });
    t.endPrompt();
    await flush();
    t.gap();
    t.sendState({ sessionId: GROK_FAKE_SESSION, asOf: t.seq });
    await flush();
    expect(t.sent('session/load')).toHaveLength(1);
    for (const f of command(true, 'completed')) t.frame(f);
    await flush();
    expect(unasked(events)).toBe(false);
    expect(stop).not.toHaveBeenCalled();
  });

  it.each([
    ['cancelled', 'interrupted'],
    ['killed', 'interrupted'],
    ['failed', 'failed'],
    ['completed', 'completed'],
    [null, 'completed'],
  ] as const)("a replayed subagent that ended %s reads %s", async (finish, shown) => {
    const { events, started } = startGrok({ replayFrames: [spawned(GROK_FAKE_CHILD, finish)] }, GROK_FAKE_SESSION);
    await started;
    await flush();
    expect(folded(events).entries.flatMap((e) => (e.type === 'item' && e.item.kind === 'subagent' ? [e.item.status] : []))).toEqual([shown]);
  });
});

describe('a view attaching to a session another start opened (reattach)', () => {
  const ready = { sessionId: GROK_FAKE_SESSION, ready: { modes: { currentModeId: 'default', availableModes: [] }, configOptions: [] } };

  it('a failure before it started only detaches: grok and its background work run on', async () => {
    const { started, stop, t } = startGrok({ state: ready, initError: { code: -32603, message: 'busy' } }, GROK_FAKE_SESSION);
    await expect(started).rejects.toThrow();
    expect(stop).not.toHaveBeenCalled();
    expect(t.closed).toBe(true);
  });

  it('a grok this build cannot use is stopped even then', async () => {
    const { started, stop } = startGrok({ state: ready, agentVersion: '2.0.30' }, GROK_FAKE_SESSION);
    await expect(started).rejects.toThrow(/cannot be used/);
    expect(stop).toHaveBeenCalled();
  });

  it('a fresh start that fails stops the broker it launched', async () => {
    const { started, stop } = startGrok({ initError: { code: -32603, message: 'busy' } });
    await expect(started).rejects.toThrow();
    expect(stop).toHaveBeenCalled();
  });
});

describe('levels and conversation modes (GT18, GT48)', () => {
  it('the level picker offers Ask only; a change is refused (a restart main does)', async () => {
    const { adapter, events, started } = startGrok();
    await started;
    const s = of(events, 'settings').at(-1)!.settings;
    expect(s.find((x) => x.id === 'grokLevel')!.choices.map((c) => c.id)).toEqual(['ask']);
    await expect(adapter.setSetting('grokLevel', 'auto')).rejects.toThrow(GROK_LEVEL_RESTART);
  });

  it('a conversation mode is a plain set_mode, never labelled Ask', async () => {
    const { adapter, events, t, started } = startGrok();
    await started;
    const modes = of(events, 'settings').at(-1)!.settings.find((x) => x.id === 'grokMode')!;
    expect(modes.choices.map((c) => c.label)).toEqual(['Agent', 'Plan', 'Questions only']);
    await adapter.setSetting('grokMode', 'ask');
    expect(t.sent('session/set_mode')[0]!.params).toEqual({ sessionId: GROK_FAKE_SESSION, modeId: 'ask' });
    expect(t.sent('session/set_mode')).toHaveLength(1);
  });
});

describe('background set (GT14, GT47)', () => {
  it("the state line trues the set up, and grok's exit ends what it ran", async () => {
    const { t, events, started } = startGrok({ state: { background: { tasks: ['t1'], subagents: [{ subagentId: 's1', childSessionId: GROK_FAKE_CHILD }], overflow: false } } });
    await started;
    const rows = of(events, 'item').filter((e) => e.item.meta?.['background']);
    expect(rows.map((r) => r.item.status)).toEqual(['running', 'running']);
    t.sendState({ sessionId: GROK_FAKE_SESSION, asOf: t.seq, background: { tasks: [], subagents: [{ subagentId: 's1', childSessionId: GROK_FAKE_CHILD }], overflow: false } });
    await flush();
    expect(of(events, 'item').filter((e) => e.item.id === rows[0]!.item.id).at(-1)!.item.output).toMatch(/no longer lists/);
    t.exit({ exited: true, detail: 'grok exited' });
    await flush();
    expect(of(events, 'item').filter((e) => e.item.id === rows[1]!.item.id).at(-1)!.item.status).toBe('interrupted');
  });
});
