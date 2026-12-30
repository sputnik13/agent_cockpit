import { describe, expect, it } from 'vitest';
import { emptyAgentView, foldAgentEvent } from '@shared/agent/fold';
import { AGENT_TEXT_LIMIT, clipAgentText, type AgentEvent, type AgentLogEntry } from '@shared/agent/types';
import type { Emit, HarnessAdapter } from './adapter';
import { EventLog } from './log';
import { HostSession, QUEUE_LIMIT } from './session';

class FakeAdapter implements HarnessAdapter {
  readonly harness = 'claude' as const;
  calls: unknown[][] = [];
  emit: Emit = () => {};
  probe = async () => ({ available: true });
  capabilities = () =>
    ({
      steer: this.canSteer,
      compact: this.canCompact,
      compactInstructions: this.takesInstructions,
      goal: this.canGoal,
      goalResume: this.canResumeGoal,
      earlierHistory: this.canEarlier,
      stopSubagent: this.canStopSubagent,
      stopBackground: this.canStopBackground,
      withdrawSendNow: this.canWithdraw,
      ...(this.shellCaps ? { shell: this.shellCaps } : {}),
      mcpSignIn: this.canSignIn,
      fileMentions: this.canMention,
    }) as never;
  shellCaps: { excludeFromContext: boolean; refusal?: string } | null = null;
  shellFails: string | null = null;
  async shell(command: string, opts: { excludeFromContext: boolean }): Promise<void> {
    if (this.shellFails) throw new Error(this.shellFails);
    this.calls.push(['shell', command, opts.excludeFromContext]);
    this.emit({ type: 'turn', phase: 'started', turnId: 'sh' });
  }
  canEarlier = true;
  earlierFails: string | null = null;
  async earlierHistory(): Promise<void> {
    if (this.earlierFails) throw new Error(this.earlierFails);
    this.calls.push(['earlier']);
  }
  canSteer = true;
  canCompact = true;
  takesInstructions = false;
  canGoal = true;
  canResumeGoal = true;
  canStopSubagent = true;
  canSignIn = true;
  canMention = true;
  async searchFiles(query: string): Promise<{ files: Array<{ path: string; dir: boolean }>; truncated: boolean }> {
    if (query === 'bad') throw new Error('the helper is too old');
    this.calls.push(['files', query]);
    return { files: [{ path: 'src/a.ts', dir: false }], truncated: query === 'cut' };
  }
  canStopBackground = true;
  canWithdraw = true;
  async stopTask(itemId: string): Promise<void> {
    if (itemId === 'gone') throw new Error('it is not running');
    this.calls.push(['task-stop', itemId]);
  }
  stopAllFails = false;
  async stopAll(): Promise<void> {
    if (this.stopAllFails) throw new Error('no background work is running');
    this.calls.push(['background-stop']);
  }
  async withdraw(sendId: string): Promise<void> {
    if (sendId === 'gone') throw new Error('grok already read that message');
    this.calls.push(['withdraw', sendId]);
  }
  async stopSubagent(itemId: string): Promise<void> {
    if (itemId === 'gone') throw new Error('it is not running');
    this.calls.push(['subagent-stop', itemId]);
  }
  async compact(instructions?: string): Promise<void> {
    this.calls.push(instructions === undefined ? ['compact'] : ['compact', instructions]);
  }
  async goal(action: string, objective?: string): Promise<string> {
    if (objective === 'bad') throw new Error('goal objective must not be empty');
    this.calls.push(['goal', action, ...(objective === undefined ? [] : [objective])]);
    return `goal ${action}`;
  }
  steerFails = false;
  async steer(text: string): Promise<void> {
    if (this.steerFails) throw new Error('turn changed');
    this.calls.push(['steer', text]);
  }
  async start(_o: { cwd: string }, emit: Emit): Promise<void> {
    this.emit = emit;
  }
  send(text: string): void {
    this.calls.push(['send', text]);
    this.emit({ type: 'turn', phase: 'started', turnId: text });
  }
  async interrupt(): Promise<void> {
    this.calls.push(['interrupt']);
  }
  async setSetting(id: string, value: string): Promise<void> {
    if (id === 'bad') throw new Error('that setting is not on offer');
    this.calls.push(['setting', id, value]);
  }
  async mcpAction(server: string, action: string): Promise<void> {
    this.calls.push(['mcp', server, action]);
  }
  async rename(name: string): Promise<void> {
    if (name === 'bad') throw new Error('no thread');
    this.calls.push(['rename', name]);
  }
  async setModel(model: string): Promise<void> {
    if (model === 'bad') throw new Error('that model is not on offer');
    this.calls.push(['model', model]);
  }
  approve(...a: unknown[]): void {
    this.calls.push(['approve', ...a]);
  }
  answer(...a: unknown[]): void {
    this.calls.push(['answer', ...a]);
  }
  decline(...a: unknown[]): void {
    this.calls.push(['decline', ...a]);
  }
  async stop(): Promise<void> {
    this.calls.push(['stop']);
  }
}

