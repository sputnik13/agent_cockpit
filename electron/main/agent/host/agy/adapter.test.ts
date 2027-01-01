// @vitest-environment node
/**
 * AgyAdapter over an in-memory stand-in for the helper's ACP proxy (`fakeAcpProxy.ts`) replaying recorded agy shapes
 * (fixtures/*.jsonl, placeholder content): no agy, no helper, no model (docs/design/agent-pane-controls.md AT1 to
 * AT8, AT27, AT31, AT32, AT34, AT35).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentLogEntry, AgentSetting } from '@shared/agent/types';
import { HostSession } from '../session';
import { EventLog } from '../log';
import { AGY_AUTO_DESCRIPTION, type AgyLevel } from '@shared/agent/agy';
import type { BrokerClient } from '../broker';
import type { StartOptions } from '../adapter';
import {
  AgyAdapter,
  GAP_LOADS_MAX,
  HISTORY_CAP,
  HISTORY_GAP_MESSAGE,
  HISTORY_GAP_NO_RELOAD_MESSAGE,
  isAgySessionGone,
  NO_STATE_MESSAGE,
  requestFacts,
  RESTART_NEEDED,
  SIGN_IN_MESSAGE,
  STRICT_FALLBACK_MESSAGE,
} from './adapter';
import { flush, of, startAgy } from './agyRig';
import { FAKE_DATA_DIR, FAKE_SESSION, FakeAcpProxy, MODELS, MODES, OTHER_SESSION, type FakeOptions } from './fakeAcpProxy';

type Line = { update?: Record<string, unknown>; request?: string; params?: Record<string, unknown> };
const fixture = (name: string, sid = FAKE_SESSION, data = FAKE_DATA_DIR): Line[] =>
  readFileSync(join(__dirname, 'fixtures', name), 'utf8')
    .replaceAll('{{SID}}', sid)
    .replaceAll('{{DATA}}', data)
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Line);

/** Push a fixture's updates and requests; returns the ids of agy's requests. */
function play(t: FakeAcpProxy, lines: Line[]): string[] {
  const ids: string[] = [];
  for (const l of lines) {
    if (l.update) t.update(l.update);
    else if (l.request) ids.push(t.request(l.request, l.params ?? {}));
  }
  return ids;
}

interface Setup {
  adapter: AgyAdapter;
  t: FakeAcpProxy;
  events: AgentEvent[];
  stop: ReturnType<typeof vi.fn>;
  started: Promise<void>;
}

function setup(
  opts: FakeOptions = {},
  start: { sessionId?: string; level?: AgyLevel; allowBypass?: boolean; strictFallback?: boolean; settleWaitMs?: number; stateTimeoutMs?: number } = {},
): Setup {
  const { adapter, t, events, stop, started } = startAgy(opts, start);
  return { adapter, t, events, stop, started };
}

const lastSettings = (events: AgentEvent[]): AgentSetting => of(events, 'settings').at(-1)!.settings[0]!;
const notices = (events: AgentEvent[], code?: string): string[] => of(events, 'notice').filter((n) => !code || n.code === code).map((n) => n.text);

