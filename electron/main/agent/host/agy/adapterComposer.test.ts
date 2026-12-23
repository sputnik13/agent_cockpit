// @vitest-environment node
/**
 * Wave A2 (docs/proposals/_active_agy-harness.md AT-A2-*): Send now (a second `session/prompt` during a turn), images in
 * a message and `@` file mentions as `resource_link` blocks, over the in-memory stand-in for the helper's ACP proxy
 * (`fakeAcpProxy.ts`), alone and under the host session. No agy, no helper, no model.
 */
import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent, AgentLogEntry, MentionSearch } from '@shared/agent/types';
import { AGY_GOAL_REFUSAL } from '@shared/agent/agy';
import { pngImage } from '@shared/agent/fixtures/images';
import type { BrokerClient } from '../broker';
import type { StartOptions } from '../adapter';
import { EventLog } from '../log';
import { HostSession, IMAGES_REFUSED, STEER_BUSY } from '../session';
import { AgyAdapter, fileUri, IMAGES_NOT_ANNOUNCED, MENTION_LINKS_MAX, mentionWords, NO_TURN_TO_STEER, STEER_HELD } from './adapter';
import { memoryAgyChoices, type AgyChoiceStore } from './choices';
import { FAKE_SESSION, FakeAcpProxy, MODELS, type FakeOptions } from './fakeAcpProxy';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise<void>((r) => setImmediate(r));
};

const FOUND: MentionSearch = {
  files: [
    { path: 'src/a.ts', dir: false },
    { path: 'src', dir: true },
    { path: 'my file.txt', dir: false },
    { path: '.env', dir: false },
    { path: '../outside.ts', dir: false },
    { path: '/etc/passwd', dir: false },
  ],
  truncated: false,
};

function brokerClient(found: MentionSearch = FOUND) {
  const files = vi.fn(async () => found);
  const client = { stop: vi.fn(async () => {}), files } as unknown as BrokerClient;
  return { client, files };
}

function setup(opts: FakeOptions = {}, more: { choices?: AgyChoiceStore; found?: MentionSearch } = {}) {
  const t = new FakeAcpProxy(opts);
  const events: AgentEvent[] = [];
  const { client, files } = brokerClient(more.found);
  const adapter = new AgyAdapter({ transport: () => t, version: async () => '1.6.1', settleWaitMs: 50, stateTimeoutMs: 200, choices: more.choices ?? memoryAgyChoices() });
  const so = { cwd: '/w', broker: { client, id: 'broker-1', from: 0, sessionId: '' } } as StartOptions;
  const started = adapter.start(so, (e) => events.push(e));
  started.catch(() => undefined);
  return { adapter, t, events, started, files };
}

async function hosted(opts: FakeOptions = {}) {
  const t = new FakeAcpProxy(opts);
  const { client, files } = brokerClient();
  const adapter = new AgyAdapter({ transport: () => t, version: async () => '1.6.1', settleWaitMs: 50, stateTimeoutMs: 200, choices: memoryAgyChoices() });
  const out: AgentLogEntry[] = [];
  const session = new HostSession(adapter, (e) => out.push(e), () => {}, new EventLog('e'));
  await session.start('/w', undefined, undefined, { client, id: 'broker-1', from: 0, sessionId: '' });
  const events = () => out.map((e) => e.event);
  const users = () => events().flatMap((e) => (e.type === 'user' ? [e.text] : []));
  const statuses = () => events().flatMap((e) => (e.type === 'status' ? [e.state] : []));
  const turns = () => events().flatMap((e) => (e.type === 'turn' ? [e.phase] : []));
  return { t, adapter, session, out, users, statuses, turns, files };
}

const of = <T extends AgentEvent['type']>(events: AgentEvent[], type: T): Extract<AgentEvent, { type: T }>[] =>
  events.filter((e): e is Extract<AgentEvent, { type: T }> => e.type === type);
const blocks = (t: FakeAcpProxy): Array<Array<Record<string, unknown>>> => t.sent('session/prompt').map((m) => m.params?.['prompt'] as Array<Record<string, unknown>>);
const texts = (t: FakeAcpProxy): string[] => blocks(t).map((b) => b.filter((x) => x['type'] === 'text').map((x) => x['text']).join(''));

