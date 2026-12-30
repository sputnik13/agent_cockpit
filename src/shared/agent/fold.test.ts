import { describe, expect, it } from 'vitest';
import { emptyAgentView, entrySize, foldAgentEvent, type AgentView } from './fold';
import { EARLIER_HISTORY_CODE, type AgentEvent } from './types';

const fold = (events: AgentEvent[], from: AgentView = emptyAgentView('e')): AgentView =>
  events.reduce((v, event, i) => foldAgentEvent(v, { epoch: 'e', seq: from.seq + i + 1, event }), from);

describe('foldAgentEvent: plan limits', () => {
  it('keeps the latest limits whole, and starts with none', () => {
    const a = { type: 'limits', fiveHour: { used: 10 }, sevenDay: { used: 20, resetsAt: 5 } } as const;
    const b = { type: 'limits', fiveHour: { used: 30 } } as const;
    expect(fold([a, b]).limits).toEqual(b);
    expect(emptyAgentView().limits).toBeNull();
  });
});

describe('foldAgentEvent: the send queue', () => {
  const a = { id: 'q1', text: 'one' };
  const b = { id: 'q2', text: 'two' };

  it('takes the latest queue as a whole, without touching the transcript', () => {
    const view = fold([{ type: 'queue', items: [a, b] }, { type: 'queue', items: [b] }]);
    expect(view.queue).toEqual([b]);
    expect(view.entries).toEqual([]);
    expect(view.size).toBe(0);
  });

  it('clears the queue when the session ends', () => {
    const view = fold([{ type: 'queue', items: [a] }, { type: 'status', state: 'ended' }]);
    expect(view.queue).toEqual([]);
  });

  it('starts with an empty queue, and a view without the field (an older engine) merges to one', () => {
    expect(emptyAgentView().queue).toEqual([]);
    const old = { ...emptyAgentView('e') } as Partial<AgentView>;
    delete old.queue;
    expect({ ...emptyAgentView(), ...old }.queue).toEqual([]);
  });

  it('a new epoch starts with an empty queue', () => {
    const view = fold([{ type: 'queue', items: [a] }]);
    const next = foldAgentEvent(view, { epoch: 'f', seq: 1, event: { type: 'status', state: 'idle' } });
    expect(next.queue).toEqual([]);
  });
});

describe('foldAgentEvent: the goal', () => {
  const goal = { objective: 'ship it', status: 'active', tokenBudget: 100, tokensUsed: 5 } as const;

  it('takes the latest goal as a whole, and null clears it, without touching the transcript', () => {
    expect(fold([{ type: 'goal', goal }]).goal).toEqual(goal);
    const cleared = fold([{ type: 'goal', goal }, { type: 'goal', goal: null }]);
    expect(cleared.goal).toBeNull();
    expect(cleared.entries).toEqual([]);
  });

  it('starts with none, and a view without the field (an older host) merges to none', () => {
    expect(emptyAgentView().goal).toBeNull();
    const old = { ...emptyAgentView('e') } as Partial<AgentView>;
    delete old.goal;
    expect({ ...emptyAgentView(), ...old }.goal).toBeNull();
  });
});

describe('foldAgentEvent: the session name and the extensions status', () => {
  const status = { title: 'pi - project', statuses: [{ key: 'a', text: 'ready' }], widgets: [{ key: 'w', lines: ['one'] }] };

  it('takes the latest name and status as a whole; null clears each; the transcript is untouched', () => {
    const v = fold([{ type: 'name', name: 'From an extension' }, { type: 'extensions', status }]);
    expect(v.sessionName).toBe('From an extension');
    expect(v.extensionStatus).toEqual(status);
    const cleared = fold([{ type: 'name', name: null }, { type: 'extensions', status: null }], v);
    expect(cleared.sessionName).toBeNull();
    expect(cleared.extensionStatus).toBeNull();
    expect(cleared.entries).toEqual([]);
  });

  it('the extensions status goes when the session ends; the name stays', () => {
    const v = fold([{ type: 'name', name: 'n' }, { type: 'extensions', status }, { type: 'status', state: 'ended' }]);
    expect(v.extensionStatus).toBeNull();
    expect(v.sessionName).toBe('n');
  });

  it('starts with neither, and a view without the fields (an older host) merges to neither', () => {
    expect(emptyAgentView().sessionName).toBeNull();
    expect(emptyAgentView().extensionStatus).toBeNull();
    const old = { ...emptyAgentView('e') } as Partial<AgentView>;
    delete old.sessionName;
    delete old.extensionStatus;
    const merged = { ...emptyAgentView(), ...old };
    expect(merged.sessionName).toBeNull();
    expect(merged.extensionStatus).toBeNull();
  });
});

