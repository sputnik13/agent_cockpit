/**
 * Queued messages sent together (docs/design/agent-pane-controls.md "Queued messages"): when a turn ends, every queued
 * message up to the next command goes as ONE message (texts joined with a line break, images in order, within one
 * message's limits), with one user row and one rewind point; Send all now does the same into the running turn.
 */
import { describe, expect, it } from 'vitest';
import { emptyAgentView, foldAgentEvent } from '@shared/agent/fold';
import { AGENT_IMAGES_MAX, type AgentImage } from '@shared/agent/images';
import { pngImage, pngOfSize } from '@shared/agent/fixtures/images';
import type { AgentEvent, AgentLogEntry } from '@shared/agent/types';
import type { Emit, HarnessAdapter } from './adapter';
import { EventLog } from './log';
import { HostSession, IMAGES_REFUSED, isQueuedCommand, QUEUE_LIMIT, STEER_BUSY } from './session';

/** Each message starts a turn and reports the point `p-<text>` on the row the host named. */
class BatchAdapter implements HarnessAdapter {
  readonly harness = 'claude' as const;
  emit: Emit = () => {};
  sends: { text: string; images?: AgentImage[]; at?: number }[] = [];
  steers: { text: string; images?: AgentImage[] }[] = [];
  canSteer = true;
  images = true;
  steerFails: string | null = null;
  /** A steer waits for this when set (the harness has not answered yet). */
  steerGate: Promise<void> | null = null;
  goalGate: Promise<void> | null = null;
  compactGate: Promise<void> | null = null;
  startGate: Promise<void> | null = null;
  probe = async () => ({ available: true });
  capabilities = () => ({ steer: this.canSteer, images: this.images, compact: true, goal: true, rewind: 'files' }) as never;
  async start(_o: { cwd: string }, emit: Emit): Promise<void> {
    this.emit = emit;
    if (this.startGate) await this.startGate;
  }
  /** The next send throws this, before anything reaches the harness (counted down). */
  sendFails: { times: number; error: string } | null = null;
  send(text: string, images?: AgentImage[], at?: number): void {
    if (this.sendFails && this.sendFails.times > 0) {
      this.sendFails.times -= 1;
      throw new Error(this.sendFails.error);
    }
    this.sends.push({ text, ...(images ? { images } : {}), ...(at !== undefined ? { at } : {}) });
    if (at !== undefined) this.emit({ type: 'rewind-point', point: `p-${text}`, at });
    this.emit({ type: 'turn', phase: 'started', turnId: text });
  }
  async steer(text: string, images?: AgentImage[]): Promise<void> {
    if (this.steerGate) await this.steerGate;
    if (this.steerFails) throw new Error(this.steerFails);
    this.steers.push({ text, ...(images ? { images } : {}) });
  }
  async compact(): Promise<void> {
    if (this.compactGate) await this.compactGate;
  }
  async goal(): Promise<string> {
    if (this.goalGate) await this.goalGate;
    return 'ok';
  }
  async rewind(): Promise<{ kind: 'files'; files: string[] }> {
    return { kind: 'files', files: [] };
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

async function setup(adapter = new BatchAdapter()) {
  const out: AgentLogEntry[] = [];
  const session = new HostSession(adapter, (e) => out.push(e), () => {}, new EventLog('e1'));
  await session.start('/x');
  const of = <T extends AgentEvent['type']>(t: T) => out.map((e) => e.event).filter((e): e is Extract<AgentEvent, { type: T }> => e.type === t);
  const queueIds = () => of('queue').map((q) => q.items.map((i) => i.id));
  const ended = (turnId = '') => adapter.emit({ type: 'turn', phase: 'ended', turnId, outcome: 'ok' });
  const view = () => out.reduce(foldAgentEvent, emptyAgentView());
  const rows = () => view().entries.flatMap((e) => (e.type === 'user' ? [{ text: e.text, point: e.point, images: e.images?.length ?? 0 }] : []));
  /** Queue `texts` behind a running first turn. */
  const queue = async (...texts: string[]) => {
    for (const text of texts) await session.handle({ op: 'send', text });
  };
  return { adapter, session, out, of, queueIds, ended, view, rows, queue };
}

const big = (name: string, bytes: number): AgentImage => ({ mimeType: 'image/png', data: pngOfSize(bytes), name });

describe('isQueuedCommand', () => {
  it('a message starting with / or ! (after spaces) is a command; anything else is words', () => {
    for (const t of ['/review', '/compact keep it', '  /model', '!ls', '!!ls', '\n/goal x']) expect(isQueuedCommand(t)).toBe(true);
    for (const t of ['hello', 'see /tmp/x', 'a\n/review', 'wow!', '', ' ']) expect(isQueuedCommand(t)).toBe(false);
  });
});

describe('HostSession: queued messages go together when the turn ends', () => {
  it('one queued message goes alone, as before', async () => {
    const { adapter, ended, queue, rows } = await setup();
    await queue('first', 'second');
    ended('first');
    expect(adapter.sends.map((s) => s.text)).toEqual(['first', 'second']);
    expect(rows().map((r) => r.text)).toEqual(['first', 'second']);
  });

  it('two queued messages are one message, joined with one line break, one user row, one queue event', async () => {
    const { adapter, ended, queue, rows, queueIds, of } = await setup();
    await queue('first', 'two', 'three');
    const queuesBefore = of('queue').length;
    ended('first');
    expect(adapter.sends.map((s) => s.text)).toEqual(['first', 'two\nthree']);
    expect(rows()).toEqual([
      { text: 'first', point: 'p-first', images: 0 },
      { text: 'two\nthree', point: 'p-two\nthree', images: 0 },
    ]);
    // The queue empties in one step.
    expect(of('queue').length - queuesBefore).toBe(1);
    expect(queueIds().at(-1)).toEqual([]);
  });

  it('N queued messages, in queue order, as one; a message sent during that turn waits for the next', async () => {
    const { adapter, session, ended, queue } = await setup();
    await queue('first', 'a', 'b', 'c', 'd', 'e');
    ended('first');
    expect(adapter.sends.at(-1)!.text).toBe('a\nb\nc\nd\ne');
    await session.handle({ op: 'send', text: 'later' });
    expect(adapter.sends).toHaveLength(2);
    ended();
    expect(adapter.sends.at(-1)!.text).toBe('later');
  });

  it('a command is never joined: text before it, the command, text after it go as three turns, in order', async () => {
    const { adapter, ended, queue, rows } = await setup();
    await queue('first', 'a', 'b', '/review main', 'c', '!ls', 'd', 'e');
    ended('first');
    ended();
    ended();
    ended();
    ended();
    expect(adapter.sends.map((s) => s.text)).toEqual(['first', 'a\nb', '/review main', 'c', '!ls', 'd\ne']);
    expect(rows().map((r) => r.text)).toEqual(['first', 'a\nb', '/review main', 'c', '!ls', 'd\ne']);
  });

  it('two commands in a row go one per turn', async () => {
    const { adapter, ended, queue } = await setup();
    await queue('first', '/compact', '/model x');
    ended('first');
    ended();
    expect(adapter.sends.map((s) => s.text)).toEqual(['first', '/compact', '/model x']);
  });

  it('a cancel before the turn ends takes the message out of the batch; one after is refused as already sent', async () => {
    const { adapter, session, ended, queue } = await setup();
    await queue('first', 'a', 'b', 'c');
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q3' })).toEqual({ ok: true, text: 'b' });
    ended('first');
    expect(adapter.sends.at(-1)!.text).toBe('a\nc');
    // Every message of the batch left the queue as sent, so Edit and Cancel on a stale row say so.
    for (const id of ['q2', 'q4']) {
      expect(await session.handle({ op: 'queue-cancel', queueId: id })).toEqual({ ok: false, error: 'That message was already sent' });
      expect(await session.handle({ op: 'queue-send-now', queueId: id })).toEqual({ ok: false, error: 'That message was already sent' });
    }
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q3' })).toMatchObject({ ok: false, error: expect.stringContaining('taken back') });
  });

  it('Send now of one of several steers only that one; the rest still go together at the turn end', async () => {
    const { adapter, session, ended, queue, rows } = await setup();
    await queue('first', 'a', 'b', 'c');
    expect(await session.handle({ op: 'queue-send-now', queueId: 'q3' })).toEqual({ ok: true });
    expect(adapter.steers).toEqual([{ text: 'b' }]);
    ended('first');
    expect(adapter.sends.map((s) => s.text)).toEqual(['first', 'a\nc']);
    expect(rows().map((r) => r.text)).toEqual(['first', 'b', 'a\nc']);
  });

  it('one rewind point per batch: on its one row, and a second point for that row goes nowhere', async () => {
    const { adapter, ended, queue, rows, out } = await setup();
    await queue('first', 'a', 'b');
    ended('first');
    const at = adapter.sends.at(-1)!.at!;
    adapter.emit({ type: 'rewind-point', point: 'again', at });
    expect(rows().map((r) => r.point)).toEqual(['p-first', 'p-a\nb']);
    expect(out.filter((e) => e.event.type === 'rewind-point')).toHaveLength(2);
    // The batch is one message handed to the harness: one token.
    expect(new Set(adapter.sends.map((s) => s.at)).size).toBe(2);
  });

  it('a view that replays the log sees one row for the batch and the queue empty', async () => {
    const { ended, queue, view } = await setup();
    await queue('first', 'a', 'b');
    ended('first');
    const v = view();
    expect(v.queue).toEqual([]);
    expect(v.entries.filter((e) => e.type === 'user').map((e) => (e.type === 'user' ? e.text : ''))).toEqual(['first', 'a\nb']);
  });

  it('the queue limit and ids are unchanged', async () => {
    const { session, queueIds } = await setup();
    const replies = [];
    for (let i = 0; i < QUEUE_LIMIT + 2; i += 1) replies.push(await session.handle({ op: 'send', text: String(i) }));
    expect(replies.filter((r) => !r.ok)).toHaveLength(1);
    expect(queueIds().at(-1)).toEqual(Array.from({ length: QUEUE_LIMIT }, (_, i) => `q${i + 2}`));
  });

  it('a message queued during a rewind apply goes with the others once it ends', async () => {
    const { adapter, session, queue } = await setup();
    let release!: () => void;
    adapter.rewind = async () => {
      await new Promise<void>((r) => (release = r));
      return { kind: 'files', files: [] };
    };
    const apply = session.handle({ op: 'rewind', point: 'p', mode: 'apply', expect: { kind: 'files', files: [] } });
    await queue('a');
    expect(await session.handle({ op: 'send', text: 'b' })).toMatchObject({ note: 'Message queued until the rewind ends' });
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: false, error: expect.stringContaining('rewind is running') });
    release();
    await apply;
    expect(adapter.sends.map((s) => s.text)).toEqual(['a\nb']);
  });
});