describe('AgyAdapter start (AT6, AT8)', () => {
  it('a new session: initialize with no fs or terminal capabilities, session/new, then the mode is set before the start resolves', async () => {
    const s = setup();
    await s.started;
    expect(s.t.methods()).toEqual(['initialize', 'session/new', 'session/set_mode']);
    const init = s.t.sent('initialize')[0]!;
    expect(init['jsonrpc']).toBe('2.0');
    expect(init.params).toMatchObject({ protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } } });
    expect(JSON.stringify(init.params)).not.toMatch(/fs|terminal/);
    expect(s.t.sent('session/new')[0]!.params).toEqual({ cwd: '/w', mcpServers: [] });
    expect(s.t.sent('session/set_mode')[0]!.params).toEqual({ sessionId: FAKE_SESSION, modeId: 'default' });
    const session = of(s.events, 'session').at(-1)!;
    // The model as agy's `model` config option names it (wave A1), not one of `models`' model-with-effort ids.
    expect(session).toMatchObject({ sessionId: FAKE_SESSION, harness: 'agy', model: 'Gemini Neon' });
    expect(String(session.harness)).toBe('agy');
    expect(session.setup?.permissionMode).toBe('Ask');
  });

  it('the picker offers Plan, Ask, Accept edits, Auto (each only when the session reports it) and Skip permissions (A11)', async () => {
    const s = setup();
    await s.started;
    const setting = lastSettings(s.events);
    expect(setting.choices.map((c) => c.id)).toEqual(['plan', 'default', 'accept-edits', 'auto', 'skip-permissions']);
    expect(setting.current).toBe('default');
    expect(setting.choices.find((c) => c.id === 'skip-permissions')!.tone).toBe('danger');
    // Auto: the warning badge (`changed`), not danger, so the pane sends its pick with no confirm; what it does is said once.
    expect(setting.choices.find((c) => c.id === 'auto')).toEqual({ id: 'auto', label: 'Auto', description: AGY_AUTO_DESCRIPTION, tone: 'changed' });
    // Ask is the baseline: no badge, also now that a new session starts at Auto.
    expect(setting.choices.find((c) => c.id === 'default')).not.toHaveProperty('tone');
  });

  it('a session that does not report Auto does not offer it', async () => {
    const s = setup({ availableModes: ['plan', 'default', 'accept-edits'] });
    await s.started;
    expect(lastSettings(s.events).choices.map((c) => c.id)).toEqual(['plan', 'default', 'accept-edits', 'skip-permissions']);
    await expect(s.adapter.setSetting('agyLevel', 'auto')).rejects.toThrow(/Auto is not on offer for this session/);
    expect(s.t.sent('session/set_mode').map((m) => m.params?.['modeId'])).toEqual(['default']);
  });

  it('a recorded level is set at start; Plan the session does not report runs at Ask with a notice', async () => {
    const s = setup({}, { level: 'plan' });
    await s.started;
    expect(s.t.sent('session/set_mode')[0]!.params).toMatchObject({ modeId: 'plan' });
    expect(lastSettings(s.events).current).toBe('plan');
  });

  it('agy reporting Auto in its session answer is set back to the recorded mode, with a notice (AT6)', async () => {
    const s = setup({ reportedMode: 'auto' });
    await s.started;
    expect(s.t.sent('session/set_mode')[0]!.params).toMatchObject({ modeId: 'default' });
    expect(notices(s.events, 'permission-mode').join(' ')).toMatch(/agy reported Auto; the cockpit set it to Ask/);
    expect(s.events.some((e) => e.type === 'status')).toBe(false);
  });

  it('a session started at Auto (the shipped default) sets it with session/set_mode, never a config option, and shows Auto', async () => {
    const s = setup({}, { level: 'auto' });
    await s.started;
    expect(s.t.methods()).toEqual(['initialize', 'session/new', 'session/set_mode']);
    expect(s.t.sent('session/set_mode')[0]!.params).toEqual({ sessionId: FAKE_SESSION, modeId: 'auto' });
    expect(s.t.sent('session/set_config_option')).toEqual([]);
    expect(lastSettings(s.events).current).toBe('auto');
    expect(of(s.events, 'session').at(-1)!.setup?.permissionMode).toBe('Auto');
    expect(notices(s.events, 'permission-mode')).toEqual([]);
    // agy's own report of Auto (its `current_mode_update` after the set) is the mode asked for: the session goes on.
    s.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    expect(s.stop).not.toHaveBeenCalled();
    expect(s.events.some((e) => e.type === 'status' || e.type === 'error')).toBe(false);
  });

  it('Auto on a session that does not report it starts at Ask, with a notice that says so', async () => {
    const s = setup({ availableModes: ['plan', 'default', 'accept-edits'] }, { level: 'auto' });
    await s.started;
    expect(s.t.sent('session/set_mode').map((m) => m.params?.['modeId'])).toEqual(['default']);
    expect(lastSettings(s.events).current).toBe('default');
    expect(of(s.events, 'session').at(-1)!.setup?.permissionMode).toBe('Ask');
    expect(notices(s.events, 'permission-mode')).toEqual(['Auto is not on offer for this session (agy does not list it): it runs at Ask']);
  });

  it('Auto that agy refuses at start falls back to Ask with a notice; a helper too old to forward it says to update it', async () => {
    const s = setup({ refuseModes: ['auto'] }, { level: 'auto' });
    await s.started;
    expect(s.t.sent('session/set_mode').map((m) => m.params?.['modeId'])).toEqual(['auto', 'default']);
    expect(lastSettings(s.events).current).toBe('default');
    expect(notices(s.events, 'permission-mode').join(' ')).toMatch(/agy refused the Auto level \(mode not available\): the session runs at Ask/);
    const old = setup({ refuseModes: ['auto'], refuseModeMessage: 'the cockpit does not offer this mode' }, { level: 'auto' });
    await old.started;
    expect(old.t.sent('session/set_mode').map((m) => m.params?.['modeId'])).toEqual(['auto', 'default']);
    expect(lastSettings(old.events).current).toBe('default');
    expect(notices(old.events, 'permission-mode')).toEqual([
      "This host's helper is older than this app and cannot set the Auto level: the session runs at Ask. Reconnect the project to update it.",
    ]);
  });

  it('a mode agy refuses at start falls back to Ask with a notice', async () => {
    const s = setup({ refuseModes: ['accept-edits'] }, { level: 'accept-edits' });
    await s.started;
    expect(s.t.sent('session/set_mode').map((m) => m.params?.['modeId'])).toEqual(['accept-edits', 'default']);
    expect(notices(s.events, 'permission-mode').join(' ')).toMatch(/refused the Accept edits level/);
    expect(lastSettings(s.events).current).toBe('default');
  });

  it('the start does not resolve before agy confirmed the mode (no prompt is forwarded first)', async () => {
    const s = setup({ holdSetMode: true });
    let done = false;
    void s.started.then(() => (done = true));
    await flush();
    expect(done).toBe(false);
    expect(s.t.methods().at(-1)).toBe('session/set_mode');
    s.t.answerSetMode();
    await s.started;
    expect(done).toBe(true);
  });

  it('a record that cannot be read: Ask, with a notice', async () => {
    const s = setup({}, { strictFallback: true });
    await s.started;
    expect(notices(s.events)).toContain(STRICT_FALLBACK_MESSAGE);
    expect(s.t.sent('session/set_mode')[0]!.params).toMatchObject({ modeId: 'default' });
  });

  it('Skip permissions is shown from the launch flag alone, and a change is a restart', async () => {
    const s = setup({}, { allowBypass: true, level: 'default' });
    await s.started;
    expect(lastSettings(s.events).current).toBe('skip-permissions');
    expect(of(s.events, 'session').at(-1)!.setup?.permissionMode).toBe('Skip permissions');
    await expect(s.adapter.setSetting('agyLevel', 'default')).rejects.toThrow(RESTART_NEEDED);
    const t = setup({}, { level: 'skip-permissions' });
    await t.started;
    expect(lastSettings(t.events).current).toBe('default');
    expect(notices(t.events, 'permission-mode').join(' ')).toMatch(/runs without that flag/);
  });

  it('refuses an agy older than the floor or another protocol version, naming both versions (AT8)', async () => {
    const old = setup({ agyVersion: '1.5.2' });
    await expect(old.started).rejects.toThrow(/version 1\.5\.2 speaking ACP protocol version 1; the cockpit needs agy 1\.5\.30 or newer speaking protocol version 1/);
    const proto = setup({ protocolVersion: 2 });
    await expect(proto.started).rejects.toThrow(/protocol version 2/);
    expect(proto.t.methods()).toEqual(['initialize']);
  });

  it('a helper that sends no session state refuses the start', async () => {
    const s = setup({ state: false });
    await expect(s.started).rejects.toThrow(NO_STATE_MESSAGE);
    expect(s.t.methods()).toEqual([]);
  });

  it('not signed in: the sign-in text, and the helper stops agy (AT8)', async () => {
    const s = setup({ newError: { code: -32000, message: 'Authentication required' } });
    await expect(s.started).rejects.toThrow(SIGN_IN_MESSAGE);
    expect(s.stop).toHaveBeenCalledWith('broker-1');
  });

  it('sends a named Antigravity window back to the selected host and profile for sign-in', async () => {
    const stop = vi.fn(async () => {});
    const client = { stop, profileBound: true } as unknown as BrokerClient;
    const s = startAgy({ newError: { code: -32000, message: 'Authentication required' } }, { client });
    await expect(s.started).rejects.toThrow(/Open New agent, select this host and profile/u);
    expect(stop).toHaveBeenCalledWith('broker-1');
  });

  it('a recorded session: session/load, its replay, then the mode', async () => {
    const s = setup({ replay: fixture('load-replay.jsonl').map((l) => l.update!) }, { sessionId: FAKE_SESSION });
    await s.started;
    expect(s.t.methods()).toEqual(['initialize', 'session/load', 'session/set_mode']);
    expect(s.t.sent('session/load')[0]!.params).toEqual({ sessionId: FAKE_SESSION, cwd: '/w', mcpServers: [] });
    expect(of(s.events, 'reset')).toHaveLength(1);
    expect(of(s.events, 'user').map((e) => e.text)).toEqual(['Placeholder question.']);
    const items = of(s.events, 'item').map((e) => e.item);
    expect(items.some((i) => i.kind === 'command' && i.status === 'completed')).toBe(true);
    expect(items.some((i) => i.kind === 'message' && i.status === 'completed' && i.output === 'Placeholder answer.')).toBe(true);
    // A replayed un-asked command proves nothing about this view.
    expect(notices(s.events, 'unasked-action')).toEqual([]);
    expect(of(s.events, 'turn')).toEqual([]);
  });

  it('a load agy no longer has: the session-gone error main halts on', async () => {
    const s = setup({ loadError: { code: -32002, message: 'not found' } }, { sessionId: FAKE_SESSION });
    const err = await s.started.then(
      () => null,
      (e: unknown) => e,
    );
    expect(isAgySessionGone(err)).toBe(true);
  });

  it('a replay folds the newest 200 messages, with a notice counting the rest (AT27)', async () => {
    const replay = Array.from({ length: HISTORY_CAP + 5 }, (_, i) => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `m${i}` }, messageId: `step-${i}` }));
    const s = setup({ replay }, { sessionId: FAKE_SESSION });
    await s.started;
    const texts = of(s.events, 'delta').map((d) => d.text);
    expect(texts).toHaveLength(HISTORY_CAP);
    expect(texts[0]).toBe('m5');
    expect(texts.at(-1)).toBe(`m${HISTORY_CAP + 4}`);
    expect(notices(s.events, 'history-cap')).toEqual(['5 earlier messages of this conversation are not shown']);
  });

  it('attach to a live session: no new or load, the mode is set again', async () => {
    const s = setup({ state: { sessionId: FAKE_SESSION, ready: { sessionId: FAKE_SESSION, models: MODELS, modes: { ...MODES, currentModeId: 'auto' } } } }, { sessionId: FAKE_SESSION, level: 'plan' });
    await s.started;
    expect(s.t.methods()).toEqual(['initialize', 'session/set_mode']);
    expect(s.t.sent('session/set_mode')[0]!.params).toEqual({ sessionId: FAKE_SESSION, modeId: 'plan' });
  });

  it('attach while another view opens the session: waits for its session-ready frame, then sets the mode', async () => {
    const s = setup({ state: { loadInFlight: true, sessionId: FAKE_SESSION } }, { sessionId: FAKE_SESSION });
    await flush();
    expect(s.t.methods()).toEqual(['initialize']);
    s.t.frame({ jsonrpc: '2.0', method: '_cockpit/session_ready', params: { sessionId: FAKE_SESSION, method: 'session/load', attach: 2, id: 'x', models: MODELS, modes: MODES } });
    await s.started;
    expect(s.t.methods()).toEqual(['initialize', 'session/set_mode']);
  });
});