const approval: AgentEvent = {
  type: 'approval',
  requestId: 'r1',
  kind: 'command',
  title: 'Run',
  detail: 'ls',
  choices: [{ id: 'once', label: 'Allow once', scope: 'once' }],
};

async function setup() {
  const adapter = new FakeAdapter();
  const out: AgentLogEntry[] = [];
  const ended: number[] = [];
  const log = new EventLog('e1');
  const session = new HostSession(adapter, (e) => out.push(e), (c) => ended.push(c), log);
  await session.start('/x');
  const types = (t: AgentEvent['type']) => out.map((e) => e.event).filter((e) => e.type === t);
  return { adapter, out, ended, log, session, types };
}

describe('HostSession', () => {
  it('a message the adapter never sends is refused before it is queued, so it never holds back the messages behind it', async () => {
    const { adapter, session, types } = await setup();
    (adapter as unknown as { refusesMessage: (t: string) => string | null }).refusesMessage = (t) => (t.startsWith('/goal') ? 'not from the pane' : null);
    await session.handle({ op: 'send', text: 'one' });
    // During a turn: refused now, never waiting at the head of the queue.
    expect(await session.handle({ op: 'send', text: '/goal ship it' })).toEqual({ ok: false, error: 'not from the pane' });
    await session.handle({ op: 'send', text: 'two' });
    adapter.emit({ type: 'turn', phase: 'ended', turnId: 'one', outcome: 'ok' });
    expect(adapter.calls).toEqual([['send', 'one'], ['send', 'two']]);
    // While idle too.
    adapter.emit({ type: 'turn', phase: 'ended', turnId: 'two', outcome: 'ok' });
    expect(await session.handle({ op: 'send', text: '/goal' })).toEqual({ ok: false, error: 'not from the pane' });
    expect(types('user')).toEqual([{ type: 'user', text: 'one' }, { type: 'user', text: 'two' }]);
  });

  it('numbers events in order within its epoch and queues a send while a turn runs', async () => {
    const { adapter, out, session, types } = await setup();
    await session.handle({ op: 'send', text: 'one' });
    await session.handle({ op: 'send', text: 'two' });
    expect(adapter.calls).toEqual([['send', 'one']]);
    adapter.emit({ type: 'turn', phase: 'ended', turnId: 'one', outcome: 'ok' });
    expect(adapter.calls).toEqual([['send', 'one'], ['send', 'two']]);
    expect(types('user')).toEqual([{ type: 'user', text: 'one' }, { type: 'user', text: 'two' }]);
    expect(out.map((e) => e.seq)).toEqual(out.map((_, i) => i + 1));
    expect(new Set(out.map((e) => e.epoch))).toEqual(new Set(['e1']));
  });

  it('passes a model change to the harness and reports a refusal to the sender', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'model', model: 'm1' })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([['model', 'm1']]);
    expect(await session.handle({ op: 'model', model: 'bad' })).toMatchObject({ ok: false, error: expect.stringContaining('not on offer') });
  });

  it('passes a rename to the harness and reports a refusal to the sender', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'rename', name: 'fix login' })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([['rename', 'fix login']]);
    expect(await session.handle({ op: 'rename', name: 'bad' })).toMatchObject({ ok: false, error: expect.stringContaining('Could not rename') });
  });

  it('cleans a rename by the one title rule before any harness sees it, and refuses what it cannot take', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'rename', name: ' fix\u202e  login\u200b now ' })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([['rename', 'fix login now']]);
    adapter.calls.length = 0;
    expect(await session.handle({ op: 'rename', name: '\u200b\u202e' })).toEqual({ ok: false, error: 'Give the session a name' });
    expect(await session.handle({ op: 'rename', name: 'x'.repeat(201) })).toMatchObject({ ok: false, error: expect.stringContaining('at most 200') });
    expect(adapter.calls).toEqual([]);
  });

  it('passes settings and MCP actions to the harness and reports a refusal', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'setting', setting: 'effort', value: 'high' })).toEqual({ ok: true });
    expect(await session.handle({ op: 'mcp', server: 'gmail', action: 'reconnect' })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([['setting', 'effort', 'high'], ['mcp', 'gmail', 'reconnect']]);
    expect(await session.handle({ op: 'setting', setting: 'bad', value: 'x' })).toMatchObject({ ok: false });
  });

  it('bounds the queue and ends visibly on an internal failure', async () => {
    const { adapter, session, types, ended, log } = await setup();
    const replies = [];
    for (let i = 0; i < 25; i += 1) replies.push(await session.handle({ op: 'send', text: String(i) }));
    // The refusals go to whoever sent, not into the shared log.
    expect(replies.filter((r) => !r.ok)).toHaveLength(4);
    expect(replies[1]).toMatchObject({ ok: true, note: expect.stringContaining('queued') });
    expect(types('error')).toHaveLength(0);
    expect(types('notice')).toHaveLength(0);
    await session.fail('boom');
    expect(types('error').at(-1)).toEqual({ type: 'error', message: 'boom' });
    expect(ended).toEqual([1]);
    expect(log.snapshot().state).toBe('ended');
    expect(adapter.calls.at(-1)).toEqual(['stop']);
  });

  it('applies the first answer once and rejects a later one', async () => {
    const { adapter, session, types, log } = await setup();
    await session.handle({ op: 'send', text: 'go' });
    adapter.emit(approval);
    expect(log.snapshot().state).toBe('waiting');
    expect(await session.handle({ op: 'approve', requestId: 'r1', choiceId: 'once' })).toEqual({ ok: true });
    expect(await session.handle({ op: 'approve', requestId: 'r1', choiceId: 'once' })).toMatchObject({
      ok: false,
      error: expect.stringContaining('already resolved'),
    });
    // The harness confirming it afterwards is not a second resolution.
    adapter.emit({ type: 'resolved', requestId: 'r1', outcome: 'answered' });
    expect(adapter.calls.filter((c) => c[0] === 'approve')).toHaveLength(1);
    expect(types('resolved')).toEqual([{ type: 'resolved', requestId: 'r1', outcome: 'answered', choiceId: 'once' }]);
    expect(types('notice')).toHaveLength(0);
    expect(log.snapshot().state).toBe('running');
  });

  it('keeps a request pending for a choice it never offered, and never answers by itself', async () => {
    const { adapter, session, log } = await setup();
    adapter.emit(approval);
    await session.handle({ op: 'approve', requestId: 'r1', choiceId: 'session' });
    await session.handle({ op: 'answer', requestId: 'r1', answers: {} });
    expect(adapter.calls).toEqual([]);
    expect(log.snapshot().pending.map((p) => p.requestId)).toEqual(['r1']);
  });

  it('answers a stop only once the harness is gone, and stays up when the harness ends by itself', async () => {
    const { adapter, session, ended, log } = await setup();
    let exit: () => void = () => {};
    adapter.stop = () => new Promise<void>((r) => (exit = r));
    adapter.emit({ type: 'status', state: 'ended' });
    exit();
    await new Promise((r) => setTimeout(r, 0));
    expect([log.snapshot().state, ended]).toEqual(['ended', []]);
    await session.handle({ op: 'stop' });
    expect(ended).toEqual([0]);

    const second = await setup();
    second.adapter.stop = () => new Promise<void>((r) => (exit = r));
    let replied = false;
    const stopping = second.session.handle({ op: 'stop' }).then(() => (replied = true));
    await new Promise((r) => setTimeout(r, 10));
    expect([replied, second.ended]).toEqual([false, []]);
    exit();
    await stopping;
    expect(second.ended).toEqual([0]);
  });

  it('never records an answer', async () => {
    const { adapter, session, out, log } = await setup();
    adapter.emit({
      type: 'question',
      requestId: 'q',
      blocking: true,
      questions: [{ id: 'k', header: '', text: 'Key?', multiSelect: false, isOther: true, isSecret: true }],
    });
    await session.handle({ op: 'answer', requestId: 'q', answers: { k: ['hunter2'] } });
    expect(JSON.stringify([out, log.since(), log.since('e1', 0)])).not.toContain('hunter2');
  });

  it('stop stops the adapter once, ends the session and ignores later events', async () => {
    const { adapter, session, out, ended, log } = await setup();
    adapter.emit(approval);
    await Promise.all([session.handle({ op: 'stop' }), session.stop(0)]);
    expect(adapter.calls).toEqual([['stop']]);
    expect(ended).toEqual([0]);
    expect(log.snapshot()).toMatchObject({ state: 'ended', pending: [] });
    const count = out.length;
    adapter.emit({ type: 'user', text: 'late' });
    expect(out).toHaveLength(count);
  });
});