describe('HostSession: images of queued messages sent together', () => {
  it('concatenates the images in queue order, with the texts', async () => {
    const { adapter, session, ended, rows } = await setup();
    await session.handle({ op: 'send', text: 'first' });
    await session.handle({ op: 'send', text: 'a', images: [pngImage('1.png')] });
    await session.handle({ op: 'send', text: 'b' });
    await session.handle({ op: 'send', text: 'c', images: [pngImage('2.png'), pngImage('3.png')] });
    ended('first');
    expect(adapter.sends.at(-1)!.text).toBe('a\nb\nc');
    expect(adapter.sends.at(-1)!.images!.map((i) => i.name)).toEqual(['1.png', '2.png', '3.png']);
    expect(rows().at(-1)).toMatchObject({ text: 'a\nb\nc', images: 3 });
    expect(rows()).toHaveLength(2);
  });

  it('splits at the image count of one message: the message that would pass it starts the next batch', async () => {
    const { adapter, session, ended } = await setup();
    await session.handle({ op: 'send', text: 'first' });
    await session.handle({ op: 'send', text: 'a', images: [pngImage(), pngImage(), pngImage()] });
    await session.handle({ op: 'send', text: 'b', images: [pngImage(), pngImage()] });
    await session.handle({ op: 'send', text: 'c' });
    ended('first');
    expect(adapter.sends.at(-1)).toMatchObject({ text: 'a' });
    expect(adapter.sends.at(-1)!.images).toHaveLength(3);
    ended();
    expect(adapter.sends.at(-1)).toMatchObject({ text: 'b\nc' });
    expect(adapter.sends.at(-1)!.images).toHaveLength(2);
    expect(3 + 2).toBeGreaterThan(AGENT_IMAGES_MAX);
  });

  it('splits at the bytes of one message', async () => {
    const { adapter, session, ended } = await setup();
    await session.handle({ op: 'send', text: 'first' });
    await session.handle({ op: 'send', text: 'a', images: [big('a.png', 3_000_000)] });
    await session.handle({ op: 'send', text: 'b', images: [big('b.png', 3_000_000)] });
    ended('first');
    expect(adapter.sends.at(-1)!.text).toBe('a');
    ended();
    expect(adapter.sends.at(-1)!.text).toBe('b');
  });

  it("drops a message whose images the model in use cannot take, with its text in the error; the others go together", async () => {
    const { adapter, session, ended, of } = await setup();
    await session.handle({ op: 'send', text: 'first' });
    await session.handle({ op: 'send', text: 'a' });
    await session.handle({ op: 'send', text: 'pic', images: [pngImage()] });
    await session.handle({ op: 'send', text: 'b' });
    adapter.images = false;
    ended('first');
    expect(adapter.sends.at(-1)).toEqual({ text: 'a\nb', at: expect.any(Number) });
    expect(of('error').at(-1)!.message).toMatch(/Its text: pic$/);
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q3' })).toEqual({ ok: false, error: 'That message was already sent' });
  });
});

