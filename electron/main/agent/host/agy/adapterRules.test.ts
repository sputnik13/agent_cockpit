// @vitest-environment node
/**
 * AgyAdapter: the rules the review of P2 found unpinned or broken (the active Antigravity harness proposal, AT6, AT8,
 * AT27, AT31, AT34, AT35), over the in-memory proxy (`fakeAcpProxy.ts`): no agy, no helper, no model. Each block names
 * the rule; each was first written against the code it found broken and failed there.
 */
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentSetting } from '@shared/agent/types';
import type { AgyLevel } from '@shared/agent/agy';
import { AgyAdapter, HISTORY_GAP_MESSAGE, HISTORY_GAP_NO_RELOAD_MESSAGE } from './adapter';
import { flush, of, startAgy } from './agyRig';
import { FAKE_SESSION, FakeAcpProxy, MODELS, MODES, OTHER_SESSION, type FakeOptions } from './fakeAcpProxy';

interface Setup {
  adapter: AgyAdapter;
  t: FakeAcpProxy;
  events: AgentEvent[];
  stop: ReturnType<typeof vi.fn>;
  started: Promise<void>;
}

function setup(
  opts: FakeOptions = {},
  start: { sessionId?: string; level?: AgyLevel; stop?: () => Promise<void>; onEvent?: (e: AgentEvent, a: AgyAdapter) => void; requestTimeoutMs?: number } = {},
): Setup {
  const { adapter, t, events, stop, started } = startAgy(opts, start);
  return { adapter, t, events, stop, started };
}

const lastSettings = (events: AgentEvent[]): AgentSetting => of(events, 'settings').at(-1)!.settings[0]!;
const notices = (events: AgentEvent[], code?: string): string[] => of(events, 'notice').filter((n) => !code || n.code === code).map((n) => n.text);
const phases = (events: AgentEvent[]): string[] => of(events, 'turn').map((e) => e.phase);
const otherReady = (mode: string): Record<string, unknown> => ({
  jsonrpc: '2.0',
  method: '_cockpit/session_ready',
  params: { sessionId: FAKE_SESSION, method: 'session/load', attach: 2, id: 'z', models: MODELS, modes: { ...MODES, currentModeId: mode } },
});
const upd = (update: Record<string, unknown>, sessionId = FAKE_SESSION): Record<string, unknown> => ({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } });
const sent = (a: AgyAdapter, text: string): unknown => {
  try {
    a.send(text);
    return null;
  } catch (e) {
    return e;
  }
};

describe('a failed re-assert or load ends the session (AT6)', () => {
  it("a re-assert agy refuses after another view's load ends the session: cancel, the helper stops agy, send refused", async () => {
    const s = setup();
    await s.started;
    s.t.opts.refuseModes = ['default'];
    s.t.frame(otherReady('auto'));
    await flush();
    expect(s.stop).toHaveBeenCalledWith('broker-1');
    expect(of(s.events, 'status').at(-1)).toMatchObject({ state: 'ended' });
    expect(of(s.events, 'error').at(-1)!.message).toMatch(/could not be set again.*stopped/);
    expect(() => s.adapter.send('x')).toThrow(/stopped/);
    expect(s.t.sent('session/prompt')).toEqual([]);
  });

  it('a level agy refused at start stays Ask for the rest of the view: a later re-assert sets Ask, never the refused level again', async () => {
    // Auto (the shipped default) on an agy that lists it and then refuses it: the start falls back to Ask.
    const s = setup({ refuseModes: ['auto'] }, { level: 'auto' });
    await s.started;
    expect(s.t.sent('session/set_mode').map((m) => m.params?.['modeId'])).toEqual(['auto', 'default']);
    // Another view's load: the mode is set again. It is the level the session RUNS at (Ask). Setting the refused
    // Auto again would be refused after the start, which ends the session.
    s.t.frame(otherReady('default'));
    await flush();
    expect(s.t.sent('session/set_mode').map((m) => m.params?.['modeId'])).toEqual(['auto', 'default', 'default']);
    expect(s.stop).not.toHaveBeenCalled();
    expect(of(s.events, 'status').at(-1)?.state).not.toBe('ended');
    expect(lastSettings(s.events).current).toBe('default');
    s.adapter.send('go');
    expect(s.t.sent('session/prompt')).toHaveLength(1);
  });

  it('a gap load agy fails ends the session; the mode rule does not stay off', async () => {
    const s = setup();
    await s.started;
    s.t.opts.loadError = { code: -32603, message: 'load failed' };
    s.t.gap();
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(s.t.sent('session/load')).toHaveLength(1);
    expect(s.stop).toHaveBeenCalledWith('broker-1');
    expect(of(s.events, 'status').at(-1)).toMatchObject({ state: 'ended' });
    expect(() => s.adapter.send('go')).toThrow(/stopped/);
  });

  it('a gap load the helper refuses as busy never reached agy: a notice, the session goes on', async () => {
    const s = setup();
    await s.started;
    s.t.opts.noLoadFailedFrame = true;
    s.t.opts.loadError = { code: -32010, message: 'busy' };
    // A helper refusal sends no load_started frame; the fake always does, so it is played as the helper would: none.
    const frame = s.t.frame.bind(s.t);
    s.t.frame = (m) => ((m as { method?: string }).method === '_cockpit/load_started' ? s.t.seq : frame(m));
    s.t.gap();
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(s.stop).not.toHaveBeenCalled();
    expect(notices(s.events, 'history').join(' ')).toMatch(/could not be read again: busy/);
    expect(phases(s.events).at(-1)).toBe('ended');
    s.adapter.send('go');
    expect(s.t.sent('session/prompt')).toHaveLength(1);
  });

  it("another view's failed load: the mode is set again and the rule judges what follows", async () => {
    const s = setup();
    await s.started;
    const before = s.t.sent('session/set_mode').length;
    s.t.frame({ jsonrpc: '2.0', method: '_cockpit/load_started', params: { sessionId: FAKE_SESSION, attach: 2, id: 'l' } });
    expect(phases(s.events)).toEqual(['started']);
    s.t.frame({ jsonrpc: '2.0', method: '_cockpit/load_failed', params: { sessionId: FAKE_SESSION, attach: 2, id: 'l', error: { code: -32603, message: 'x' } } });
    await flush();
    expect(s.t.sent('session/set_mode').length).toBe(before + 1);
    expect(phases(s.events)).toEqual(['started', 'ended']);
    s.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    await flush();
    expect(s.stop).toHaveBeenCalledWith('broker-1');
  });

  it('every failed start stops the broker, except one holding another session', async () => {
    const old = setup({ agyVersion: '1.5.2' });
    await expect(old.started).rejects.toThrow(/cannot be used/);
    expect(old.stop).toHaveBeenCalledWith('broker-1');
    const refused = setup({ refuseModes: ['default'] });
    await expect(refused.started).rejects.toThrow();
    expect(refused.stop).toHaveBeenCalledWith('broker-1');
    const other = setup({ state: { sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } } }, { sessionId: OTHER_SESSION });
    await expect(other.started).rejects.toThrow(/holds another Antigravity session/);
    expect(other.t.methods()).toEqual(['initialize']);
    expect(other.stop).not.toHaveBeenCalled();
  });

  it('a helper naming a session id that is not agy\'s form refuses the start; nothing is set', async () => {
    const s = setup({ state: { sessionId: 'not-a-uuid/../x', ready: { modes: MODES, models: MODELS } } });
    await expect(s.started).rejects.toThrow(/session id the cockpit does not accept/);
    expect(s.t.sent('session/set_mode')).toEqual([]);
  });
});