describe('EventLog', () => {
  const item = (status: 'running' | 'completed', output?: string): AgentEvent => ({
    type: 'item',
    item: { id: 'm', kind: 'message', title: '', status, ...(output === undefined ? {} : { output }) },
  });

  it('drops the deltas of a completed item, which carries the final text', () => {
    const log = new EventLog('e');
    log.append(item('running'));
    log.append({ type: 'delta', itemId: 'm', channel: 'text', text: 'Hel' });
    log.append({ type: 'delta', itemId: 'm', channel: 'text', text: 'lo' });
    log.append(item('completed'));
    const replay = log.since('e', 0);
    expect(replay.kind === 'events' && replay.events.map((e) => [e.seq, e.event.type])).toEqual([
      [1, 'item'],
      [4, 'item'],
    ]);
    expect(replay.kind === 'events' && replay.events[1]!.event).toMatchObject({ item: { output: 'Hello' } });
  });

  it('replays after lastSeq, and gives a snapshot for another epoch or below the floor', () => {
    const log = new EventLog('e', { entries: 3, chars: 1e9 }, { entries: 2, chars: 1e9 });
    log.append(approval);
    for (let i = 0; i < 5; i += 1) log.append({ type: 'user', text: `u${i}` });
    const events = log.since('e', 4);
    expect(events.kind === 'events' && events.events.map((e) => e.seq)).toEqual([5, 6]);
    expect(log.since('other', 5).kind).toBe('snapshot');
    const behind = log.since('e', 1);
    expect(behind.kind).toBe('snapshot');
    if (behind.kind !== 'snapshot') return;
    // Newest kept, the rest counted; a pending request survives the cap.
    expect(behind.snapshot).toMatchObject({ seq: 6, omitted: 3 });
    expect(behind.snapshot.entries.map((e) => e.type === 'user' && e.text)).toEqual(['u3', 'u4']);
    expect(behind.snapshot.pending).toHaveLength(1);
  });

  it('a reset empties the transcript and keeps pending requests', () => {
    let view = emptyAgentView();
    const events: AgentEvent[] = [{ type: 'user', text: 'x' }, approval, { type: 'reset' }];
    events.forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
    expect(view.entries).toEqual([]);
    expect(view.pending).toHaveLength(1);
  });
});