describe('HostSession: Send all now', () => {
  it('steers every queued message as one, never a second turn; the reply counts them and the queue empties once', async () => {
    const { adapter, session, queue, of, queueIds, rows, ended } = await setup();
    await queue('first', 'a', 'b', 'c');
    const before = of('queue').length;
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: true, sent: 3 });
    expect(adapter.steers).toEqual([{ text: 'a\nb\nc' }]);
    expect(adapter.sends).toHaveLength(1);
    expect(of('queue').length - before).toBe(1);
    expect(queueIds().at(-1)).toEqual([]);
    // One row, and no rewind point: a message added to a running turn has none.
    expect(rows()).toEqual([
      { text: 'first', point: 'p-first', images: 0 },
      { text: 'a\nb\nc', point: undefined, images: 0 },
    ]);
    ended('first');
    expect(adapter.sends).toHaveLength(1);
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q2' })).toEqual({ ok: false, error: 'That message was already sent' });
  });

  it('sends only the plain messages before the first command; the command and what follows stay queued', async () => {
    const { adapter, session, queue, queueIds, ended } = await setup();
    await queue('first', 'a', 'b', '/review', 'c');
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: true, sent: 2 });
    expect(adapter.steers).toEqual([{ text: 'a\nb' }]);
    expect(queueIds().at(-1)).toEqual(['q4', 'q5']);
    ended('first');
    ended();
    expect(adapter.sends.map((s) => s.text)).toEqual(['first', '/review', 'c']);
  });

  it('refuses, the queue untouched: nothing queued, a command next, a harness that cannot steer', async () => {
    const { adapter, session, queue, queueIds, of } = await setup();
    await queue('first');
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: false, error: 'No message is queued' });
    await queue('/compact', 'a');
    const queues = of('queue').length;
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: false, error: expect.stringContaining('is a command') });
    adapter.canSteer = false;
    await session.handle({ op: 'queue-cancel', queueId: 'q2' });
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: false, error: expect.stringContaining('cannot take a message') });
    expect(adapter.steers).toEqual([]);
    expect(queueIds().at(-1)).toEqual(['q3']);
    expect(of('queue').length).toBe(queues + 1);
  });

  it('a harness that refuses the steer leaves every message queued where it was, not sent, not shown', async () => {
    const { adapter, session, queue, queueIds, rows, ended } = await setup();
    await queue('first', 'a', 'b');
    adapter.steerFails = 'turn changed';
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: false, error: expect.stringContaining('turn changed') });
    expect(queueIds().at(-1)).toEqual(['q2', 'q3']);
    expect(rows().map((r) => r.text)).toEqual(['first']);
    // Still the user's to take back, and sent together at the turn end, shown once.
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q3' })).toEqual({ ok: true, text: 'b' });
    ended('first');
    expect(adapter.sends.at(-1)!.text).toBe('a');
    expect(rows().map((r) => r.text)).toEqual(['first', 'a']);
  });

  it('a cancel while the steer is on its way is refused as already sent', async () => {
    const { adapter, session, queue } = await setup();
    await queue('first', 'a', 'b');
    let release!: () => void;
    adapter.steerGate = new Promise<void>((r) => (release = r));
    const all = session.handle({ op: 'queue-send-all-now' });
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q3' })).toEqual({ ok: false, error: 'That message was already sent' });
    release();
    expect(await all).toEqual({ ok: true, sent: 2 });
  });

  it('refuses while a goal change or a compaction is on its way', async () => {
    const { adapter, session, queue } = await setup();
    let releaseGoal!: () => void;
    adapter.goalGate = new Promise<void>((r) => (releaseGoal = r));
    await queue('first', 'a');
    const goal = session.handle({ op: 'goal', action: 'set', objective: 'x' });
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: false, error: expect.stringContaining('goal change is running') });
    releaseGoal();
    await goal;

    const idle = await setup();
    let releaseCompact!: () => void;
    idle.adapter.compactGate = new Promise<void>((r) => (releaseCompact = r));
    const compact = idle.session.handle({ op: 'compact' });
    // The compaction is the session's turn: a message waits, and is not added to it.
    idle.adapter.emit({ type: 'turn', phase: 'started', turnId: 'compact' });
    await idle.queue('a');
    expect(await idle.session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: false, error: expect.stringContaining('compaction is running') });
    releaseCompact();
    await compact;
    expect(adapter.steers).toEqual([]);
    expect(idle.adapter.steers).toEqual([]);
    // Once it was answered, Send all now works again.
    idle.ended('compact');
    await idle.queue('b', 'c');
    expect(await idle.session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: true, sent: 2 });
  });

  it('refuses before the harness is ready', async () => {
    const adapter = new BatchAdapter();
    let ready!: () => void;
    adapter.startGate = new Promise<void>((r) => (ready = r));
    const session = new HostSession(adapter, () => {}, () => {}, new EventLog('e1'));
    const started = session.start('/x');
    await session.handle({ op: 'send', text: 'a' });
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: false, error: expect.stringContaining('not ready') });
    ready();
    await started;
    expect(adapter.sends.map((s) => s.text)).toEqual(['a']);
  });

  it('takes the images along, in order, within one message; refuses a first message whose images the model cannot take', async () => {
    const { adapter, session, queueIds } = await setup();
    await session.handle({ op: 'send', text: 'first' });
    await session.handle({ op: 'send', text: 'a', images: [pngImage('1.png'), pngImage('2.png')] });
    await session.handle({ op: 'send', text: 'b', images: [pngImage('3.png')] });
    await session.handle({ op: 'send', text: 'c', images: [pngImage('4.png'), pngImage('5.png')] });
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: true, sent: 2 });
    expect(adapter.steers[0]!.text).toBe('a\nb');
    expect(adapter.steers[0]!.images!.map((i) => i.name)).toEqual(['1.png', '2.png', '3.png']);
    expect(queueIds().at(-1)).toEqual(['q4']);
    adapter.images = false;
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: false, error: IMAGES_REFUSED });
    expect(queueIds().at(-1)).toEqual(['q4']);
  });

  it('with no turn running and the harness ready, what can go together starts the next turn', async () => {
    const { adapter, session, ended, queue } = await setup();
    await queue('first');
    ended('first');
    // The engine sends a queue as soon as it can, so nothing waits here: Send all now has nothing to do.
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: false, error: 'No message is queued' });
    expect(adapter.sends.map((s) => s.text)).toEqual(['first']);
  });
});