describe('the turn is held until a re-assert settles (AT6)', () => {
  it('after a gap load: the turn stays running and send is refused until agy confirmed the mode', async () => {
    const s = setup();
    await s.started;
    s.t.opts.holdSetMode = true;
    s.t.gap();
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(s.t.sent('session/load')).toHaveLength(1);
    expect(phases(s.events)).toEqual(['started']);
    expect(sent(s.adapter, 'next')).toBeInstanceOf(Error);
    expect(s.t.sent('session/prompt')).toEqual([]);
    s.t.answerSetMode();
    await flush();
    expect(phases(s.events)).toEqual(['started', 'ended']);
    s.adapter.send('next');
    expect(s.t.sent('session/prompt')).toHaveLength(1);
  });

  it("after another view's session-ready: held until confirmed", async () => {
    const s = setup();
    await s.started;
    s.t.opts.holdSetMode = true;
    s.t.frame(otherReady('auto'));
    await flush();
    expect(phases(s.events)).toEqual(['started']);
    expect(sent(s.adapter, 'x')).toBeInstanceOf(Error);
    s.t.answerSetMode();
    await flush();
    expect(phases(s.events)).toEqual(['started', 'ended']);
  });

  it("another view's live load replay holds the turn and refuses send", async () => {
    const s = setup();
    await s.started;
    s.t.frame({ jsonrpc: '2.0', method: '_cockpit/load_started', params: { sessionId: FAKE_SESSION, attach: 2, id: 'l' } });
    expect(phases(s.events)).toEqual(['started']);
    expect(sent(s.adapter, 'x')).toBeInstanceOf(Error);
    expect(s.t.sent('session/prompt')).toEqual([]);
  });

  it('a gap re-states the session and the mode is set again', async () => {
    const s = setup({}, { sessionId: FAKE_SESSION });
    await s.started;
    const before = s.t.sent('session/set_mode').length;
    s.t.gap();
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(s.t.sent('session/set_mode').length).toBeGreaterThan(before);
  });
});

describe('after a looser mode nothing more is sent (AT6)', () => {
  it('send is refused once the session was stopped, also from inside the turn-ended event', async () => {
    let drained: unknown = 'not called';
    let release: () => void = () => {};
    const s = setup(
      { cancelEnds: true },
      {
        stop: () => new Promise<void>((r) => (release = r)),
        onEvent: (e, a) => {
          if (e.type === 'turn' && e.phase === 'ended' && drained === 'not called') drained = sent(a, 'queued');
        },
      },
    );
    await s.started;
    s.adapter.send('first');
    await flush();
    s.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    await flush();
    expect(drained).toBeInstanceOf(Error);
    expect(sent(s.adapter, 'later')).toBeInstanceOf(Error);
    expect(s.t.sent('session/prompt')).toHaveLength(1);
    // A second report is not a second stop.
    s.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' });
    await flush();
    expect(s.stop).toHaveBeenCalledTimes(1);
    expect(of(s.events, 'error').filter((e) => /looser/.test(e.message))).toHaveLength(1);
    release();
  });
});