describe('Send now: a second session/prompt during a turn (AT-A2-1, rank 31)', () => {
  it('goes into the running turn, resolves once agy has it, and the turn ends only when the last open prompt ended', async () => {
    const s = setup();
    await s.started;
    expect(s.adapter.capabilities().steer).toBe(true);
    s.adapter.send('first');
    await flush();
    await s.adapter.steer('and also this');
    expect(texts(s.t)).toEqual(['first', 'and also this']);
    const [first, second] = s.t.ownOpen();
    // The first prompt's answer carries no usage: the turn goes on, nothing ends, nothing is counted.
    s.t.endPrompt('end_turn', first);
    await flush();
    expect(of(s.events, 'turn').map((e) => e.phase)).toEqual(['started']);
    expect(of(s.events, 'usage')).toHaveLength(0);
    // The last one ends the turn once, with the turn's usage.
    s.t.endPromptWithUsage(second!, { inputTokens: 10, outputTokens: 5, totalTokens: 15 });
    await flush();
    expect(of(s.events, 'turn').map((e) => e.phase)).toEqual(['started', 'ended']);
    expect(of(s.events, 'turn').at(-1)).toMatchObject({ outcome: 'ok' });
    expect(of(s.events, 'usage').at(-1)).toMatchObject({ input: 10, output: 5 });
    // This view's own prompts are never shown again from their frames: the host publishes them.
    expect(of(s.events, 'user')).toHaveLength(0);
  });

  it('is refused with no turn running, while the level is being set, before this view’s own message reached agy, and for /goal', async () => {
    const s = setup({ holdSetMode: true });
    s.t.answerSetMode();
    await flush();
    s.t.answerSetMode();
    await s.started;
    await expect(s.adapter.steer('x')).rejects.toThrow(NO_TURN_TO_STEER);
    // Sent, but its "prompt started" frame has not come yet: the turn is held by it.
    s.adapter.send('first');
    await expect(s.adapter.steer('too soon')).rejects.toThrow(STEER_HELD);
    await flush();
    // A level change in flight: agy's level is not the confirmed one yet.
    const pick = s.adapter.setSetting('agyLevel', 'plan');
    await flush();
    await expect(s.adapter.steer('during the set')).rejects.toThrow(STEER_HELD);
    s.t.answerSetMode();
    await pick;
    await expect(s.adapter.steer('/goal finish it')).rejects.toThrow(AGY_GOAL_REFUSAL);
    await s.adapter.steer('now');
    expect(texts(s.t)).toEqual(['first', 'now']);
  });

  it('a prompt the helper refuses rejects the steer with why; the running turn goes on and no error is shown', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('first');
    await flush();
    s.t.nextPromptError = { code: -32013, message: 'too many requests are waiting for an answer' };
    await expect(s.adapter.steer('x')).rejects.toThrow(/agy did not take the message: too many requests/);
    expect(of(s.events, 'error')).toHaveLength(0);
    expect(of(s.events, 'turn').map((e) => e.phase)).toEqual(['started']);
    s.t.endPrompt();
    await flush();
    expect(of(s.events, 'turn').map((e) => e.phase)).toEqual(['started', 'ended']);
  });

  it('a steer still waiting when the adapter ends the session (agy switched to a looser mode) is refused', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('first');
    await flush();
    const steered = s.adapter.steer('late');
    s.t.update({ sessionUpdate: 'current_mode_update', currentModeId: 'accept-edits' });
    await expect(steered).rejects.toThrow(/looser/);
  });

  it('a steer still waiting when the view ends is refused', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('first');
    await flush();
    const steered = s.adapter.steer('late');
    s.t.exit({ exited: true, detail: 'agy exited' });
    await expect(steered).rejects.toThrow(/agy exited/);
  });

  it('under the host: Send now shows the steered message once, the run stays running past the first prompt’s end', async () => {
    const h = await hosted();
    await h.session.handle({ op: 'send', text: 'first' });
    await flush();
    await h.session.handle({ op: 'send', text: 'steered' });
    expect(await h.session.handle({ op: 'queue-send-now', queueId: 'q2' })).toEqual({ ok: true });
    expect(h.users()).toEqual(['first', 'steered']);
    const [first, second] = h.t.ownOpen();
    h.t.endPrompt('end_turn', first);
    await flush();
    expect(h.statuses().at(-1)).toBe('running');
    h.t.endPromptWithUsage(second!, { totalTokens: 3 });
    await flush();
    expect(h.statuses().at(-1)).toBe('idle');
    expect(h.turns()).toEqual(['started', 'ended']);
    expect(h.users()).toEqual(['first', 'steered']);
    await h.adapter.stop();
  });

  it('under the host: a second Send now while one is on its way is STEER_BUSY; Send all now leaves a command for its own turn', async () => {
    const h = await hosted();
    await h.session.handle({ op: 'send', text: 'first' });
    await flush();
    await h.session.handle({ op: 'send', text: 'a' });
    await h.session.handle({ op: 'send', text: 'b' });
    const one = h.session.handle({ op: 'queue-send-now', queueId: 'q2' });
    expect(await h.session.handle({ op: 'queue-send-now', queueId: 'q3' })).toEqual({ ok: false, error: STEER_BUSY });
    expect(await one).toEqual({ ok: true });
    await h.session.handle({ op: 'send', text: '/learn this' });
    // b goes into the running turn; the command waits and goes alone as the next turn.
    expect(await h.session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: true, sent: 1 });
    expect(texts(h.t)).toEqual(['first', 'a', 'b']);
    expect(await h.session.handle({ op: 'queue-send-all-now' })).toMatchObject({ ok: false, error: expect.stringContaining('command') });
    h.t.endPrompt();
    await flush();
    expect(texts(h.t)).toEqual(['first', 'a', 'b', '/learn this']);
    // /goal is never queued at all.
    expect(await h.session.handle({ op: 'send', text: '/goal x' })).toEqual({ ok: false, error: AGY_GOAL_REFUSAL });
    await h.adapter.stop();
  });

  it('under the host: a refused steer puts the message back in the queue and it goes as the next turn', async () => {
    const h = await hosted();
    await h.session.handle({ op: 'send', text: 'first' });
    await flush();
    await h.session.handle({ op: 'send', text: 'later' });
    h.t.nextPromptError = { code: -32014, message: 'params the cockpit never sends' };
    expect(await h.session.handle({ op: 'queue-send-now', queueId: 'q2' })).toMatchObject({ ok: false, error: expect.stringContaining('Could not add it to the running turn') });
    expect(h.users()).toEqual(['first']);
    h.t.endPrompt();
    await flush();
    expect(h.users()).toEqual(['first', 'later']);
    expect(texts(h.t)).toEqual(['first', 'later', 'later']);
    await h.adapter.stop();
  });
});