describe('AgyAdapter turns (AT1, AT5, AT34)', () => {
  it('a prompt: session/prompt, the turn runs until its prompt-ended frame, text streams as items', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('hello');
    expect(s.t.sent('session/prompt')[0]!.params).toEqual({ sessionId: FAKE_SESSION, prompt: [{ type: 'text', text: 'hello' }] });
    await flush();
    play(s.t, fixture('text-turn.jsonl'));
    expect(of(s.events, 'turn').map((e) => e.phase)).toEqual(['started']);
    // The host already published this view's own message.
    expect(of(s.events, 'user')).toEqual([]);
    expect(of(s.events, 'name').map((e) => e.name)).toEqual(['Placeholder title']);
    s.t.update({ sessionUpdate: 'session_info_update', title: `t\u202e${'y'.repeat(300)}` });
    const long = of(s.events, 'name').at(-1)!.name!;
    expect(long).toHaveLength(200);
    expect(long).not.toMatch(/\u202e/);
    s.t.endPrompt('end_turn');
    await flush();
    const turns = of(s.events, 'turn');
    expect(turns.map((e) => e.phase)).toEqual(['started', 'ended']);
    expect(turns[1]).toMatchObject({ outcome: 'ok' });
    const msg = of(s.events, 'item').filter((e) => e.item.kind === 'message').at(-1)!.item;
    expect(msg).toMatchObject({ status: 'completed', output: 'Placeholder answer.' });
    expect(of(s.events, 'item').some((e) => e.item.kind === 'reasoning')).toBe(true);
  });

  it("another view's prompt shows as a user message and holds the turn", async () => {
    const s = setup();
    await s.started;
    s.t.otherPrompt(7, 'from the other window');
    expect(of(s.events, 'user').map((e) => e.text)).toEqual(['from the other window']);
    expect(of(s.events, 'turn').map((e) => e.phase)).toEqual(['started']);
    s.t.endPrompt('cancelled', 7);
    expect(of(s.events, 'turn')[1]).toMatchObject({ phase: 'ended', outcome: 'interrupted' });
  });

  it('a frame the state already reflects does not open the prompt twice', async () => {
    const s = setup({ state: { sessionId: FAKE_SESSION, asOf: 5, prompts: [{ attach: 2, id: 9, sessionId: FAKE_SESSION, seq: 4 }], ready: { modes: MODES, models: MODELS } } });
    await s.started;
    s.t.seq = 5;
    s.t.frameAt(4, { jsonrpc: '2.0', method: '_cockpit/prompt_started', params: { sessionId: FAKE_SESSION, attach: 2, id: 9, prompt: [{ type: 'text', text: 'earlier' }] } });
    expect(of(s.events, 'turn').map((e) => e.phase)).toEqual(['started']);
    s.t.frame({ jsonrpc: '2.0', method: '_cockpit/prompt_ended', params: { sessionId: FAKE_SESSION, attach: 2, id: 9, stopReason: 'end_turn' } });
    expect(of(s.events, 'turn').map((e) => e.phase)).toEqual(['started', 'ended']);
  });

  it('a prompt the helper refuses before agy ends the turn failed', async () => {
    const s = setup({ promptError: { code: -32010, message: 'busy' } });
    await s.started;
    s.adapter.send('hello');
    await flush();
    expect(of(s.events, 'turn').at(-1)).toMatchObject({ phase: 'ended', outcome: 'failed' });
    expect(of(s.events, 'error').at(-1)!.message).toMatch(/did not take the message: busy/);
  });

  it('a turn that fails or stops at a limit says so', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('a');
    await flush();
    s.t.endPrompt('max_tokens');
    await flush();
    expect(notices(s.events, 'turn')).toEqual(['The answer was cut off: the model reached its output limit']);
    s.adapter.send('b');
    await flush();
    s.t.endPrompt('', undefined, { code: -32603, message: 'boom' });
    await flush();
    expect(of(s.events, 'turn').at(-1)).toMatchObject({ phase: 'ended', outcome: 'failed' });
  });

  it('a typed command agy announced is sent as typed (wave A1, rank 28; was refused in AT34)', async () => {
    const s = setup();
    await s.started;
    s.t.update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'x' }] });
    s.adapter.send('/compact now');
    expect(s.t.sent('session/prompt').map((m) => m.params?.['prompt'])).toEqual([[{ type: 'text', text: '/compact now' }]]);
  });

  it('interrupt: session/cancel and every waiting request answered cancelled (AT5)', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('x');
    await flush();
    const [rid] = play(s.t, fixture('asked-command.jsonl'));
    const card = of(s.events, 'approval')[0]!;
    await s.adapter.interrupt();
    expect(s.t.sent('session/cancel')[0]!.params).toEqual({ sessionId: FAKE_SESSION });
    expect(s.t.answerTo(rid!)!['result']).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(of(s.events, 'resolved')).toEqual([{ type: 'resolved', requestId: card.requestId, outcome: 'declined' }]);
  });

  it('stop only detaches: nothing is answered, agy keeps running', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('x');
    await flush();
    const [rid] = play(s.t, fixture('asked-command.jsonl'));
    await s.adapter.stop();
    expect(s.t.answerTo(rid!)).toBeUndefined();
    expect(s.t.closed).toBe(true);
    expect(s.stop).not.toHaveBeenCalled();
    expect(of(s.events, 'status')).toEqual([]);
  });

  it('stopSession cancels an open prompt, waits for its end, then the helper stops agy', async () => {
    const s = setup({ cancelEnds: true });
    await s.started;
    s.adapter.send('x');
    await flush();
    await s.adapter.stopSession();
    expect(s.t.methods()).toContain('session/cancel');
    expect(of(s.events, 'turn').at(-1)).toMatchObject({ phase: 'ended', outcome: 'interrupted' });
    expect(s.stop).toHaveBeenCalledWith('broker-1');
  });

  it('agy exiting ends the view with its last stderr', async () => {
    const s = setup();
    await s.started;
    s.t.raw(JSON.stringify({ type: 'broker_exit', stderr: 'placeholder failure' }));
    s.t.exit({ exited: true, detail: 'agy exited (1)' });
    expect(of(s.events, 'status').at(-1)).toEqual({ type: 'status', state: 'ended', detail: 'agy exited: placeholder failure' });
  });
});