describe('HostSession: a steer on its way holds everything else', () => {
  /** Hold the adapter's next steer; `fail` refuses it when released. */
  const hold = (adapter: BatchAdapter) => {
    let release!: () => void;
    adapter.steerGate = new Promise<void>((r) => (release = r));
    return {
      succeed: () => release(),
      fail: (why = 'no turn is running') => {
        adapter.steerFails = why;
        release();
      },
    };
  };

  it('the turn ends while Send all now is on its way and the steer is refused: the messages go as the next turn', async () => {
    const { adapter, session, queue, ended, queueIds, rows } = await setup();
    await queue('first', 'a', 'b');
    const steer = hold(adapter);
    const all = session.handle({ op: 'queue-send-all-now' });
    ended('first');
    // Held: nothing goes ahead of the messages on their way.
    expect(adapter.sends.map((s) => s.text)).toEqual(['first']);
    steer.fail();
    expect(await all).toEqual({ ok: false, error: expect.stringContaining('no turn is running') });
    expect(adapter.sends.map((s) => s.text)).toEqual(['first', 'a\nb']);
    expect(queueIds().at(-1)).toEqual([]);
    expect(rows().map((r) => r.text)).toEqual(['first', 'a\nb']);
  });

  it('a message queued while the refused steer was on its way stays behind the restored ones', async () => {
    const { adapter, session, queue, ended, rows } = await setup();
    await queue('first', 'a', 'b');
    const steer = hold(adapter);
    const all = session.handle({ op: 'queue-send-all-now' });
    ended('first');
    expect(await session.handle({ op: 'send', text: 'c' })).toMatchObject({ ok: true, note: expect.stringContaining('queued') });
    expect(adapter.sends).toHaveLength(1);
    steer.fail();
    await all;
    expect(adapter.sends.map((s) => s.text)).toEqual(['first', 'a\nb\nc']);
    expect(rows().map((r) => r.text)).toEqual(['first', 'a\nb\nc']);
  });

  it('a steer taken after the turn ended is shown, then what was queued meanwhile goes as the next turn', async () => {
    const { adapter, session, queue, ended, rows } = await setup();
    await queue('first', 'a', 'b');
    const steer = hold(adapter);
    const all = session.handle({ op: 'queue-send-all-now' });
    ended('first');
    await queue('c');
    steer.succeed();
    expect(await all).toEqual({ ok: true, sent: 2 });
    expect(adapter.steers).toEqual([{ text: 'a\nb' }]);
    expect(adapter.sends.map((s) => s.text)).toEqual(['first', 'c']);
    expect(rows().map((r) => r.text)).toEqual(['first', 'a\nb', 'c']);
  });

  it('Send now of one message refused after the turn ended goes back where it was, then the queue drains in order', async () => {
    const { adapter, session, queue, ended, rows } = await setup();
    await queue('first', 'a', 'b', 'c');
    const steer = hold(adapter);
    const now = session.handle({ op: 'queue-send-now', queueId: 'q3' });
    ended('first');
    await queue('d');
    expect(adapter.sends).toHaveLength(1);
    steer.fail();
    expect(await now).toMatchObject({ ok: false, error: expect.stringContaining('no turn is running') });
    expect(adapter.sends.map((s) => s.text)).toEqual(['first', 'a\nb\nc\nd']);
    expect(rows().map((r) => r.text)).toEqual(['first', 'a\nb\nc\nd']);
  });

  it('refuses a rewind, a compaction, a shell command and another Send now while a steer is on its way', async () => {
    const { adapter, session, queue, ended } = await setup();
    adapter.shell = async () => {};
    const caps = adapter.capabilities;
    adapter.capabilities = () => ({ ...(caps() as object), shell: { excludeFromContext: false } }) as never;
    await queue('first', 'a', 'b');
    const steer = hold(adapter);
    const now = session.handle({ op: 'queue-send-now', queueId: 'q2' });
    ended('first');
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: false, error: STEER_BUSY });
    expect(await session.handle({ op: 'queue-send-now', queueId: 'q3' })).toEqual({ ok: false, error: STEER_BUSY });
    expect(await session.handle({ op: 'compact' })).toEqual({ ok: false, error: expect.stringContaining('being added to the turn') });
    expect(await session.handle({ op: 'shell', command: 'ls' })).toEqual({ ok: false, error: expect.stringContaining('being added to the turn') });
    // The queue holds b; with it emptied the rewind is still refused while the steer goes.
    await session.handle({ op: 'queue-cancel', queueId: 'q3' });
    expect(await session.handle({ op: 'rewind', point: 'p', mode: 'preview' })).toEqual({ ok: false, error: expect.stringContaining('idle') });
    steer.succeed();
    expect(await now).toEqual({ ok: true });
    expect(await session.handle({ op: 'rewind', point: 'p', mode: 'preview' })).toMatchObject({ ok: true });
  });
});