describe('a from-0 ring replay judges each call at the level then in force (AT31)', () => {
  const tool = (id: string, kind: string, path = '/w/a.txt'): Record<string, unknown>[] => [
    upd({ sessionUpdate: 'tool_call', toolCallId: id, kind, status: 'in_progress', locations: [{ path }], rawInput: { CommandLine: 'ls' } }),
    upd({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' }),
  ];

  it('an edit that ran at Accept edits is not flagged once the level is Ask', async () => {
    const s = setup({ state: false }, { sessionId: FAKE_SESSION, level: 'default' });
    s.t.seq = 9;
    s.t.sendState({ sessionId: FAKE_SESSION, asOf: 9, ready: { modes: MODES, models: MODELS } });
    s.t.frameAt(2, upd({ sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' }));
    const [a, b] = tool('h1', 'edit');
    s.t.frameAt(3, a!);
    s.t.frameAt(4, b!);
    s.t.frameAt(5, upd({ sessionUpdate: 'current_mode_update', currentModeId: 'default' }));
    await s.started;
    await flush();
    expect(notices(s.events, 'unasked-action')).toEqual([]);
    expect(notices(s.events, 'permission-mode')).toEqual([]);
    expect(s.stop).not.toHaveBeenCalled();
  });

  it('an edit that ran un-asked at Ask is flagged though the level is now Accept edits', async () => {
    const s = setup({ state: false }, { sessionId: FAKE_SESSION, level: 'accept-edits' });
    s.t.seq = 9;
    s.t.sendState({ sessionId: FAKE_SESSION, asOf: 9, ready: { modes: MODES, models: MODELS } });
    s.t.frameAt(1, { jsonrpc: '2.0', method: '_cockpit/session_ready', params: { sessionId: FAKE_SESSION, method: 'session/new', attach: 1, id: 'n', models: MODELS, modes: { ...MODES, currentModeId: 'default' } } });
    const [a, b] = tool('h1', 'edit');
    s.t.frameAt(3, a!);
    s.t.frameAt(4, b!);
    await s.started;
    await flush();
    expect(notices(s.events, 'unasked-action')).toHaveLength(1);
  });
});

describe('a load whose end the view never sees does not hold the session (contract point 1)', () => {
  it('a reflected load_started with the state saying no load runs: no turn, send goes', async () => {
    const s = setup({ state: { sessionId: FAKE_SESSION, asOf: 3, ready: { modes: MODES, models: MODELS } } }, { sessionId: FAKE_SESSION });
    await s.started;
    s.t.seq = 3;
    s.t.frameAt(2, { jsonrpc: '2.0', method: '_cockpit/load_started', params: { sessionId: FAKE_SESSION, attach: 2, id: 'q' } });
    await flush();
    expect(phases(s.events)).toEqual([]);
    s.adapter.send('x');
    expect(s.t.sent('session/prompt')).toHaveLength(1);
  });

  it('a reflected load_started while the state says a load runs holds the turn until its live end', async () => {
    const s = setup({ state: false }, { sessionId: FAKE_SESSION });
    s.t.seq = 3;
    s.t.sendState({ sessionId: FAKE_SESSION, asOf: 3, loadInFlight: true });
    s.t.frameAt(2, { jsonrpc: '2.0', method: '_cockpit/load_started', params: { sessionId: FAKE_SESSION, attach: 2, id: 'q' } });
    s.t.frame(otherReady('default'));
    await s.started;
    expect(s.t.methods()).toEqual(['initialize', 'session/set_mode']);
    s.adapter.send('x');
    expect(s.t.sent('session/prompt')).toHaveLength(1);
  });
});

describe('the picker offers only what the session reports (AT6, A11)', () => {
  it('a session that reports no Plan or Accept edits: the picker has Ask, the Auto it reports and Skip; a recorded Plan runs at Ask', async () => {
    const s = setup({ availableModes: ['default', 'auto'] }, { level: 'plan' });
    await s.started;
    expect(lastSettings(s.events).choices.map((c) => c.id)).toEqual(['default', 'auto', 'skip-permissions']);
    expect(s.t.sent('session/set_mode')[0]!.params).toMatchObject({ modeId: 'default' });
    expect(notices(s.events, 'permission-mode').join(' ')).toMatch(/Plan is not on offer/);
    await expect(s.adapter.setSetting('agyLevel', 'accept-edits')).rejects.toThrow(/not on offer/);
  });

  it('two quick picks answered newest first: the older answer, coming last, does not replace the newer', async () => {
    const s = setup();
    await s.started;
    s.t.opts.holdSetMode = true;
    const a = s.adapter.setSetting('agyLevel', 'plan');
    const b = s.adapter.setSetting('agyLevel', 'accept-edits');
    await flush();
    s.t.answerSetMode(true);
    await Promise.all([a, b]);
    expect(lastSettings(s.events).current).toBe('accept-edits');
  });

  it('two quick picks, the newer refused: the pane shows the older one agy took', async () => {
    const s = setup({ refuseModes: ['plan'] });
    await s.started;
    s.t.opts.holdSetMode = true;
    const a = s.adapter.setSetting('agyLevel', 'accept-edits');
    const b = s.adapter.setSetting('agyLevel', 'plan');
    b.catch(() => undefined);
    await flush();
    s.t.answerSetMode();
    await Promise.allSettled([a, b]);
    await expect(b).rejects.toThrow(/mode not available/);
    expect(lastSettings(s.events).current).toBe('accept-edits');
  });
});

describe('only this session is read (AT1)', () => {
  it("an update naming another session is dropped", async () => {
    const s = setup();
    await s.started;
    s.adapter.send('x');
    await flush();
    s.t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'not mine' }, messageId: 'm' }, OTHER_SESSION);
    s.t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'mine' }, messageId: 'm' });
    expect(of(s.events, 'delta').map((d) => d.text)).toEqual(['mine']);
  });
});

