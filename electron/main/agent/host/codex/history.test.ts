import { describe, expect, it } from 'vitest';
import { HISTORY_LIMIT, HISTORY_PAGES, HISTORY_ROWS, historyEvents, historyRow, historyRowsWithPoints, markTurnStarts } from './history';
import type { ThreadItem } from './protocol';

const message = (i: number): ThreadItem => ({ type: 'agentMessage', id: `m${i}`, text: `row ${i}` });
const hidden = (i: number): ThreadItem => ({ type: 'functionCallOutput', id: `h${i}` });

describe('codex history rows', () => {
  it('renders nothing for the item types that are not rows, so they never count as one', () => {
    for (const type of ['functionCallOutput', 'plan', 'contextCompaction', 'hookPrompt', 'imageView', 'imageGeneration', 'sleep']) {
      expect(historyRow({ type, id: 'x' } as ThreadItem)).toBeNull();
    }
    expect(historyRow({ type: 'userMessage', id: 'u', content: [{ type: 'image' }] })).toBeNull();
    expect(historyRow({ type: 'userMessage', id: 'u', content: [{ type: 'text', text: ' hi ' }] })).toEqual({ type: 'user', text: 'hi' });
    expect(historyRow(message(1))).toMatchObject({ type: 'item', item: { id: 'm1', kind: 'message' } });
  });

  it('a whole-thread read shows the newest items that make the rows, and counts the items left out', () => {
    // One row per 4 items: 200 rows take the newest 797 (the oldest of them a row).
    const items = Array.from({ length: 1000 }, (_, i) => (i % 4 === 3 ? message(i) : hidden(i)));
    const events = historyEvents({ id: 'T', turns: [{ items }] });
    expect(events[0]).toEqual({ type: 'notice', level: 'info', code: 'history', text: '203 earlier items are not shown' });
    expect(events.slice(1)).toHaveLength(HISTORY_ROWS);
  });

  it('a whole-thread read stays within the item budget of a paged read', () => {
    const items = Array.from({ length: 3000 }, (_, i) => (i % 100 === 99 ? message(i) : hidden(i)));
    const events = historyEvents({ id: 'T', turns: [{ items }] });
    const budget = HISTORY_LIMIT * HISTORY_PAGES;
    expect(events[0]).toMatchObject({ text: `${3000 - budget} earlier items are not shown` });
    expect(events.slice(1)).toHaveLength(budget / 100);
  });

  it('a whole-thread read of a short thread shows it all with no notice', () => {
    const events = historyEvents({ id: 'T', turns: [{ items: [hidden(0), message(1)] }] });
    expect(events).toMatchObject([{ type: 'item', item: { id: 'm1' } }]);
  });
});

describe('rewind points of history rows', () => {
  const msg = (id: string, text: string) => ({ type: 'userMessage', id, content: [{ type: 'text', text }] }) as never;
  const reply = (id: string) => ({ type: 'agentMessage', id, text: 'ok' }) as never;

  it('a whole-thread read: the first item of a turn, when it is a message, carries the turn', () => {
    const events = historyEvents({
      id: 'T',
      turns: [
        { id: 'A', items: [msg('a', 'first'), reply('ra'), msg('a2', 'steered')] },
        { id: 'B', items: [reply('rb')] },
        { items: [msg('c', 'no turn id')] },
      ],
    });
    expect(events.filter((e) => e.type === 'user')).toEqual([
      { type: 'user', text: 'first', point: 'A' },
      { type: 'user', text: 'steered' },
      { type: 'user', text: 'no turn id' },
    ]);
  });

  it('a paged read marks a turn start by the next older item, or by reaching the thread start', () => {
    const newestFirst = [
      { item: msg('b', 'second'), turnId: 'B' },
      { item: reply('ra'), turnId: 'A' },
      { item: msg('a', 'first'), turnId: 'A' },
    ];
    expect(markTurnStarts(newestFirst, true).map((e) => e.startsTurn)).toEqual([true, false, true]);
    expect(markTurnStarts(newestFirst, false).map((e) => e.startsTurn)).toEqual([false, false, true]);
    expect(historyRowsWithPoints(markTurnStarts(newestFirst, false))).toEqual([
      { type: 'user', text: 'first' },
      { type: 'item', item: expect.objectContaining({ id: 'ra' }) },
      { type: 'user', text: 'second', point: 'B' },
    ]);
  });
});