describe('HostSession: a send refused before it reaches the harness', () => {
  it('puts the batch back at the front, still the user\'s, and tries it again with the next message', async () => {
    const { adapter, session, queue, ended, queueIds, of, view, out } = await setup();
    await queue('first', 'a', 'b');
    adapter.sendFails = { times: 1, error: 'the session is starting' };
    ended('first');
    expect(of('error').at(-1)!.message).toBe('the session is starting. They are back in the queue.');
    expect(queueIds().at(-1)).toEqual(['q2', 'q3']);
    expect(view().state).toBe('idle');
    // Not marked sent: Edit and Cancel still work.
    expect(await session.handle({ op: 'queue-cancel', queueId: 'q3' })).toEqual({ ok: true, text: 'b' });
    await session.handle({ op: 'send', text: 'c' });
    expect(adapter.sends.map((s) => s.text)).toEqual(['first', 'a\nc']);
    expect(queueIds().at(-1)).toEqual([]);
    // The refused attempt's row awaits no point: one reported for it goes nowhere.
    const refusedAt = out.find((e) => e.event.type === 'user' && e.event.text === 'a\nb')!.seq;
    const points = out.filter((e) => e.event.type === 'rewind-point').length;
    adapter.emit({ type: 'rewind-point', point: 'late', at: refusedAt });
    expect(out.filter((e) => e.event.type === 'rewind-point')).toHaveLength(points);
  });

  it('Send all now with no turn running counts only the messages handed the harness, never one dropped for its images', async () => {
    const { adapter, session, ended, queueIds } = await setup();
    await session.handle({ op: 'send', text: 'first' });
    await session.handle({ op: 'send', text: 'pic', images: [pngImage()] });
    await session.handle({ op: 'send', text: 'b' });
    adapter.sendFails = { times: 1, error: 'busy' };
    ended('first');
    expect(queueIds().at(-1)).toEqual(['q2', 'q3']);
    adapter.images = false;
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: true, sent: 1 });
    expect(adapter.sends.at(-1)!.text).toBe('b');
  });

  it('Send all now with no turn running is refused when the harness refuses the send again', async () => {
    const { adapter, session, ended, queueIds } = await setup();
    await session.handle({ op: 'send', text: 'first' });
    await session.handle({ op: 'send', text: 'a' });
    adapter.sendFails = { times: 2, error: 'busy' };
    ended('first');
    expect(await session.handle({ op: 'queue-send-all-now' })).toEqual({ ok: false, error: expect.stringContaining('back in the queue') });
    expect(queueIds().at(-1)).toEqual(['q2']);
  });
});