describe('AgyAdapter requests (AT3, AT4, AT35)', () => {
  it('a permission request is a card; approve answers the chosen option', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('x');
    await flush();
    const [rid] = play(s.t, fixture('asked-command.jsonl'));
    const card = of(s.events, 'approval')[0]!;
    expect(card).toMatchObject({ kind: 'command', command: 'echo placeholder', choices: [{ id: 'allow', scope: 'once' }, { id: 'deny', scope: 'deny' }] });
    s.adapter.approve(card.requestId, 'allow');
    expect(s.t.answerTo(rid!)!['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'allow' } });
    play(s.t, fixture('asked-command-done.jsonl'));
    expect(notices(s.events, 'unasked-action')).toEqual([]);
  });

  it('decline answers the reject option', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('x');
    await flush();
    const [rid] = play(s.t, fixture('asked-command.jsonl'));
    s.adapter.decline(of(s.events, 'approval')[0]!.requestId);
    expect(s.t.answerTo(rid!)!['result']).toEqual({ outcome: { outcome: 'selected', optionId: 'deny' } });
  });

  it('a card is settled when its tool moves on (answered elsewhere), and every open card when the prompt ends (AT35)', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('x');
    await flush();
    play(s.t, fixture('asked-command.jsonl'));
    const first = of(s.events, 'approval')[0]!;
    play(s.t, fixture('asked-command-done.jsonl'));
    expect(of(s.events, 'resolved')).toEqual([{ type: 'resolved', requestId: first.requestId, outcome: 'answered' }]);
    play(s.t, fixture('question.jsonl'));
    const q = of(s.events, 'question')[0]!;
    s.t.endPrompt('end_turn');
    await flush();
    expect(of(s.events, 'resolved').at(-1)).toEqual({ type: 'resolved', requestId: q.requestId, outcome: 'declined' });
  });

  it('a form question: options map to their values, free text goes to the companion field', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('x');
    await flush();
    const [rid] = play(s.t, fixture('question.jsonl'));
    const q = of(s.events, 'question')[0]!;
    expect(q.questions[0]).toMatchObject({ id: 'q1', isOther: true, options: [{ label: 'First' }, { label: 'Second' }] });
    expect(q.questions).toHaveLength(1);
    s.adapter.answer(q.requestId, { q1: ['Second'] });
    expect(s.t.answerTo(rid!)!['result']).toEqual({ action: 'accept', content: { q1: '2' } });
    const [rid2] = play(s.t, fixture('question.jsonl'));
    s.adapter.answer(of(s.events, 'question')[1]!.requestId, { q1: ['my own'] });
    expect(s.t.answerTo(rid2!)!['result']).toEqual({ action: 'accept', content: { q1_other: 'my own' } });
    const [rid3] = play(s.t, fixture('question.jsonl'));
    s.adapter.decline(of(s.events, 'question')[2]!.requestId);
    expect(s.t.answerTo(rid3!)!['result']).toEqual({ action: 'decline' });
  });

  it("a request agy's Auto review escalated, for a command outside its sandbox, says both ahead of agy's own title", async () => {
    const s = setup({}, { level: 'auto' });
    await s.started;
    s.t.request('session/request_permission', {
      toolCall: { toolCallId: 'b1', kind: 'execute', title: 'Remove files', rawInput: { CommandLine: 'rm -rf build', BypassSandbox: true } },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
      _meta: { antigravity: { autoReview: { decision: 'escalated', mode: 'auto' } } },
    });
    const card = of(s.events, 'approval').at(-1)!;
    expect(card.title).toBe("[asks to run outside agy's sandbox; agy's Auto review: escalated] Remove files");
    // The command the hand-off types is agy's own, unchanged.
    expect(card.command).toBe('rm -rf build');
    expect(card.detail).toBe('rm -rf build');
    // A request that says neither is titled as before; a false or non-boolean flag is not a bypass.
    s.t.request('session/request_permission', {
      toolCall: { toolCallId: 'b2', kind: 'execute', title: 'List', rawInput: { CommandLine: 'ls', BypassSandbox: 'true' } },
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
    });
    expect(of(s.events, 'approval').at(-1)!.title).toBe('List');
    expect(requestFacts({ toolCall: { _meta: { antigravity: { autoReview: { decision: 'escalated\u202e\nx' } } } } }, { rawInput: {} })).toEqual([
      "agy's Auto review: escalated x",
    ]);
  });

  it('an option of an always kind is not offered (agy may keep it in its own settings); an unknown kind neither', async () => {
    const s = setup();
    await s.started;
    s.t.request('session/request_permission', {
      toolCall: { toolCallId: 'k1', kind: 'edit', title: 'Edit', locations: [{ path: '/w/a' }] },
      options: [
        { optionId: 'once', name: 'Allow', kind: 'allow_once' },
        { optionId: 'always', name: 'Always', kind: 'allow_always' },
        { optionId: 'no', name: 'Deny', kind: 'reject_once' },
        { optionId: 'odd', name: 'Odd', kind: 'something_else' },
      ],
    });
    expect(of(s.events, 'approval')[0]!.choices).toEqual([
      { id: 'once', label: 'Allow', scope: 'once' },
      { id: 'no', label: 'Deny', scope: 'deny' },
    ]);
    expect(() => s.adapter.approve(of(s.events, 'approval')[0]!.requestId, 'always')).toThrow(/not one of the choices/);
    expect(of(s.events, 'approval')[0]!.kind).toBe('file-change');
  });

  it('a view that attached after the request was raised gets the card from the ring, settled when the prompt ends (AT35)', async () => {
    const s = setup({ state: { sessionId: FAKE_SESSION, asOf: 3, prompts: [{ attach: 2, id: 4, sessionId: FAKE_SESSION, seq: 1 }], ready: { modes: MODES, models: MODELS } } });
    await s.started;
    s.t.seq = 3;
    s.t.frameAt(2, { jsonrpc: '2.0', id: 'agy-9', method: 'session/request_permission', params: { sessionId: FAKE_SESSION, toolCall: { toolCallId: 'r1', kind: 'execute', rawInput: { CommandLine: 'x' } }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }] } });
    const card = of(s.events, 'approval')[0]!;
    s.t.frame({ jsonrpc: '2.0', method: '_cockpit/prompt_ended', params: { sessionId: FAKE_SESSION, attach: 2, id: 4, stopReason: 'end_turn' } });
    expect(of(s.events, 'resolved')).toEqual([{ type: 'resolved', requestId: card.requestId, outcome: 'declined' }]);
  });

  it('nothing agy sends reaches the log: free text, payloads; unknown names are bounded (AT4, AT32)', async () => {
    const lines: string[] = [];
    const t = new FakeAcpProxy();
    const events: AgentEvent[] = [];
    const adapter = new AgyAdapter({ transport: () => t, version: async () => '1.6.1', debug: (l) => lines.push(l) });
    await adapter.start({ cwd: '/w', broker: { client: { stop: vi.fn() } as unknown as BrokerClient, id: 'b', from: 0, sessionId: '' } } as StartOptions, (e) => events.push(e));
    t.update({ sessionUpdate: 'x'.repeat(70), secret: 'PAYLOAD-1' });
    t.update({ sessionUpdate: 'brand_new_kind', secret: 'PAYLOAD-2' });
    t.request('brand/new', { secret: 'PAYLOAD-3' });
    const [rid] = play(t, fixture('question.jsonl'));
    adapter.answer(of(events, 'question')[0]!.requestId, { q1: ['FREE-TEXT-ANSWER'] });
    expect(t.answerTo(rid!)).toBeDefined();
    await adapter.stop();
    const log = lines.join('\n');
    expect(log).toMatch(/update:other/);
    expect(log).toMatch(/update:brand_new_kind/);
    expect(log).toMatch(/request:brand\/new/);
    expect(log).not.toMatch(/PAYLOAD|FREE-TEXT|Placeholder|x{65}/);
  });

  it('REL-007: options with equal titles get distinct labels and the answer carries the chosen value', async () => {
    const s = setup();
    await s.started;
    const schema = (opts: { const: string; title: string }[]) => ({ type: 'object', properties: { q1: { type: 'string', title: 'Pick', oneOf: opts } } });
    const rid = s.t.request('elicitation/create', { mode: 'form', toolCallId: 't1', message: 'm', requestedSchema: schema([{ const: 'a', title: 'Yes' }, { const: 'b', title: 'Yes\u200b' }]) });
    const q = of(s.events, 'question')[0]!;
    const labels = q.questions[0]!.options!.map((o) => o.label);
    expect(new Set(labels).size).toBe(2);
    s.adapter.answer(q.requestId, { q1: [labels[1]!] });
    expect(JSON.stringify(s.t.answerTo(rid))).toContain('"q1":"b"');
  });

  it('REL-007: options whose labels still clash refuse the question', async () => {
    const s = setup();
    await s.started;
    const rid = s.t.request('elicitation/create', { mode: 'form', requestedSchema: { type: 'object', properties: { q1: { type: 'string', oneOf: [{ const: 'a', title: 'Yes' }, { const: 'x', title: 'Yes (a)' }, { const: 'a', title: 'Yes' }] } } } });
    expect(s.t.answerTo(rid)!['result']).toEqual({ action: 'decline' });
    expect(of(s.events, 'question')).toEqual([]);
  });

  it('REL-007: a two-property form whose second property clashes is declined whole, with no question event', async () => {
    const s = setup();
    await s.started;
    const ok = { type: 'string', title: 'First', oneOf: [{ const: 'a', title: 'A' }, { const: 'b', title: 'B' }] };
    const clash = { type: 'string', title: 'Second', oneOf: [{ const: 'a', title: 'Yes' }, { const: 'x', title: 'Yes (b)' }, { const: 'b', title: 'Yes' }] };
    const rid = s.t.request('elicitation/create', { mode: 'form', toolCallId: 't1', message: 'm', requestedSchema: { type: 'object', properties: { q1: ok, q2: clash } } });
    expect(s.t.answerTo(rid)!['result']).toEqual({ action: 'decline' });
    expect(of(s.events, 'question')).toEqual([]);
  });

  it('REL-007: a clashing label is told apart by exactly "label (value)"; an invisible title shows the value', async () => {
    const s = setup();
    await s.started;
    const schema = { type: 'object', properties: { q1: { type: 'string', title: 'Pick', oneOf: [{ const: 'a', title: 'Yes' }, { const: 'b', title: 'Yes\u200b' }, { const: 'c', title: '\u200b' }] } } };
    s.t.request('elicitation/create', { mode: 'form', toolCallId: 't1', message: 'm', requestedSchema: schema });
    const q = of(s.events, 'question')[0]!;
    expect(q.questions[0]!.options!.map((o) => o.label)).toEqual(['Yes', 'Yes (b)', 'c']);
  });

  it('a question that is not a form is declined; an unknown request is answered method-not-found', async () => {
    const s = setup();
    await s.started;
    const a = s.t.request('elicitation/create', { mode: 'url', url: 'https://x.example' });
    expect(s.t.answerTo(a)!['result']).toEqual({ action: 'decline' });
    const b = s.t.request('fs/read_text_file', { path: '/etc/passwd' });
    expect(s.t.answerTo(b)!['error']).toMatchObject({ code: -32601 });
    expect(of(s.events, 'question')).toEqual([]);
  });
});