describe('foldAgentEvent: earlier history', () => {
  const notice: AgentEvent = { type: 'notice', level: 'info', code: EARLIER_HISTORY_CODE, text: 'Earlier items are not shown' };
  const item = (id: string): AgentEvent & { type: 'item' } => ({ type: 'item', item: { id, kind: 'message', title: '', status: 'completed', output: id } });
  const shown = (v: AgentView): string[] => v.entries.map((e) => (e.type === 'item' ? e.item.id : e.type === 'user' ? `u:${e.text}` : e.type));

  it('puts older rows right after the notice, before every row shown so far, in their order', () => {
    const view = fold([
      { type: 'notice', level: 'info', code: 'permission-mode', text: 'stricter' },
      notice,
      { type: 'user', text: 'three' },
      item('c'),
      { type: 'earlier-history', rows: [{ type: 'user', text: 'one' }, item('a'), { type: 'user', text: 'two' }, item('b')], more: true },
      item('live'),
    ]);
    expect(shown(view)).toEqual(['notice', 'notice', 'u:one', 'a', 'u:two', 'b', 'u:three', 'c', 'live']);
    expect(new Set(view.entries.map((e) => e.key)).size).toBe(view.entries.length);
    expect(view.size).toBe(view.entries.reduce((n, e) => n + entrySize(e), 0));
  });

  it('removes the notice once the thread start is shown, and pages further back in order', () => {
    const view = fold([
      notice,
      item('c'),
      { type: 'earlier-history', rows: [item('b')], more: true },
      { type: 'earlier-history', rows: [item('a')], more: false },
    ]);
    expect(shown(view)).toEqual(['a', 'b', 'c']);
    expect(view.size).toBe(view.entries.reduce((n, e) => n + entrySize(e), 0));
  });

  it('never adds an item that is already shown', () => {
    const view = fold([notice, item('b'), { type: 'earlier-history', rows: [item('a'), item('b'), item('a')], more: true }]);
    expect(shown(view)).toEqual(['notice', 'a', 'b']);
  });

  it('adds nothing when there is no notice to put the rows after (none shown, or cut by the cap)', () => {
    const view = fold([item('c'), { type: 'earlier-history', rows: [item('a')], more: false }]);
    expect(shown(view)).toEqual(['c']);
  });

  it('a replayed event is folded once', () => {
    const once = fold([notice, item('c'), { type: 'earlier-history', rows: [{ type: 'user', text: 'one' }], more: true }]);
    const again = foldAgentEvent(once, { epoch: 'e', seq: once.seq, event: { type: 'earlier-history', rows: [{ type: 'user', text: 'one' }], more: true } });
    expect(shown(again)).toEqual(['notice', 'u:one', 'c']);
  });
});

describe('foldAgentEvent: images in a prompt', () => {
  it('keeps what a message carried on its entry and counts its thumbnails in the size', () => {
    const images = [{ mimeType: 'image/png' as const, bytes: 70, name: 'a.png', thumbnail: 'data:image/png;base64,AAAA' }];
    const v = fold([{ type: 'user', text: 'look', images }]);
    expect(v.entries[0]).toMatchObject({ type: 'user', text: 'look', images });
    expect(v.size).toBe(fold([{ type: 'user', text: 'look' }]).size + 40 + 'a.png'.length + images[0]!.thumbnail.length);
  });

  it('keeps the placeholders of an earlier page of history', () => {
    const notice: AgentEvent = { type: 'notice', level: 'info', code: EARLIER_HISTORY_CODE, text: 'Earlier items are not shown' };
    const v = fold([notice, { type: 'earlier-history', rows: [{ type: 'user', text: 'old', images: [{ mimeType: 'image/gif' }] }, { type: 'user', text: 'plain' }], more: true }]);
    const users = v.entries.filter((e) => e.type === 'user');
    expect(users[0]).toMatchObject({ text: 'old', images: [{ mimeType: 'image/gif' }] });
    expect(users[1]).not.toHaveProperty('images');
    expect(v.size).toBe(v.entries.reduce((n, e) => n + entrySize(e), 0));
  });

  it('adds no images field for a text-only message (an older host)', () => {
    expect(fold([{ type: 'user', text: 'plain' }]).entries[0]).toEqual({ key: 'u:1', type: 'user', text: 'plain' });
    expect(fold([{ type: 'user', text: 'plain', images: [] }]).entries[0]).not.toHaveProperty('images');
  });
});

describe('the Send now messages not read yet', () => {
  it('are the latest list, and an ended session holds none', () => {
    const at = (view: ReturnType<typeof emptyAgentView>, seq: number, event: Parameters<typeof foldAgentEvent>[1]['event']) =>
      foldAgentEvent(view, { epoch: 'e', seq, event });
    const listed = at(emptyAgentView(), 1, { type: 'send-now', items: [{ id: 'i', text: 'x' }] });
    expect(listed.sendNow).toEqual([{ id: 'i', text: 'x' }]);
    expect(at(listed, 2, { type: 'status', state: 'ended' }).sendNow).toEqual([]);
  });
});
