import { describe, expect, it } from 'vitest';
import { emptyAgentView, foldAgentEvent } from '@shared/agent/fold';
import type { AgentEvent, AgentLogEntry, AgentRewindPreview } from '@shared/agent/types';
import type { Emit, HarnessAdapter } from './adapter';
import { EventLog } from './log';
import { HostSession } from './session';

/** Each message starts a turn and reports the point `p:<text>`; a rewind waits for `release` when one is set. */
class RewindAdapter implements HarnessAdapter {
  readonly harness = 'claude' as const;
  calls: unknown[][] = [];
  emit: Emit = () => {};
  canRewind: 'files' | 'history' | undefined = 'files';
  /** Report the point only when the test says (`reportPoint`). */
  late = false;
  release: Promise<void> | null = null;
  probe = async () => ({ available: true });
  capabilities = () =>
    ({ steer: true, compact: true, goal: true, goalResume: true, shell: { excludeFromContext: false }, ...(this.canRewind ? { rewind: this.canRewind } : {}) }) as never;
  async shell(command: string): Promise<void> {
    this.calls.push(['shell', command]);
  }
  async compact(): Promise<void> {
    this.calls.push(['compact']);
  }
  /** A goal change waits for this (codex has not answered yet). */
  goalGate: Promise<void> | null = null;
  async goal(action: string): Promise<string> {
    this.calls.push(['goal', action]);
    if (this.goalGate) await this.goalGate;
    return 'ok';
  }
  async start(_o: { cwd: string }, emit: Emit): Promise<void> {
    this.emit = emit;
  }
  /** Points reported later by the test (`late`), with the row each send named. */
  sent: { text: string; at: number | undefined }[] = [];
  send(text: string, _images?: unknown, at?: number): void {
    this.calls.push(['send', text]);
    this.sent.push({ text, at });
    if (!this.late) this.emit({ type: 'rewind-point', point: `p-${text}`, ...(at !== undefined ? { at } : {}) });
    this.emit({ type: 'turn', phase: 'started', turnId: text });
  }
  /** Report the point of an earlier send now (as Codex does, with the `turn/start` answer). */
  reportPoint(text: string): void {
    const s = this.sent.find((x) => x.text === text)!;
    this.emit({ type: 'rewind-point', point: `p-${text}`, ...(s.at !== undefined ? { at: s.at } : {}) });
  }
  async steer(text: string): Promise<void> {
    this.calls.push(['steer', text]);
  }
  async rewind(point: string, mode: 'preview' | 'apply', expect?: AgentRewindPreview): Promise<AgentRewindPreview> {
    this.calls.push(['rewind', point, mode, ...(expect ? [expect] : [])]);
    if (this.release) await this.release;
    if (point === 'bad') throw new Error('That message is not a rewind point');
    return { kind: 'files', files: ['/x/a'] };
  }
  async interrupt(): Promise<void> {}
  async setSetting(): Promise<void> {}
  async mcpAction(): Promise<void> {}
  async rename(): Promise<void> {}
  async setModel(): Promise<void> {}
  approve(): void {}
  answer(): void {}
  decline(): void {}
  async stop(): Promise<void> {}
}

async function setup() {
  const adapter = new RewindAdapter();
  const out: AgentLogEntry[] = [];
  const session = new HostSession(adapter, (e) => out.push(e), () => {}, new EventLog('e1'));
  await session.start('/x');
  const view = () => out.reduce(foldAgentEvent, emptyAgentView());
  const ended = (turnId: string) => adapter.emit({ type: 'turn', phase: 'ended', turnId, outcome: 'ok' });
  return { adapter, out, session, view, ended };
}

const userRows = (v: ReturnType<typeof emptyAgentView>) => v.entries.flatMap((e) => (e.type === 'user' ? [{ text: e.text, point: e.point }] : []));