describe('AgyAdapter mode rule after the initial set (AT6)', () => {
  it('a looser mode agy reports by itself ends the session', async () => {
    const s = setup();
    await s.started;
    s.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' });
    await flush();
    expect(of(s.events, 'error').at(-1)!.message).toMatch(/looser than the Ask level/);
    expect(s.stop).toHaveBeenCalledWith('broker-1');
    expect(of(s.events, 'status').at(-1)).toMatchObject({ state: 'ended' });
  });

  it('an unknown mode is looser', async () => {
    const s = setup({}, { level: 'plan' });
    await s.started;
    s.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'yolo' });
    await flush();
    expect(s.stop).toHaveBeenCalled();
  });

  it('a stricter mode is adopted with a notice', async () => {
    const s = setup({}, { level: 'accept-edits' });
    await s.started;
    s.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' });
    expect(lastSettings(s.events).current).toBe('plan');
    expect(notices(s.events, 'permission-mode').join(' ')).toMatch(/stricter than Accept edits/);
    expect(s.stop).not.toHaveBeenCalled();
  });

  it('a pick sets the mode at once, Auto included; Skip is refused', async () => {
    const s = setup();
    await s.started;
    await s.adapter.setSetting('agyLevel', 'accept-edits');
    expect(s.t.sent('session/set_mode').at(-1)!.params).toMatchObject({ modeId: 'accept-edits' });
    expect(lastSettings(s.events).current).toBe('accept-edits');
    await expect(s.adapter.setSetting('agyLevel', 'skip-permissions')).rejects.toThrow(RESTART_NEEDED);
    await s.adapter.setSetting('agyLevel', 'auto');
    expect(s.t.sent('session/set_mode').at(-1)!.params).toEqual({ sessionId: FAKE_SESSION, modeId: 'auto' });
    expect(s.t.sent('session/set_config_option')).toEqual([]);
    expect(lastSettings(s.events).current).toBe('auto');
    expect(s.stop).not.toHaveBeenCalled();
  });

  it('the unrequested-mode rule with Auto: a session at Ask ends on an Auto report; one at Auto adopts a stricter report and ends on an unknown one', async () => {
    const ask = setup();
    await ask.started;
    ask.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
    await flush();
    expect(of(ask.events, 'error').at(-1)!.message).toMatch(/switched this session to Auto, which is looser than the Ask level/);
    expect(ask.stop).toHaveBeenCalled();

    const auto = setup({}, { level: 'auto' });
    await auto.started;
    auto.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' });
    expect(lastSettings(auto.events).current).toBe('accept-edits');
    expect(notices(auto.events, 'permission-mode').join(' ')).toMatch(/stricter than Auto/);
    expect(auto.stop).not.toHaveBeenCalled();

    const loose = setup({}, { level: 'auto' });
    await loose.started;
    loose.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'yolo' });
    await flush();
    expect(loose.stop).toHaveBeenCalled();
  });

  it('a pick agy refuses keeps the mode it had', async () => {
    const s = setup({ refuseModes: ['plan'] });
    await s.started;
    await expect(s.adapter.setSetting('agyLevel', 'plan')).rejects.toThrow(/mode not available/);
    expect(lastSettings(s.events).current).toBe('default');
  });

  it('an older pick answered late never overwrites a newer one', async () => {
    const s = setup();
    await s.started;
    s.t.opts.holdSetMode = true;
    const mark = s.events.length;
    const a = s.adapter.setSetting('agyLevel', 'plan');
    const b = s.adapter.setSetting('agyLevel', 'accept-edits');
    await flush();
    s.t.answerSetMode();
    await Promise.all([a, b]);
    expect(lastSettings(s.events).current).toBe('accept-edits');
    // The older answer was never shown, not even for a moment.
    expect(of(s.events.slice(mark), 'settings').map((e) => e.settings[0]!.current)).toEqual(['accept-edits']);
    expect(s.stop).not.toHaveBeenCalled();
  });

  it("another view's load or new session re-asserts the mode", async () => {
    const s = setup({}, { level: 'plan' });
    await s.started;
    const before = s.t.sent('session/set_mode').length;
    s.t.frame({ jsonrpc: '2.0', method: '_cockpit/session_ready', params: { sessionId: FAKE_SESSION, method: 'session/load', attach: 2, id: 'z', models: MODELS, modes: { ...MODES, currentModeId: 'auto' } } });
    await flush();
    expect(s.t.sent('session/set_mode').length).toBe(before + 1);
    expect(s.t.sent('session/set_mode').at(-1)!.params).toMatchObject({ modeId: 'plan' });
    expect(s.stop).not.toHaveBeenCalled();
  });
});