describe('Send now while something else holds the turn (AT-A2-1)', () => {
  const phases = (events: AgentEvent[]): string[] => of(events, 'turn').map((e) => e.phase);

  it('a ring gap: refused until its state line, while the level is set again, and until that re-assert has settled', async () => {
    const s = setup({ holdSetMode: true });
    s.t.answerSetMode();
    await flush();
    s.t.answerSetMode();
    await s.started;
    s.adapter.send('first');
    await flush();
    const [first] = s.t.ownOpen();
    s.t.gap();
    await expect(s.adapter.steer('x')).rejects.toThrow(STEER_HELD);
    s.t.sendState({ sessionId: FAKE_SESSION, prompts: [{ attach: s.t.attach, id: first!, sessionId: FAKE_SESSION, seq: 1 }] });
    await expect(s.adapter.steer('x')).rejects.toThrow(STEER_HELD);
    // agy answered the re-assert; its own settling has not run yet: still held.
    s.t.answerSetMode();
    await expect(s.adapter.steer('x')).rejects.toThrow(STEER_HELD);
    await flush();
    await s.adapter.steer('now');
    expect(texts(s.t)).toEqual(['first', 'now']);
  });

  it("a load's replay in flight", async () => {
    const s = setup();
    await s.started;
    s.adapter.send('first');
    await flush();
    s.t.frame({ jsonrpc: '2.0', method: '_cockpit/load_started', params: { sessionId: FAKE_SESSION, attach: 2, id: 9 } });
    await expect(s.adapter.steer('x')).rejects.toThrow(STEER_HELD);
  });

  it("the recorded model being set again after another view's load", async () => {
    const choices = memoryAgyChoices();
    choices.set(FAKE_SESSION, { model: 'gemini-carbon' });
    const s = setup({ holdConfig: true }, { choices });
    await s.started;
    s.adapter.send('first');
    await flush();
    s.t.frame({
      jsonrpc: '2.0',
      method: '_cockpit/session_ready',
      params: { sessionId: FAKE_SESSION, method: 'session/load', attach: 2, id: 9, models: MODELS, modes: s.t.modes(), configOptions: s.t.configOptions() },
    });
    await flush();
    expect(s.t.sent('session/set_config_option')).toHaveLength(1);
    await expect(s.adapter.steer('x')).rejects.toThrow(STEER_HELD);
    s.t.answerHeld();
    await flush();
    await s.adapter.steer('now');
    expect(texts(s.t)).toEqual(['first', 'now']);
  });

  it("the user's model pick in flight: Send now refused, and under the host a message waits for the pick", async () => {
    const s = setup({ holdConfig: true });
    await s.started;
    s.adapter.send('first');
    await flush();
    const pick = s.adapter.setModel('gemini-carbon');
    await expect(s.adapter.steer('x')).rejects.toThrow(STEER_HELD);
    s.t.answerHeld();
    await pick;
    await s.adapter.steer('now');
    expect(texts(s.t)).toEqual(['first', 'now']);

    const h = await hosted({ holdConfig: true });
    const picked = h.session.handle({ op: 'model', model: 'gemini-carbon' });
    await flush();
    expect(await h.session.handle({ op: 'send', text: 'after the pick' })).toMatchObject({ ok: true, note: expect.stringContaining('queued') });
    expect(h.t.sent('session/prompt')).toHaveLength(0);
    h.t.answerHeld();
    expect(await picked).toEqual({ ok: true });
    await flush();
    expect(texts(h.t)).toEqual(['after the pick']);
    await h.adapter.stop();
  });

  it("the first prompt's end while a steer waits keeps the turn; the steer's refusal then ends it", async () => {
    const s = setup();
    await s.started;
    s.adapter.send('first');
    await flush();
    const [first] = s.t.ownOpen();
    s.t.nextPromptError = { code: -32013, message: 'too many requests are waiting' };
    const steered = s.adapter.steer('x');
    s.t.endPrompt('end_turn', first);
    expect(phases(s.events)).toEqual(['started']);
    await expect(steered).rejects.toThrow(/agy did not take the message/);
    await flush();
    expect(phases(s.events)).toEqual(['started', 'ended']);
    expect(of(s.events, 'turn').at(-1)).toMatchObject({ outcome: 'ok' });
  });

  it("a first prompt that ended cancelled or failed while the steered one ran is the turn's outcome", async () => {
    for (const [end, outcome] of [
      [(t: FakeAcpProxy, id: string | number) => t.endPrompt('cancelled', id), 'interrupted'],
      [(t: FakeAcpProxy, id: string | number) => t.endPrompt('end_turn', id, { code: -32603, message: 'boom' }), 'failed'],
    ] as const) {
      const s = setup();
      await s.started;
      s.adapter.send('first');
      await flush();
      await s.adapter.steer('x');
      const [first, second] = s.t.ownOpen();
      end(s.t, first!);
      await flush();
      expect(phases(s.events)).toEqual(['started']);
      s.t.endPromptWithUsage(second!, { totalTokens: 1 });
      await flush();
      expect(of(s.events, 'turn').at(-1)).toMatchObject({ phase: 'ended', outcome, ...(outcome === 'failed' ? { error: expect.stringContaining('boom') } : {}) });
    }
  });
});