describe('HostSession queue', () => {
  const queues = (types: (t: AgentEvent['type']) => AgentEvent[]) =>
    types('queue').map((e) => (e as Extract<AgentEvent, { type: 'queue' }>).items);

  it('publishes each queued message with a stable id, and nothing for a send that starts at once', async () => {
    const { session, types, log } = await setup();
    await session.handle({ op: 'send', text: 'one' });
    expect(types('queue')).toEqual([]);
    await session.handle({ op: 'send', text: 'two' });
    await session.handle({ op: 'send', text: 'three' });
    expect(queues(types)).toEqual([
      [{ id: 'q2', text: 'two' }],
      [{ id: 'q2', text: 'two' }, { id: 'q3', text: 'three' }],
    ]);
    expect(log.snapshot().queue).toEqual([{ id: 'q2', text: 'two' }, { id: 'q3', text: 'three' }]);
  });

  it('sends everything queued as one message when the turn ends and publishes the empty queue after the user turn', async () => {
    const { adapter, session, types, out, log } = await setup();
    await session.handle({ op: 'send', text: 'one' });
    await session.handle({ op: 'send', text: 'two' });
    await session.handle({ op: 'send', text: 'three' });
    adapter.emit({ type: 'turn', phase: 'ended', turnId: 'one', outcome: 'ok' });
    expect(adapter.calls.filter((c) => c[0] === 'send')).toEqual([['send', 'one'], ['send', 'two\nthree']]);
    expect(queues(types).at(-1)).toEqual([]);
    const kinds = out.map((e) => e.event.type);
    expect(kinds.lastIndexOf('queue')).toBeGreaterThan(kinds.lastIndexOf('user'));
    expect(log.snapshot().queue).toEqual([]);
  });

  it('cancels a message that has not been sent and returns its full text; one already sent is refused', async () => {
    const { adapter, session, types, log } = await setup();
    await session.handle({ op: 'send', text: 'one' });
    const long = 'y'.repeat(AGENT_TEXT_LIMIT + 1000);
    await session.handle({ op: 'send', text: long });
    await session.handle({ op: 'send', text: 'three' });
    // The published copy is clipped; the session keeps the whole text.
    expect(queues(types).at(-1)![0]!.text).toBe(clipAgentText(long));
    expect(clipAgentText(long)).not.toBe(long);
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q2' })).toEqual({ ok: true, text: long });
    expect(queues(types).at(-1)).toEqual([{ id: 'q3', text: 'three' }]);
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q2' })).toMatchObject({ ok: false, error: expect.stringContaining('already taken back') });
    adapter.emit({ type: 'turn', phase: 'ended', turnId: 'one', outcome: 'ok' });
    expect(adapter.calls.filter((c) => c[0] === 'send')).toEqual([['send', 'one'], ['send', 'three']]);
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q3' })).toEqual({ ok: false, error: 'That message was already sent' });
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q1' })).toEqual({ ok: false, error: 'That message was already sent' });
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q99' })).toMatchObject({ ok: false, error: expect.stringContaining('not queued') });
    expect(log.snapshot().queue).toEqual([]);
    // A refusal goes to the sender only.
    expect(types('error')).toHaveLength(0);
  });

  it('send now adds a queued message to the running turn without interrupting it', async () => {
    const { adapter, session, types } = await setup();
    await session.handle({ op: 'send', text: 'one' });
    await session.handle({ op: 'send', text: 'two' });
    await session.handle({ op: 'send', text: 'three' });
    expect(await session.handle({ op: 'queue-send-now', queueId: 'q3' })).toEqual({ ok: true });
    expect(adapter.calls.filter((c) => c[0] === 'interrupt')).toHaveLength(0);
    expect(adapter.calls.filter((c) => c[0] === 'steer')).toEqual([['steer', 'three']]);
    expect(queues(types).at(-1)).toEqual([{ id: 'q2', text: 'two' }]);
    // Shown as sent once the harness took it.
    expect(types('user')).toEqual([{ type: 'user', text: 'one' }, { type: 'user', text: 'three' }]);
    expect(await session.handle({ op: 'queue-send-now', queueId: 'q3' })).toEqual({ ok: false, error: 'That message was already sent' });
    expect(await session.handle({ op: 'queue-send-now', queueId: 'q99' })).toMatchObject({ ok: false, error: expect.stringContaining('not queued') });
    adapter.emit({ type: 'turn', phase: 'ended', turnId: 'one', outcome: 'ok' });
    expect(adapter.calls.filter((c) => c[0] === 'send')).toEqual([['send', 'one'], ['send', 'two']]);
  });

  it('send now keeps the message queued when the harness cannot steer or refuses', async () => {
    const { adapter, session, types } = await setup();
    await session.handle({ op: 'send', text: 'one' });
    await session.handle({ op: 'send', text: 'two' });
    adapter.canSteer = false;
    expect(await session.handle({ op: 'queue-send-now', queueId: 'q2' })).toMatchObject({ ok: false, error: expect.stringContaining('cannot take a message') });
    adapter.canSteer = true;
    adapter.steerFails = true;
    expect(await session.handle({ op: 'queue-send-now', queueId: 'q2' })).toMatchObject({ ok: false, error: expect.stringContaining('turn changed') });
    expect(queues(types).at(-1)).toEqual([{ id: 'q2', text: 'two' }]);
    expect(adapter.calls.filter((c) => c[0] === 'interrupt')).toHaveLength(0);
    // The refused message is not in the transcript while it waits.
    expect(types('user')).toEqual([{ type: 'user', text: 'one' }]);
    adapter.emit({ type: 'turn', phase: 'ended', turnId: 'one', outcome: 'ok' });
    expect(adapter.calls.filter((c) => c[0] === 'send')).toEqual([['send', 'one'], ['send', 'two']]);
    // Sent when the turn ended: shown once.
    expect(types('user')).toEqual([{ type: 'user', text: 'one' }, { type: 'user', text: 'two' }]);
  });

  it('a message sent again after a cancel goes to the end of the queue', async () => {
    const { session, types } = await setup();
    await session.handle({ op: 'send', text: 'one' });
    await session.handle({ op: 'send', text: 'two' });
    await session.handle({ op: 'send', text: 'three' });
    const { text } = await session.handle({ op: 'queue-cancel', queueId: 'q2' });
    await session.handle({ op: 'send', text: text! });
    expect(queues(types).at(-1)).toEqual([{ id: 'q3', text: 'three' }, { id: 'q4', text: 'two' }]);
  });

  it('a view that attaches mid-queue sees the current queue, from the snapshot or the replay', async () => {
    const adapter = new FakeAdapter();
    // A log so small that a late reader is past its floor and gets the snapshot.
    const log = new EventLog('e1', { entries: 3, chars: 1_000_000 });
    const session = new HostSession(adapter, () => {}, () => {}, log);
    await session.start('/x');
    await session.handle({ op: 'send', text: 'one' });
    await session.handle({ op: 'send', text: 'two' });
    await session.handle({ op: 'send', text: 'three' });
    await session.handle({ op: 'queue-cancel', queueId: 'q2' });
    const fresh = log.since();
    expect(fresh.kind).toBe('snapshot');
    expect(fresh.kind === 'snapshot' && fresh.snapshot.queue).toEqual([{ id: 'q3', text: 'three' }]);
    const behind = log.since('e1', 1);
    expect(behind.kind === 'snapshot' && behind.snapshot.queue).toEqual([{ id: 'q3', text: 'three' }]);
    const recent = log.since('e1', log.head - 1);
    expect(recent.kind).toBe('events');
    let view = { ...emptyAgentView('e1'), seq: log.head - 1 };
    if (recent.kind === 'events') for (const e of recent.events) view = foldAgentEvent(view, e);
    expect(view.queue).toEqual([{ id: 'q3', text: 'three' }]);
  });

  it('keeps the queue limit, and an ended session clears its queue', async () => {
    const { session, log } = await setup();
    const replies = [];
    for (let i = 0; i < QUEUE_LIMIT + 3; i += 1) replies.push(await session.handle({ op: 'send', text: String(i) }));
    expect(replies.filter((r) => !r.ok)).toHaveLength(2);
    expect(log.snapshot().queue).toHaveLength(QUEUE_LIMIT);
    await session.stop();
    expect(log.snapshot().queue).toEqual([]);
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q2' })).toMatchObject({ ok: false, error: expect.stringContaining('ended') });
  });

  it('compacts only while no turn runs, and only where the harness says it can', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'compact' })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([['compact']]);
    await session.handle({ op: 'send', text: 'one' });
    expect(await session.handle({ op: 'compact' })).toEqual({ ok: false, error: 'A turn is running: compact when it has ended' });
    adapter.emit({ type: 'turn', phase: 'ended', turnId: 'one', outcome: 'ok' });
    adapter.canCompact = false;
    expect(await session.handle({ op: 'compact' })).toEqual({ ok: false, error: 'This session cannot compact from the pane' });
    expect(adapter.calls.filter((c) => c[0] === 'compact')).toHaveLength(1);
  });

  it('forwards an idle Interrupt only to an adapter that asks for it (Pi: a command an earlier view started)', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'interrupt' })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([]);
    (adapter as { interruptsWhenIdle?: boolean }).interruptsWhenIdle = true;
    expect(await session.handle({ op: 'interrupt' })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([['interrupt']]);
  });

  describe('shell commands', () => {
    it('runs one as a turn of its own where the harness says it can; a message sent meanwhile waits', async () => {
      const { adapter, session, log } = await setup();
      adapter.shellCaps = { excludeFromContext: true };
      expect(await session.handle({ op: 'shell', command: 'ls' })).toEqual({ ok: true });
      expect(adapter.calls).toEqual([['shell', 'ls', false]]);
      expect(await session.handle({ op: 'send', text: 'after' })).toMatchObject({ ok: true, note: expect.stringContaining('queued') });
      expect(log.snapshot().queue).toHaveLength(1);
      adapter.emit({ type: 'turn', phase: 'ended', turnId: 'sh', outcome: 'ok' });
      expect(adapter.calls).toEqual([['shell', 'ls', false], ['send', 'after']]);
    });

    it('is refused where the harness has no shell, with its refusal, and while a turn runs', async () => {
      const { adapter, session } = await setup();
      expect(await session.handle({ op: 'shell', command: 'ls' })).toEqual({ ok: false, error: 'This session cannot run shell commands' });
      adapter.shellCaps = { excludeFromContext: true, refusal: 'read-only tools' };
      expect(await session.handle({ op: 'shell', command: 'ls' })).toEqual({ ok: false, error: 'read-only tools' });
      adapter.shellCaps = { excludeFromContext: false };
      expect(await session.handle({ op: 'shell', command: 'ls', excludeFromContext: true })).toMatchObject({ ok: false, error: expect.stringContaining('single !') });
      await session.handle({ op: 'send', text: 'one' });
      expect(await session.handle({ op: 'shell', command: 'ls' })).toEqual({ ok: false, error: 'A turn is running: run the command when it has ended' });
      expect(adapter.calls.filter((c) => c[0] === 'shell')).toEqual([]);
    });

    it('is a turn from the moment it is asked: a message sent while the harness takes it waits', async () => {
      const { adapter, session, log } = await setup();
      adapter.shellCaps = { excludeFromContext: false };
      let take: () => void = () => {};
      adapter.shell = async (command: string) => {
        adapter.calls.push(['shell', command]);
        await new Promise<void>((done) => (take = done));
        adapter.emit({ type: 'turn', phase: 'started', turnId: 'sh' });
      };
      const running = session.handle({ op: 'shell', command: 'ls' });
      await Promise.resolve();
      expect(await session.handle({ op: 'send', text: 'meanwhile' })).toMatchObject({ ok: true, note: expect.stringContaining('queued') });
      expect(await session.handle({ op: 'shell', command: 'ls' })).toMatchObject({ ok: false, error: expect.stringContaining('A turn is running') });
      take();
      expect(await running).toEqual({ ok: true });
      expect(log.snapshot().queue).toHaveLength(1);
      expect(adapter.calls).toEqual([['shell', 'ls']]);
    });

    it('a refused start is no turn: the next message goes at once', async () => {
      const { adapter, session } = await setup();
      adapter.shellCaps = { excludeFromContext: false };
      adapter.shellFails = 'no thread';
      expect(await session.handle({ op: 'shell', command: 'ls' })).toEqual({ ok: false, error: 'Could not run the command: no thread' });
      expect(await session.handle({ op: 'send', text: 'now' })).toEqual({ ok: true });
      expect(adapter.calls).toEqual([['send', 'now']]);
    });

    it('is refused before the session is ready, and runs nothing', async () => {
      const adapter = new FakeAdapter();
      adapter.shellCaps = { excludeFromContext: false };
      let started: () => void = () => {};
      adapter.start = async (_o: { cwd: string }, emit: Emit) => {
        adapter.emit = emit;
        await new Promise<void>((done) => (started = done));
      };
      const session = new HostSession(adapter, () => {}, () => {}, new EventLog('e1'));
      const starting = session.start('/x');
      await Promise.resolve();
      expect(await session.handle({ op: 'shell', command: 'ls' })).toEqual({ ok: false, error: 'The session is not ready yet: run the command when it is' });
      expect(adapter.calls).toEqual([]);
      started();
      await starting;
      expect(await session.handle({ op: 'shell', command: 'ls' })).toEqual({ ok: true });
    });

    it('a typed !command sent as a message stays a message', async () => {
      const { adapter, session } = await setup();
      adapter.shellCaps = { excludeFromContext: true };
      expect(await session.handle({ op: 'send', text: '!rm -rf x' })).toEqual({ ok: true });
      expect(adapter.calls).toEqual([['send', '!rm -rf x']]);
    });
  });

  it('passes compact instructions only to a harness that takes them', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'compact', instructions: 'keep the plan' })).toEqual({ ok: false, error: 'This session compacts without instructions' });
    expect(adapter.calls).toEqual([]);
    adapter.takesInstructions = true;
    expect(await session.handle({ op: 'compact', instructions: 'keep the plan' })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([['compact', 'keep the plan']]);
  });

  it('reads earlier history only where the harness says it can, at any time, and says why a read failed in one line', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'earlier-history' })).toEqual({ ok: true });
    // A read: it does not wait for a running turn.
    await session.handle({ op: 'send', text: 'one' });
    expect(await session.handle({ op: 'earlier-history' })).toEqual({ ok: true });
    adapter.earlierFails = 'cursor expired\nsecond line';
    expect(await session.handle({ op: 'earlier-history' })).toEqual({ ok: false, error: 'Could not show earlier items: cursor expired' });
    adapter.canEarlier = false;
    expect(await session.handle({ op: 'earlier-history' })).toEqual({ ok: false, error: 'This session cannot show earlier items' });
    expect(adapter.calls.filter((c) => c[0] === 'earlier')).toHaveLength(2);
  });

  it("passes a goal command to the harness, replies with its sentence, and reports a refusal as the harness said it", async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'goal', action: 'set', objective: 'ship it' })).toEqual({ ok: true, note: 'goal set' });
    expect(await session.handle({ op: 'goal', action: 'get' })).toEqual({ ok: true, note: 'goal get' });
    expect(adapter.calls).toEqual([['goal', 'set', 'ship it'], ['goal', 'get']]);
    expect(await session.handle({ op: 'goal', action: 'set', objective: 'bad' })).toEqual({ ok: false, error: 'goal objective must not be empty' });
    adapter.canGoal = false;
    expect(await session.handle({ op: 'goal', action: 'clear' })).toEqual({ ok: false, error: 'This session cannot hold a goal' });
    expect(adapter.calls).toHaveLength(2);
  });

  it('passes a goal resume to the harness only where the session reports goalResume', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'goal', action: 'resume' })).toEqual({ ok: true, note: 'goal resume' });
    expect(adapter.calls).toEqual([['goal', 'resume']]);
    // A session that keeps goals but cannot resume one (an older adapter): refused here, never passed on.
    adapter.canResumeGoal = false;
    expect(await session.handle({ op: 'goal', action: 'resume' })).toEqual({ ok: false, error: 'This session cannot resume a goal' });
    // The other goal actions are unaffected.
    expect(await session.handle({ op: 'goal', action: 'get' })).toEqual({ ok: true, note: 'goal get' });
    adapter.canGoal = false;
    adapter.canResumeGoal = true;
    expect(await session.handle({ op: 'goal', action: 'resume' })).toEqual({ ok: false, error: 'This session cannot hold a goal' });
    expect(adapter.calls).toEqual([['goal', 'resume'], ['goal', 'get']]);
  });

  it('stops one subagent through the harness, and refuses where the harness cannot or says no', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'subagent-stop', itemId: 'a' })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([['subagent-stop', 'a']]);
    expect(await session.handle({ op: 'subagent-stop', itemId: 'gone' })).toEqual({ ok: false, error: 'Could not stop the subagent: it is not running' });
    adapter.canStopSubagent = false;
    expect(await session.handle({ op: 'subagent-stop', itemId: 'a' })).toEqual({ ok: false, error: 'This session cannot stop one subagent' });
    expect(adapter.calls).toHaveLength(1);
  });

  it('stops background work and withdraws a Send now through the harness, only where it says it can', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'task-stop', itemId: 't' })).toEqual({ ok: true });
    expect(await session.handle({ op: 'background-stop' })).toEqual({ ok: true });
    expect(await session.handle({ op: 'send-now-withdraw', sendId: 's' })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([['task-stop', 't'], ['background-stop'], ['withdraw', 's']]);
    expect(await session.handle({ op: 'task-stop', itemId: 'gone' })).toEqual({ ok: false, error: 'Could not stop the background command: it is not running' });
    adapter.stopAllFails = true;
    expect(await session.handle({ op: 'background-stop' })).toEqual({ ok: false, error: 'Could not stop the background work: no background work is running' });
    expect(await session.handle({ op: 'send-now-withdraw', sendId: 'gone' })).toEqual({ ok: false, error: 'Could not withdraw the message: grok already read that message' });
    adapter.canStopBackground = false;
    adapter.canWithdraw = false;
    expect(await session.handle({ op: 'task-stop', itemId: 't' })).toEqual({ ok: false, error: 'This session cannot stop a background command' });
    expect(await session.handle({ op: 'background-stop' })).toEqual({ ok: false, error: 'This session cannot stop its background work' });
    expect(await session.handle({ op: 'send-now-withdraw', sendId: 's' })).toEqual({ ok: false, error: 'This session cannot withdraw a message' });
    expect(adapter.calls).toHaveLength(3);
  });

  it('signs in to an MCP server only where the session says it can', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'mcp', server: 'linear', action: 'sign-in' })).toEqual({ ok: true });
    adapter.canSignIn = false;
    expect(await session.handle({ op: 'mcp', server: 'linear', action: 'sign-in' })).toEqual({
      ok: false,
      error: 'This session cannot sign in to an MCP server from the pane',
    });
    // Another MCP action is not gated by the sign-in capability.
    expect(await session.handle({ op: 'mcp', server: 'linear', action: 'reconnect' })).toEqual({ ok: true });
    expect(adapter.calls).toEqual([['mcp', 'linear', 'sign-in'], ['mcp', 'linear', 'reconnect']]);
  });

  it('answers a file search for a mention to the sender, and refuses where the session cannot search', async () => {
    const { adapter, session } = await setup();
    expect(await session.handle({ op: 'files', query: 'a' })).toEqual({ ok: true, files: [{ path: 'src/a.ts', dir: false }], truncated: false });
    expect(await session.handle({ op: 'files', query: 'cut' })).toMatchObject({ ok: true, truncated: true });
    expect(await session.handle({ op: 'files', query: 'bad' })).toEqual({ ok: false, error: 'Could not search the files: the helper is too old' });
    adapter.canMention = false;
    expect(await session.handle({ op: 'files', query: 'a' })).toEqual({ ok: false, error: 'This session cannot search its files for a mention' });
    expect(adapter.calls).toEqual([['files', 'a'], ['files', 'cut']]);
  });
});