describe('AgyAdapter un-asked actions (AT31)', () => {
  async function turn(level?: AgyLevel, state?: FakeOptions['state']): Promise<Setup> {
    const s = setup(state === undefined ? {} : { state }, level ? { level } : {});
    await s.started;
    s.adapter.send('x');
    await flush();
    return s;
  }

  it('at Ask a command that completes with no request flags the level', async () => {
    const s = await turn();
    play(s.t, fixture('unasked-command.jsonl'));
    expect(notices(s.events, 'unasked-action')).toHaveLength(1);
    expect(notices(s.events, 'unasked-action')[0]).toMatch(/ran a command \(ls placeholder\) without asking, at the Ask level/);
    const setting = lastSettings(s.events);
    expect(setting.choices.find((c) => c.id === 'default')).toMatchObject({ label: "Ask: agy's own settings decide", tone: 'danger' });
    expect(of(s.events, 'session').at(-1)!.setup?.permissionMode).toBe("Ask: agy's own settings decide");
    play(s.t, fixture('unasked-command.jsonl').map((l) => JSON.parse(JSON.stringify(l).replaceAll('tc-2', 'tc-5')) as Line));
    expect(notices(s.events, 'unasked-action')).toHaveLength(1);
  });

  it('at Auto an action that ran with no request is Auto working as designed: nothing is flagged', async () => {
    const s = await turn('auto');
    play(s.t, fixture('unasked-command.jsonl'));
    s.t.update({ sessionUpdate: 'tool_call', toolCallId: 'tc-8', kind: 'edit', status: 'completed', locations: [{ path: '/w/a' }] });
    s.t.update({ sessionUpdate: 'tool_call', toolCallId: 'tc-9', kind: 'delete', status: 'completed', locations: [{ path: '/w/a' }] });
    expect(notices(s.events, 'unasked-action')).toEqual([]);
    expect(lastSettings(s.events).choices.find((c) => c.id === 'auto')).toMatchObject({ label: 'Auto', tone: 'changed' });
    expect(of(s.events, 'session').at(-1)!.setup?.permissionMode).toBe('Auto');
  });

  it("this session's own plan file is not counted; another session's is", async () => {
    const s = await turn('plan');
    play(s.t, fixture('plan-write.jsonl'));
    expect(notices(s.events, 'unasked-action')).toEqual([]);
    play(s.t, fixture('plan-write.jsonl', OTHER_SESSION).map((l) => JSON.parse(JSON.stringify(l).replaceAll('tc-3', 'tc-6')) as Line));
    expect(notices(s.events, 'unasked-action')).toHaveLength(1);
  });

  it('a path that leaves the brain directory through .. is counted', async () => {
    const s = await turn();
    play(s.t, fixture('plan-write.jsonl', `${FAKE_SESSION}/../${OTHER_SESSION}`));
    expect(notices(s.events, 'unasked-action')).toHaveLength(1);
  });

  it("agy's own settings file is counted", async () => {
    const s = await turn();
    s.t.update({ sessionUpdate: 'tool_call', toolCallId: 'tc-7', kind: 'edit', status: 'completed', locations: [{ path: `${FAKE_DATA_DIR}/settings.json` }] });
    expect(notices(s.events, 'unasked-action')).toHaveLength(1);
  });

  it('a helper that does not report the data directory gives no exclusion', async () => {
    const s = await turn(undefined, { dataDir: undefined });
    play(s.t, fixture('plan-write.jsonl'));
    expect(notices(s.events, 'unasked-action')).toHaveLength(1);
  });

  it('at Accept edits an edit is not counted, a command is', async () => {
    const s = await turn('accept-edits');
    s.t.update({ sessionUpdate: 'tool_call', toolCallId: 'tc-8', kind: 'edit', status: 'completed', locations: [{ path: '/w/a.txt' }] });
    expect(notices(s.events, 'unasked-action')).toEqual([]);
    play(s.t, fixture('unasked-command.jsonl'));
    expect(notices(s.events, 'unasked-action')).toHaveLength(1);
  });

  it('a call refused before it ran, an asked call and one whose start this view missed are not counted', async () => {
    const s = await turn();
    s.t.update({ sessionUpdate: 'tool_call', toolCallId: 'f1', kind: 'execute', status: 'failed' });
    s.t.update({ sessionUpdate: 'tool_call_update', toolCallId: 'missed', kind: 'execute', status: 'completed' });
    play(s.t, fixture('asked-command.jsonl'));
    play(s.t, fixture('asked-command-done.jsonl'));
    expect(notices(s.events, 'unasked-action')).toEqual([]);
  });
});