describe('images in a message (AT-A2-2, rank 33)', () => {
  it('not announced: no images capability, the adapter refuses them and the host refuses them before queueing', async () => {
    const s = setup();
    await s.started;
    expect(s.adapter.capabilities().images).toBe(false);
    expect(() => s.adapter.send('look', [pngImage()])).toThrow(IMAGES_NOT_ANNOUNCED);
    expect(s.t.sent('session/prompt')).toHaveLength(0);
    const h = await hosted();
    expect(await h.session.handle({ op: 'send', text: 'look', images: [pngImage()] })).toEqual({ ok: false, error: IMAGES_REFUSED });
    expect(h.t.sent('session/prompt')).toHaveLength(0);
    await h.adapter.stop();
  });

  it('announced: image blocks (data and type, nothing else) before the text, in a message and in a Send now', async () => {
    const s = setup({ images: true });
    await s.started;
    expect(s.adapter.capabilities().images).toBe(true);
    expect(of(s.events, 'session').at(-1)!.capabilities.images).toBe(true);
    const img = { ...pngImage('a.png'), thumbnail: 'data:image/png;base64,xx' };
    s.adapter.send('look', [img, pngImage('b.png')]);
    await flush();
    expect(blocks(s.t)[0]).toEqual([
      { type: 'image', data: img.data, mimeType: 'image/png' },
      { type: 'image', data: img.data, mimeType: 'image/png' },
      { type: 'text', text: 'look' },
    ]);
    await s.adapter.steer('and this', [pngImage()]);
    expect(blocks(s.t)[1]).toEqual([{ type: 'image', data: img.data, mimeType: 'image/png' }, { type: 'text', text: 'and this' }]);
    // A message of only images sends no empty text block.
    s.t.endPrompt();
    await flush();
    s.adapter.send('', [pngImage()]);
    expect(blocks(s.t)[2]).toEqual([{ type: 'image', data: img.data, mimeType: 'image/png' }]);
  });

  it("another view's message shows its images as placeholders, from a frame that holds no image data", async () => {
    const s = setup({ images: true });
    await s.started;
    s.t.open.set(7, { attach: 2 });
    s.t.frame({
      jsonrpc: '2.0',
      method: '_cockpit/prompt_started',
      params: { sessionId: s.t.sessionId, attach: 2, id: 7, prompt: [{ type: 'image', mimeType: 'image/png' }, { type: 'image', mimeType: 'image/x-evil' }, { type: 'text', text: 'see' }] },
    });
    expect(of(s.events, 'user').at(-1)).toEqual({ type: 'user', text: 'see', images: [{ mimeType: 'image/png' }, {}] });
  });
});