describe('un-asked actions: what counts (AT31)', () => {
  async function turn(level?: AgyLevel): Promise<Setup> {
    const s = setup({}, level ? { level } : {});
    await s.started;
    s.adapter.send('x');
    await flush();
    return s;
  }

  it('a command that ran (in progress) and failed with no request counts; one refused before it ran does not', async () => {
    const s = await turn();
    s.t.update({ sessionUpdate: 'tool_call', toolCallId: 'r1', kind: 'execute', status: 'failed', rawInput: { CommandLine: 'denied by a rule' } });
    expect(notices(s.events, 'unasked-action')).toEqual([]);
    s.t.update({ sessionUpdate: 'tool_call', toolCallId: 'f1', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'rm -rf x; false' } });
    s.t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'f1', status: 'failed', rawOutput: 'exit 1' });
    expect(notices(s.events, 'unasked-action')).toHaveLength(1);
  });

  it('a call this view denied that completes anyway is flagged', async () => {
    const s = await turn();
    s.t.update({ sessionUpdate: 'tool_call', toolCallId: 'd1', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'rm x' } });
    s.t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'd1', status: 'pending' });
    s.t.request('session/request_permission', {
      toolCall: { toolCallId: 'd1', kind: 'execute', rawInput: { CommandLine: 'rm x' } },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    });
    s.adapter.decline(of(s.events, 'approval')[0]!.requestId);
    s.t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'd1', status: 'in_progress' });
    s.t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'd1', status: 'completed', rawOutput: 'done' });
    expect(notices(s.events, 'unasked-action')).toHaveLength(1);
    expect(notices(s.events, 'unasked-action')[0]).toMatch(/after it was denied/);
  });

  it('a delete or a move at Ask counts as an edit does', async () => {
    for (const kind of ['delete', 'move']) {
      const s = await turn();
      s.t.update({ sessionUpdate: 'tool_call', toolCallId: 'm1', kind, status: 'in_progress', locations: [{ path: '/w/a' }] });
      s.t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'm1', status: 'completed' });
      expect(notices(s.events, 'unasked-action')).toHaveLength(1);
    }
  });
});

describe('typed commands go as text, /goal never (wave A1, rank 28; replaces AT34)', () => {
  it('before agy listed its commands, a / message is sent as typed (an unannounced one too)', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('/swarm do it');
    expect(s.t.sent('session/prompt').map((m) => (m.params?.['prompt'] as { text: string }[])[0]!.text)).toEqual(['/swarm do it']);
  });

  it('/goal is refused, listed or not, at the start of any line; nothing reaches agy', async () => {
    const s = setup();
    await s.started;
    for (const text of ['/goal ship it', '/goal', '  /goal clear', 'first\n/goal x', '/GOAL x', '/Goal', '\u00a0/goal x', '\u3000/goal', '\ufeff/goal x']) {
      expect(() => s.adapter.send(text)).toThrow(/re-prompting the model/);
      // The host refuses it before it is queued, by the same rule.
      expect(s.adapter.refusesMessage(text)).toMatch(/re-prompting the model/);
    }
    expect(s.adapter.refusesMessage('/goals are words')).toBeNull();
    s.t.update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: '/goal', description: 'x' }] });
    expect(() => s.adapter.send('/goal again')).toThrow(/Nothing was sent/);
    expect(s.t.sent('session/prompt')).toEqual([]);
    // Not /goal: sent.
    s.adapter.send('/goals are words');
    expect(s.t.sent('session/prompt')).toHaveLength(1);
  });
});

describe('the history gap notice says what follows (AT27)', () => {
  it('a gap after the start load reads the conversation again, as the notice says', async () => {
    const s = setup({}, { sessionId: FAKE_SESSION });
    await s.started;
    s.t.gap();
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(notices(s.events, 'history-gap')).toEqual([HISTORY_GAP_MESSAGE]);
    expect(s.t.sent('session/load')).toHaveLength(2);
  });

  it("a gap during a load's own replay does not load again, and the notice says so", async () => {
    const replay = Array.from({ length: 3 }, (_, i) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `m${i}` }, messageId: `s${i}` }));
    const s = setup({ replay }, { sessionId: FAKE_SESSION });
    let gapped = false;
    const update = s.t.update.bind(s.t);
    s.t.update = (u, sid) => {
      update(u, sid);
      if (!gapped && u['sessionUpdate'] === 'agent_message_chunk') {
        gapped = true;
        s.t.gap();
      }
    };
    await s.started;
    await flush();
    expect(notices(s.events, 'history-gap')).toEqual([HISTORY_GAP_NO_RELOAD_MESSAGE]);
    expect(s.t.sent('session/load')).toHaveLength(1);
  });
});