describe('HostSession rewind points', () => {
  it("puts the point the adapter reports on the row of the message it was handed, wherever it lands", async () => {
    const { adapter, session, view, ended } = await setup();
    await session.handle({ op: 'send', text: 'one' });
    ended('one');
    adapter.late = true;
    await session.handle({ op: 'send', text: 'two' });
    // Send now: folded into the running turn, so no point (the adapter reports none) and none taken from "two".
    await session.handle({ op: 'send', text: 'three' });
    const q = view().queue[0]!.id;
    await session.handle({ op: 'queue-send-now', queueId: q });
    adapter.reportPoint('two');
    ended('two');
    expect(userRows(view())).toEqual([
      { text: 'one', point: 'p-one' },
      { text: 'two', point: 'p-two' },
      { text: 'three', point: undefined },
    ]);
  });

  it("a point that arrives after the next message was sent still goes on its own message's row", async () => {
    const { adapter, session, view, ended } = await setup();
    adapter.late = true;
    await session.handle({ op: 'send', text: 'one' });
    await session.handle({ op: 'send', text: 'two' });
    ended('one');
    // "two" was sent; only now does the harness answer for "one", then for "two".
    adapter.reportPoint('one');
    adapter.reportPoint('two');
    expect(userRows(view())).toEqual([
      { text: 'one', point: 'p-one' },
      { text: 'two', point: 'p-two' },
    ]);
  });

  it('drops a point reported with no message outstanding (never on another row)', async () => {
    const { adapter, session, view, ended, out } = await setup();
    await session.handle({ op: 'send', text: 'one' });
    adapter.emit({ type: 'rewind-point', point: 'stray' });
    // Once per message: a second point for the same row, or one naming no message sent, goes nowhere.
    adapter.emit({ type: 'rewind-point', point: 'again', at: adapter.sent[0]!.at! });
    adapter.emit({ type: 'rewind-point', point: 'nowhere', at: 1 });
    ended('one');
    expect(userRows(view())).toEqual([{ text: 'one', point: 'p-one' }]);
    expect(out.filter((e) => e.event.type === 'rewind-point')).toHaveLength(1);
  });
});

describe('HostSession rewind op', () => {
  it('runs only while idle, with nothing waiting or queued, where the harness can', async () => {
    const { adapter, session, ended } = await setup();
    const idleOnly = { ok: false, error: 'Rewind only while the session is idle, with nothing waiting or queued' };
    await session.handle({ op: 'send', text: 'one' });
    expect(await session.handle({ op: 'rewind', point: 'p-one', mode: 'preview' })).toEqual(idleOnly);
    ended('one');
    expect(await session.handle({ op: 'rewind', point: 'p-one', mode: 'preview' })).toEqual({ ok: true, rewind: { kind: 'files', files: ['/x/a'] } });
    expect(await session.handle({ op: 'rewind', point: 'bad', mode: 'preview' })).toEqual({ ok: false, error: 'That message is not a rewind point' });
    adapter.emit({ type: 'approval', requestId: 'r', kind: 'tool', title: 't', detail: 'd', choices: [] });
    expect(await session.handle({ op: 'rewind', point: 'p-one', mode: 'preview' })).toEqual(idleOnly);
    adapter.emit({ type: 'resolved', requestId: 'r', outcome: 'declined' });
    adapter.canRewind = undefined;
    expect(await session.handle({ op: 'rewind', point: 'p-one', mode: 'preview' })).toEqual({ ok: false, error: 'This session cannot rewind' });
    expect(adapter.calls.filter((c) => c[0] === 'rewind')).toEqual([
      ['rewind', 'p-one', 'preview'],
      ['rewind', 'bad', 'preview'],
    ]);
  });

  it.each(['resume', 'set', 'clear'] as const)('refuses an apply while a goal %s codex has not answered is in flight, and runs it after', async (action) => {
    const { adapter, session } = await setup();
    let answer!: () => void;
    adapter.goalGate = new Promise<void>((r) => (answer = r));
    const expectFiles: AgentRewindPreview = { kind: 'files', files: ['/x/a'] };
    const goal = session.handle(action === 'set' ? { op: 'goal', action, objective: 'x' } : { op: 'goal', action });
    await Promise.resolve();
    expect(await session.handle({ op: 'rewind', point: 'p-one', mode: 'apply', expect: expectFiles })).toEqual({
      ok: false,
      error: 'A goal change is running: rewind when it has ended',
    });
    // A preview changes nothing, and a read is not a change.
    expect(await session.handle({ op: 'rewind', point: 'p-one', mode: 'preview' })).toMatchObject({ ok: true });
    expect(adapter.calls.filter((c) => c[0] === 'rewind' && c[2] === 'apply')).toEqual([]);
    answer();
    expect(await goal).toEqual({ ok: true, note: 'ok' });
    expect(await session.handle({ op: 'rewind', point: 'p-one', mode: 'apply', expect: expectFiles })).toMatchObject({ ok: true });
  });

  it('lets an apply run while a goal read is in flight, and after a refused goal change', async () => {
    const { adapter, session } = await setup();
    let answer!: () => void;
    adapter.goalGate = new Promise<void>((r) => (answer = r));
    const expectFiles: AgentRewindPreview = { kind: 'files', files: ['/x/a'] };
    const read = session.handle({ op: 'goal', action: 'get' });
    await Promise.resolve();
    expect(await session.handle({ op: 'rewind', point: 'p-one', mode: 'apply', expect: expectFiles })).toMatchObject({ ok: true });
    answer();
    await read;
    // A change that failed is no longer in flight.
    adapter.goalGate = Promise.reject(new Error('no goal exists'));
    expect(await session.handle({ op: 'goal', action: 'resume' })).toEqual({ ok: false, error: 'no goal exists' });
    adapter.goalGate = null;
    expect(await session.handle({ op: 'rewind', point: 'p-one', mode: 'apply', expect: expectFiles })).toMatchObject({ ok: true });
  });

  it('holds messages while an apply runs and sends them after it', async () => {
    const { adapter, session, view } = await setup();
    let release!: () => void;
    adapter.release = new Promise<void>((r) => (release = r));
    const expectFiles: AgentRewindPreview = { kind: 'files', files: ['/x/a'] };
    const apply = session.handle({ op: 'rewind', point: 'p-one', mode: 'apply', expect: expectFiles });
    expect(await session.handle({ op: 'send', text: 'meanwhile' })).toEqual({ ok: true, note: 'Message queued until the rewind ends' });
    expect(await session.handle({ op: 'rewind', point: 'p-one', mode: 'apply', expect: expectFiles })).toEqual({
      ok: false,
      error: 'A rewind is already running',
    });
    expect(adapter.calls.filter((c) => c[0] === 'send')).toEqual([]);
    expect(view().queue.map((q) => q.text)).toEqual(['meanwhile']);
    // Neither a compaction nor a goal (which can start a turn of its own) cuts into the apply.
    expect(await session.handle({ op: 'compact' })).toEqual({ ok: false, error: 'A rewind is running: compact when it has ended' });
    expect(await session.handle({ op: 'goal', action: 'set', objective: 'x' })).toEqual({
      ok: false,
      error: 'A rewind is running: change the goal when it has ended',
    });
    // A resume makes codex start a turn of its own too.
    expect(await session.handle({ op: 'goal', action: 'resume' })).toEqual({
      ok: false,
      error: 'A rewind is running: change the goal when it has ended',
    });
    // Nor the user's own shell command (it could change the files being restored, or cut into codex's revert).
    expect(await session.handle({ op: 'shell', command: 'git checkout .' })).toEqual({
      ok: false,
      error: 'A rewind is running: run the command when it has ended',
    });
    expect(adapter.calls.filter((c) => c[0] === 'compact' || c[0] === 'goal' || c[0] === 'shell')).toEqual([]);
    release();
    expect(await apply).toEqual({ ok: true, rewind: { kind: 'files', files: ['/x/a'] } });
    expect(adapter.calls.filter((c) => c[0] === 'send')).toEqual([['send', 'meanwhile']]);
    expect(adapter.calls[0]).toEqual(['rewind', 'p-one', 'apply', expectFiles]);
  });
});