describe('@ file mentions as resource_link blocks (AT-A2-3, rank 36)', () => {
  it("searches through the helper's agent-files in the session's directory and offers only paths main would", async () => {
    const s = setup();
    await s.started;
    expect(s.adapter.capabilities().fileMentions).toBe(true);
    const found = await s.adapter.searchFiles('a');
    expect(s.files).toHaveBeenCalledWith('/w', 'a');
    expect(found).toEqual({ files: [{ path: 'src/a.ts', dir: false }, { path: 'src', dir: true }, { path: 'my file.txt', dir: false }], truncated: false });
    await expect(s.adapter.searchFiles('a b')).rejects.toThrow(/not a file name/);
  });

  it('a file the search offered goes as a resource_link after the text; a typed path, a directory and a refused path stay text', async () => {
    const s = setup();
    await s.started;
    await s.adapter.searchFiles('a');
    const text = 'read @src/a.ts and @"my file.txt", also @notes.md, @src/ @src and @.env; again @src/a.ts';
    s.adapter.send(text);
    await flush();
    expect(blocks(s.t)[0]).toEqual([
      { type: 'text', text },
      { type: 'resource_link', uri: 'file:///w/src/a.ts', name: 'src/a.ts' },
      { type: 'resource_link', uri: 'file:///w/my%20file.txt', name: 'my file.txt' },
    ]);
  });

  it('with no search, an @path is plain text only; a Send now links what was offered', async () => {
    const s = setup();
    await s.started;
    s.adapter.send('see @src/a.ts');
    await flush();
    expect(blocks(s.t)[0]).toEqual([{ type: 'text', text: 'see @src/a.ts' }]);
    await s.adapter.searchFiles('a');
    await s.adapter.steer('and @src/a.ts');
    expect(blocks(s.t)[1]).toEqual([{ type: 'text', text: 'and @src/a.ts' }, { type: 'resource_link', uri: 'file:///w/src/a.ts', name: 'src/a.ts' }]);
  });

  it(`links at most ${MENTION_LINKS_MAX} files of one message`, async () => {
    const files = Array.from({ length: 25 }, (_, i) => ({ path: `f${i}.ts`, dir: false }));
    const s = setup({}, { found: { files, truncated: false } });
    await s.started;
    await s.adapter.searchFiles('f');
    s.adapter.send(files.map((f) => `@${f.path}`).join(' '));
    await flush();
    const links = blocks(s.t)[0]!.filter((b) => b['type'] === 'resource_link').map((b) => b['name']);
    expect(links).toEqual(files.slice(0, MENTION_LINKS_MAX).map((f) => f.path));
  });

  it('remembers at most 2000 offered files, the oldest forgotten first', async () => {
    const s = setup();
    s.files.mockImplementation((async (_dir: string, q: string) => ({ files: Array.from({ length: 50 }, (_, i) => ({ path: `${q}/f${i}.ts`, dir: false })), truncated: false })) as never);
    await s.started;
    for (let d = 0; d <= 40; d += 1) await s.adapter.searchFiles(`d${d}`);
    s.adapter.send('@d0/f0.ts @d0/f49.ts @d1/f0.ts @d40/f49.ts');
    await flush();
    expect(blocks(s.t)[0]!.filter((b) => b['type'] === 'resource_link').map((b) => b['name'])).toEqual(['d1/f0.ts', 'd40/f49.ts']);
  });

  it('mention words and file URIs', () => {
    expect(mentionWords('@a x@b @"c d" (@e) @f/ @"g')).toEqual(['a', 'c d', 'f/']);
    expect(fileUri('/w/', 'a b/#c?.ts')).toBe('file:///w/a%20b/%23c%3F.ts');
    expect(fileUri('/home/u/proj', 'src/a.ts')).toBe('file:///home/u/proj/src/a.ts');
  });
});