describe('AgyAdapter history gap (AT7, AT27)', () => {
  it('a gap resets the view; once no prompt is open one session/load reads it again, and holds the turn meanwhile', async () => {
    const s = setup({ replay: fixture('load-replay.jsonl').map((l) => l.update!) });
    await s.started;
    s.adapter.send('x');
    await flush();
    const own = s.t.sent('session/prompt')[0]!.id!;
    s.t.gap();
    expect(of(s.events, 'reset')).toHaveLength(1);
    expect(notices(s.events, 'history-gap')).toEqual([HISTORY_GAP_MESSAGE]);
    // The proxy states the session again after the gap: the prompt is still open, so nothing is read yet.
    s.t.sendState({ sessionId: FAKE_SESSION, prompts: [{ attach: 1, id: own, sessionId: FAKE_SESSION, seq: 1 }], ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(s.t.sent('session/load')).toEqual([]);
    s.t.endPrompt('end_turn');
    // The load holds the turn from the moment it is sent, so the host queues a message meanwhile.
    expect(of(s.events, 'turn').map((e) => e.phase)).toEqual(['started', 'ended', 'started']);
    expect(s.t.sent('session/load')).toHaveLength(1);
    await flush();
    expect(of(s.events, 'turn').map((e) => e.phase)).toEqual(['started', 'ended', 'started', 'ended']);
    // The gap's state and the load each set the mode again.
    expect(s.t.sent('session/set_mode').length).toBe(3);
    // At most GAP_LOADS_MAX loads per attach: a second gap reads it again, a third does not and says so.
    s.t.gap();
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(s.t.sent('session/load')).toHaveLength(GAP_LOADS_MAX);
    s.t.gap();
    s.t.sendState({ sessionId: FAKE_SESSION, ready: { modes: MODES, models: MODELS } });
    await flush();
    expect(s.t.sent('session/load')).toHaveLength(GAP_LOADS_MAX);
    expect(notices(s.events, 'history-gap')).toEqual([HISTORY_GAP_MESSAGE, HISTORY_GAP_MESSAGE, HISTORY_GAP_NO_RELOAD_MESSAGE]);
  });
});

describe('AgyAdapter allowlist (AT7)', () => {
  it('every adapter method writes only allowlisted methods', async () => {
    const s = setup({ cancelEnds: true }, { sessionId: FAKE_SESSION });
    await s.started;
    s.adapter.send('a');
    await flush();
    play(s.t, fixture('asked-command.jsonl'));
    s.adapter.approve(of(s.events, 'approval')[0]!.requestId, 'allow');
    play(s.t, fixture('question.jsonl'));
    s.adapter.decline(of(s.events, 'question')[0]!.requestId);
    await s.adapter.setSetting('agyLevel', 'plan');
    await s.adapter.setSetting('agyLevel', 'default');
    await s.adapter.interrupt();
    await flush();
    await Promise.allSettled([s.adapter.setModel('m'), s.adapter.rename(), s.adapter.mcpAction(), s.adapter.setSetting('agyLevel', 'skip-permissions')]);
    await s.adapter.stopSession();
    const allowed = new Set(['initialize', 'session/new', 'session/load', 'session/prompt', 'session/set_mode', 'session/cancel']);
    expect(s.t.methods().filter((m) => !allowed.has(m))).toEqual([]);
    expect(new Set(s.t.methods())).toEqual(new Set(['initialize', 'session/load', 'session/prompt', 'session/set_mode', 'session/cancel']));
  });
});

describe('AgyAdapter surface', () => {
  it('capabilities', () => {
    expect(new AgyAdapter().capabilities()).toMatchObject({
      approvals: true,
      interrupt: true,
      approveForSession: false,
      questions: true,
      steer: true,
      // Before the start agy announced no fork (it is offered only once `sessionCapabilities.fork` was).
      fork: false,
      resume: true,
      listSessions: false,
      commands: 'slash',
      mcpControl: false,
      // Before the start nothing announced images, and no broker searches files.
      images: false,
      fileMentions: false,
    });
  });

  it('probe: an agy under the floor is not available', async () => {
    await expect(new AgyAdapter({ version: async () => 'agy 1.5.29' }).probe()).resolves.toMatchObject({ available: false });
    await expect(new AgyAdapter({ version: async () => '1.6.1' }).probe()).resolves.toEqual({ available: true, version: '1.6.1' });
    await expect(new AgyAdapter({ version: async () => Promise.reject(new Error('ENOENT')) }).probe()).resolves.toMatchObject({ available: false });
  });

  it('rename and MCP are refused; a model before the start is refused', async () => {
    const a = new AgyAdapter();
    await expect(a.setModel('m')).rejects.toThrow(/starting/);
    await expect(a.rename()).rejects.toThrow(/do not support/);
    await expect(a.mcpAction()).rejects.toThrow(/do not support/);
  });
});

describe('AgyAdapter under the host session: queued messages sent together', () => {
  it('the queued messages are one session/prompt; Send all now adds them to the running turn as one second prompt (wave A2)', async () => {
    const t = new FakeAcpProxy();
    const client = { stop: vi.fn(async () => {}) } as unknown as BrokerClient;
    const adapter = new AgyAdapter({ transport: () => t, version: async () => '1.6.1', settleWaitMs: 50, stateTimeoutMs: 200 });
    const out: AgentLogEntry[] = [];
    const session = new HostSession(adapter, (e) => out.push(e), () => {}, new EventLog('e'));
    await session.start('/w', undefined, undefined, { client, id: 'broker-1', from: 0, sessionId: '' });
    const prompts = () => t.sent('session/prompt').map((m) => (m.params as { prompt: Array<{ text: string }> }).prompt.map((p) => p.text));
    await session.handle({ op: 'send', text: 'first' });
    await session.handle({ op: 'send', text: 'a' });
    await session.handle({ op: 'send', text: 'b' });
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: true, sent: 2 });
    expect(out.map((e) => e.event).filter((e) => e.type === 'queue').at(-1)).toMatchObject({ items: [] });
    await flush();
    t.endPrompt('end_turn');
    await flush();
    expect(prompts()).toEqual([['first'], ['a\nb']]);
    expect(out.flatMap((e) => (e.event.type === 'user' ? [e.event.text] : []))).toEqual(['first', 'a\nb']);
    await adapter.stop();
  });
});