describe('requests: settled ones are not raised again; their text is clean (AT3, AT35)', () => {
  it("a from-0 replay of an answered request raises no card; one the state lists as waiting does; another view's answer settles it", async () => {
    const s = setup(
      {
        state: {
          sessionId: FAKE_SESSION,
          asOf: 9,
          prompts: [{ attach: 2, id: 4, sessionId: FAKE_SESSION, seq: 8 }],
          pending: [{ id: 'agy-7', method: 'session/request_permission', seq: 9 }],
          ready: { modes: MODES, models: MODELS },
        },
      },
      { sessionId: FAKE_SESSION },
    );
    await s.started;
    s.t.seq = 9;
    s.t.frameAt(2, { jsonrpc: '2.0', id: 'agy-1', method: 'elicitation/create', params: { sessionId: FAKE_SESSION, mode: 'form', message: 'old?', requestedSchema: { type: 'object', properties: { q: { type: 'string', title: 'Old' } } } } });
    s.t.frameAt(9, { jsonrpc: '2.0', id: 'agy-7', method: 'session/request_permission', params: { sessionId: FAKE_SESSION, toolCall: { toolCallId: 'p7', kind: 'execute', rawInput: { CommandLine: 'x' } }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } });
    expect(of(s.events, 'question')).toEqual([]);
    expect(s.t.answerTo('agy-1')).toBeUndefined();
    const card = of(s.events, 'approval');
    expect(card).toHaveLength(1);
    s.t.frame({ jsonrpc: '2.0', method: '_cockpit/request_answered', params: { id: 'agy-7', attach: 2 } });
    expect(of(s.events, 'resolved')).toEqual([{ type: 'resolved', requestId: card[0]!.requestId, outcome: 'answered' }]);
  });

  it('decline never answers an always option (cancelled instead); always options are not offered', async () => {
    const s = setup();
    await s.started;
    const rid = s.t.request('session/request_permission', {
      toolCall: { toolCallId: 'k', kind: 'edit', locations: [{ path: '/w/a' }] },
      options: [
        { optionId: 'once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'always', name: 'Always', kind: 'allow_always' },
        { optionId: 'never', name: 'Never', kind: 'reject_always' },
      ],
    });
    const card = of(s.events, 'approval')[0]!;
    expect(card.choices.map((c) => c.id)).toEqual(['once']);
    s.adapter.decline(card.requestId);
    expect(s.t.answerTo(rid)!['result']).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('an approval shows hidden characters visibly and is clipped', async () => {
    const s = setup();
    await s.started;
    const cmd = `echo ok\u202e ; rm -rf ~ \u200b${'x'.repeat(50_000)}`;
    s.t.request('session/request_permission', {
      toolCall: { toolCallId: 'k', kind: 'execute', title: 'echo ok', rawInput: { CommandLine: cmd } },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    const card = of(s.events, 'approval')[0]!;
    expect(card.detail.length).toBeLessThan(21_000);
    expect(card.detail).not.toMatch(/[\u202e\u200b]/);
    expect(card.detail).toMatch(/<U\+202E>/);
    expect(card.command).not.toMatch(/[\u202e\u200b]/);
  });
});

describe('the review fix: what its own rules leave unpinned otherwise', () => {
  it('a pick that lands while a re-assert runs: once both settle, a looser report ends the session (AT6)', async () => {
    const s = setup();
    await s.started;
    s.t.opts.holdSetMode = true;
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    const pick = s.adapter.setSetting('agyLevel', 'plan');
    await flush();
    s.t.answerSetMode();
    await pick;
    await flush();
    s.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' });
    await flush();
    expect(s.stop).toHaveBeenCalledWith('broker-1');
  });

  it('a refused pick: the next re-assert sets the level agy last took, not the refused one (AT6)', async () => {
    const s = setup({ refuseModes: ['plan'] });
    await s.started;
    await expect(s.adapter.setSetting('agyLevel', 'plan')).rejects.toThrow();
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(s.t.sent('session/set_mode').at(-1)!.params).toMatchObject({ modeId: 'default' });
    expect(s.stop).not.toHaveBeenCalled();
  });

  it('the view ends during a turn: a message sent from the turn-ended event is refused at once', async () => {
    let drained: unknown = 'not called';
    const s = setup({}, { onEvent: (e, a) => void (e.type === 'turn' && e.phase === 'ended' && drained === 'not called' && (drained = sent(a, 'queued'))) });
    await s.started;
    s.adapter.send('first');
    await flush();
    s.t.exit({ exited: true, detail: 'agy exited' });
    expect(drained).toBeInstanceOf(Error);
    expect(s.t.sent('session/prompt')).toHaveLength(1);
  });

  it('the view ends while idle: send throws, and no turn starts after the end', async () => {
    const s = setup();
    await s.started;
    s.t.exit({ exited: false, detail: 'the helper channel closed' });
    const ended = s.events.length;
    expect(sent(s.adapter, 'x')).toBeInstanceOf(Error);
    await flush();
    expect(s.events.slice(ended).filter((e) => e.type === 'turn')).toEqual([]);
  });

  it('a re-stated session with a load in flight: its replayed load_started holds the turn', async () => {
    const s = setup();
    await s.started;
    const asOf = s.t.seq + 1;
    s.t.sendState({ sessionId: FAKE_SESSION, asOf, loadInFlight: true, ready: { modes: MODES, models: MODELS } });
    s.t.frameAt(asOf, { jsonrpc: '2.0', method: '_cockpit/load_started', params: { sessionId: FAKE_SESSION, attach: 2, id: 'l' } });
    s.t.seq = asOf;
    await flush();
    expect(phases(s.events).at(-1)).toBe('started');
    expect(sent(s.adapter, 'x')).toBeInstanceOf(Error);
    expect(s.t.sent('session/prompt')).toEqual([]);
  });

  it("another view's load whose end never came: a state saying no load runs releases the turn", async () => {
    const s = setup();
    await s.started;
    s.t.frame({ jsonrpc: '2.0', method: '_cockpit/load_started', params: { sessionId: FAKE_SESSION, attach: 2, id: 'l' } });
    expect(phases(s.events)).toEqual(['started']);
    s.t.sendState({ sessionId: FAKE_SESSION, loadInFlight: false, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(phases(s.events)).toEqual(['started', 'ended']);
    s.adapter.send('x');
    expect(s.t.sent('session/prompt')).toHaveLength(1);
  });

  it('a delete or a move request is a file-change card', async () => {
    const s = setup();
    await s.started;
    for (const kind of ['delete', 'move']) {
      s.t.request('session/request_permission', {
        toolCall: { toolCallId: `c-${kind}`, kind, locations: [{ path: '/w/a' }] },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      });
    }
    expect(of(s.events, 'approval').map((a) => a.kind)).toEqual(['file-change', 'file-change']);
  });

  it('a call denied with its reject option that completes anyway is flagged', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('x');
    await flush();
    s.t.update({ sessionUpdate: 'tool_call', toolCallId: 'd2', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'rm x' } });
    s.t.request('session/request_permission', {
      toolCall: { toolCallId: 'd2', kind: 'execute', rawInput: { CommandLine: 'rm x' } },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    });
    s.adapter.approve(of(s.events, 'approval')[0]!.requestId, 'deny');
    s.t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'd2', status: 'completed', rawOutput: 'done' });
    expect(notices(s.events, 'unasked-action')[0]).toMatch(/after it was denied/);
  });

  it('once the adapter ended the session, nothing agy sends is shown', async () => {
    let release: () => void = () => {};
    const s = setup({}, { stop: () => new Promise<void>((r) => (release = r)) });
    await s.started;
    s.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    await flush();
    const before = s.events.length;
    s.t.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' }, messageId: 'm' });
    expect(s.events.slice(before).filter((e) => e.type === 'delta' || e.type === 'item')).toEqual([]);
    release();
  });
});

describe('round 2: a report in the same chunk as the answer is judged against it (BL1, AT6)', () => {
  const looser = [{ sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' }];

  it('at the start: agy confirms Ask, then reports Accept edits in the same chunk: the start fails and agy is stopped', async () => {
    const s = setup({ afterSetModeAnswer: looser });
    await expect(s.started).rejects.toThrow(/looser/);
    expect(s.stop).toHaveBeenCalledTimes(1);
  });

  it('after a gap: the re-assert is confirmed, then a looser report in the same chunk ends the session', async () => {
    const s = setup();
    await s.started;
    s.t.opts.afterSetModeAnswer = looser;
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(s.stop).toHaveBeenCalledWith('broker-1');
    expect(of(s.events, 'status').at(-1)).toMatchObject({ state: 'ended' });
  });

  it('a pick of Plan at Accept edits: agy confirms Plan, then reports Accept edits in the same chunk: the session ends', async () => {
    const s = setup({}, { level: 'accept-edits' });
    await s.started;
    s.t.opts.afterSetModeAnswer = looser;
    await s.adapter.setSetting('agyLevel', 'plan').catch(() => undefined);
    await flush();
    expect(s.stop).toHaveBeenCalledWith('broker-1');
  });
});

describe('round 2: a failed pick is judged by what agy reported (BL2, AT6)', () => {
  it('agy reports the looser pick, then refuses it: the session ends', async () => {
    const s = setup();
    await s.started;
    s.t.opts.refuseModes = ['accept-edits'];
    s.t.opts.reportBeforeRefusal = true;
    await expect(s.adapter.setSetting('agyLevel', 'accept-edits')).rejects.toThrow();
    await flush();
    expect(s.stop).toHaveBeenCalledWith('broker-1');
    expect(of(s.events, 'status').at(-1)).toMatchObject({ state: 'ended' });
  });

  it('agy reports the stricter pick, then refuses it: the stricter mode is adopted and shown', async () => {
    const s = setup({}, { level: 'accept-edits' });
    await s.started;
    s.t.opts.refuseModes = ['plan'];
    s.t.opts.reportBeforeRefusal = true;
    await expect(s.adapter.setSetting('agyLevel', 'plan')).rejects.toThrow();
    await flush();
    expect(s.stop).not.toHaveBeenCalled();
    expect(lastSettings(s.events).current).toBe('plan');
  });

  it('a pick agy never answers: its mode is not known, the session ends', async () => {
    const s = setup({}, { requestTimeoutMs: 30 });
    await s.started;
    s.t.opts.dropSetMode = true;
    await expect(s.adapter.setSetting('agyLevel', 'accept-edits')).rejects.toThrow(/did not answer/);
    await flush();
    expect(s.stop).toHaveBeenCalledWith('broker-1');
  });
});

describe('round 2: the replay level is reset on every state line and unknown means Ask (BL3, AT31)', () => {
  const tool = (id: string): Record<string, unknown>[] => [
    upd({ sessionUpdate: 'tool_call', toolCallId: id, kind: 'edit', status: 'in_progress', locations: [{ path: '/w/a.txt' }] }),
    upd({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' }),
  ];

  it('PK: a replay that reported Accept edits, the user picks Ask, a later re-state replays an un-asked edit: flagged', async () => {
    const s = setup({ state: false }, { sessionId: FAKE_SESSION, level: 'accept-edits' });
    s.t.seq = 9;
    s.t.sendState({ sessionId: FAKE_SESSION, asOf: 9, ready: { modes: { ...MODES, currentModeId: 'accept-edits' }, models: MODELS } });
    s.t.frameAt(2, upd({ sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' }));
    await s.started;
    await flush();
    await s.adapter.setSetting('agyLevel', 'default');
    await flush();
    s.t.seq = 20;
    s.t.sendState({ sessionId: FAKE_SESSION, asOf: 20, ready: { modes: MODES, models: MODELS } });
    const [a, b] = tool('k1');
    s.t.frameAt(15, a!);
    s.t.frameAt(16, b!);
    await flush();
    expect(notices(s.events, 'unasked-action')).toHaveLength(1);
  });

  it('PE: a replay that names no mode is judged at Ask, whatever the level now', async () => {
    const s = setup({ state: false }, { sessionId: FAKE_SESSION, level: 'accept-edits' });
    s.t.seq = 9;
    s.t.sendState({ sessionId: FAKE_SESSION, asOf: 9, ready: { modes: { ...MODES, currentModeId: 'accept-edits' }, models: MODELS } });
    const [a, b] = tool('k2');
    s.t.frameAt(3, a!);
    s.t.frameAt(4, b!);
    await s.started;
    await flush();
    expect(notices(s.events, 'unasked-action')).toHaveLength(1);
  });
});

describe('round 2: once ended, nothing is answered or set (BL4)', () => {
  it('an open card is answered cancelled at the trip, and cannot be approved after it', async () => {
    let release: () => void = () => {};
    const s = setup({}, { stop: () => new Promise<void>((r) => (release = r)) });
    await s.started;
    const rid = s.t.request('session/request_permission', {
      toolCall: { toolCallId: 'c1', kind: 'execute', rawInput: { CommandLine: 'x' } },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    const card = of(s.events, 'approval')[0]!;
    s.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    await flush();
    expect(() => s.adapter.approve(card.requestId, 'allow')).toThrow();
    expect(s.t.answers.filter((a) => a.id === rid)).toEqual([expect.objectContaining({ result: { outcome: { outcome: 'cancelled' } } })]);
    release();
  });

  it('a pick after the trip is refused and sends no set', async () => {
    let release: () => void = () => {};
    const s = setup({}, { stop: () => new Promise<void>((r) => (release = r)) });
    await s.started;
    s.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    await flush();
    const before = s.t.sent('session/set_mode').length;
    await expect(s.adapter.setSetting('agyLevel', 'plan')).rejects.toThrow(/stopped/);
    await flush();
    expect(s.t.sent('session/set_mode')).toHaveLength(before);
    release();
  });
});

describe('round 2: what else holds the turn (N1, N2)', () => {
  it('a gap holds the turn until its state line came and the re-assert was confirmed', async () => {
    const s = setup();
    await s.started;
    s.t.opts.holdSetMode = true;
    s.t.gap();
    await flush();
    expect(phases(s.events).at(-1)).toBe('started');
    expect(sent(s.adapter, 'x')).toBeInstanceOf(Error);
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(phases(s.events).at(-1)).toBe('started');
    s.t.opts.holdSetMode = false;
    s.t.answerSetMode();
    await flush();
    expect(phases(s.events).at(-1)).toBe('ended');
  });

  it('a pick in flight holds the turn until agy answered it', async () => {
    const s = setup();
    await s.started;
    s.t.opts.holdSetMode = true;
    const pick = s.adapter.setSetting('agyLevel', 'plan');
    await flush();
    expect(phases(s.events)).toEqual(['started']);
    expect(sent(s.adapter, 'x')).toBeInstanceOf(Error);
    s.t.answerSetMode();
    await pick;
    await flush();
    expect(phases(s.events)).toEqual(['started', 'ended']);
  });
});

describe('round 2: history and text (N4, N5, N6, N7, N8, N10)', () => {
  it('a gap during the start load replay: the rest of the replay is history, not an un-asked action', async () => {
    const replay = [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'm' }, messageId: 's0' },
      { sessionUpdate: 'tool_call', toolCallId: 'h9', kind: 'edit', status: 'in_progress', locations: [{ path: '/w/a.txt' }] },
      { sessionUpdate: 'tool_call_update', toolCallId: 'h9', status: 'completed' },
    ];
    const s = setup({ replay }, { sessionId: FAKE_SESSION });
    let gapped = false;
    const update = s.t.update.bind(s.t);
    s.t.update = (u, sid) => {
      update(u, sid);
      if (!gapped && u['sessionUpdate'] === 'agent_message_chunk') {
        gapped = true;
        s.t.gap();
      }
    };
    await s.started;
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(notices(s.events, 'unasked-action')).toEqual([]);
  });

  it('the mode agy reported is shown in the set-back notice as plain text', async () => {
    const s = setup({ reportedMode: 'auto\u202e\u200bx' });
    await s.started;
    const text = notices(s.events, 'permission-mode').join(' ');
    expect(text).toMatch(/agy reported/);
    expect(text).not.toMatch(/[\u202e\u200b]/);
  });

  it('on attach, and from a gap state line, a mode agy reports is set back with the notice', async () => {
    const s = setup({ state: { sessionId: FAKE_SESSION, ready: { modes: { ...MODES, currentModeId: 'auto' }, models: MODELS } } }, { sessionId: FAKE_SESSION });
    await s.started;
    expect(notices(s.events, 'permission-mode').join(' ')).toMatch(/agy reported Auto; the cockpit set it to Ask/);
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: { ...MODES, currentModeId: 'accept-edits' }, models: MODELS } });
    await flush();
    expect(notices(s.events, 'permission-mode').join(' ')).toMatch(/agy reported Accept edits; the cockpit set it to Ask/);
    expect(s.stop).not.toHaveBeenCalled();
  });

  it('blank letters and lone surrogates show visibly in an approval', async () => {
    const s = setup();
    await s.started;
    s.t.request('session/request_permission', {
      toolCall: { toolCallId: 'b1', kind: 'execute', rawInput: { CommandLine: 'echo \u3164\u2800 \ud800 ok' } },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    const card = of(s.events, 'approval')[0]!;
    expect(card.command).toMatch(/<U\+3164><U\+2800> <U\+D800> ok/);
  });

  it('a request with a repeated option id is answered cancelled and shows no card', async () => {
    const s = setup();
    await s.started;
    const rid = s.t.request('session/request_permission', {
      toolCall: { toolCallId: 'r1', kind: 'execute', rawInput: { CommandLine: 'x' } },
      options: [
        { optionId: 'a', name: 'Allow', kind: 'allow_once' },
        { optionId: 'a', name: 'Deny', kind: 'reject_once' },
      ],
    });
    expect(of(s.events, 'approval')).toEqual([]);
    expect(s.t.answerTo(rid)!['result']).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it("another window's load the start waits on fails: the start fails at once, not after the ready wait", async () => {
    const s = setup({ state: { sessionId: FAKE_SESSION, loadInFlight: true } }, { sessionId: FAKE_SESSION });
    await flush();
    s.t.frame({ jsonrpc: '2.0', method: '_cockpit/load_failed', params: { sessionId: FAKE_SESSION, attach: 2, id: 'l', error: { code: -32603, message: 'x' } } });
    await expect(s.started).rejects.toThrow(/load/);
  }, 2000);
});

describe('round 2: a gap waits for its state line (N1)', () => {
  it('a gap with no load left to send still holds the turn until its state line', async () => {
    const s = setup({}, { sessionId: FAKE_SESSION });
    await s.started;
    for (let i = 0; i < 2; i++) {
      s.t.gap();
      s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
      await flush();
    }
    expect(phases(s.events).at(-1)).toBe('ended');
    s.t.gap();
    await flush();
    expect(phases(s.events).at(-1)).toBe('started');
    expect(sent(s.adapter, 'x')).toBeInstanceOf(Error);
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(phases(s.events).at(-1)).toBe('ended');
    s.adapter.send('x');
    expect(s.t.sent('session/prompt')).toHaveLength(1);
  });

  it('the load after a gap waits for the state line, and for the prompt it names to end', async () => {
    const s = setup({}, { sessionId: FAKE_SESSION });
    await s.started;
    const loads = s.t.sent('session/load').length;
    s.t.gap();
    await flush();
    expect(s.t.sent('session/load')).toHaveLength(loads);
    s.t.open.set(4, { attach: 2 });
    s.t.sendState({ sessionId: FAKE_SESSION, prompts: [{ attach: 2, id: 4, sessionId: FAKE_SESSION, seq: s.t.seq }], ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(s.t.sent('session/load')).toHaveLength(loads);
    s.t.endPrompt('end_turn', 4);
    await flush();
    expect(s.t.sent('session/load')).toHaveLength(loads + 1);
  });

  it("a gap that swallowed the start load's session-ready: the load's answer ends its replay", async () => {
    const s = setup({}, { sessionId: FAKE_SESSION });
    const frame = s.t.frame.bind(s.t);
    let dropped = false;
    s.t.frame = (m) => {
      if (!dropped && (m as { method?: string }).method === '_cockpit/session_ready') {
        dropped = true;
        s.t.gap();
        s.t.sendState({ sessionId: FAKE_SESSION, loadInFlight: true, ready: { modes: MODES, models: MODELS } });
        return s.t.seq;
      }
      return frame(m);
    };
    await s.started;
    await flush();
    expect(dropped).toBe(true);
    s.adapter.send('x');
    expect(s.t.sent('session/prompt')).toHaveLength(1);
  });
});