describe('fold of rewind events', () => {
  const entry = (seq: number, event: AgentEvent): AgentLogEntry => ({ epoch: 'e', seq, event });

  it('a reverted point removes its row and every later one, and leaves a notice', () => {
    const events: AgentEvent[] = [
      { type: 'user', text: 'a', point: 'A' },
      { type: 'item', item: { id: 'i1', kind: 'message', title: '', status: 'completed', output: 'x' } },
      { type: 'user', text: 'b', point: 'B' },
      { type: 'item', item: { id: 'i2', kind: 'message', title: '', status: 'completed', output: 'y' } },
      { type: 'reverted', point: 'B', text: 'Removed' },
    ];
    const view = events.map((e, i) => entry(i + 1, e)).reduce((v, e) => foldAgentEvent(v, e), emptyAgentView('e'));
    expect(view.entries.map((e) => e.key)).toEqual(['u:1', 'i:i1', 'n:5']);
    expect(view.entries.at(-1)).toMatchObject({ type: 'notice', code: 'reverted', text: 'Removed' });
  });

  it('a point goes on the row its `at` names, only a user row, and never without `at`', () => {
    const events: AgentEvent[] = [
      { type: 'user', text: 'a' },
      { type: 'notice', level: 'info', code: 'x', text: 'n' },
      { type: 'rewind-point', point: 'P', at: 1 },
      { type: 'rewind-point', point: 'Q', at: 2 },
      { type: 'rewind-point', point: 'R' },
    ];
    const view = events.map((e, i) => entry(i + 1, e)).reduce((v, e) => foldAgentEvent(v, e), emptyAgentView('e'));
    expect(view.entries).toMatchObject([
      { key: 'u:1', type: 'user', point: 'P' },
      { key: 'n:2', type: 'notice' },
    ]);
  });
});
