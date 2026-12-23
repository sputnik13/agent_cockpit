import { describe, expect, it } from 'vitest';
import { emptyAgentView, foldAgentEvent, type AgentPending, type AgentView } from './fold';
import {
  countSubagentStates,
  FINISHED_FOLD_MIN,
  foldFinished,
  hasSteps,
  selectSubagents,
  subagentCountsText,
  subagentSections,
} from './subagents';
import type { AgentEvent, AgentItem } from './types';

const item = (over: Partial<AgentItem> & { id: string }): AgentEvent => ({
  type: 'item',
  item: { kind: 'tool', title: over.id, status: 'completed', ...over },
});
const sub = (id: string, over: Partial<AgentItem> = {}): AgentEvent => item({ id, kind: 'subagent', status: 'running', ...over });
const approval = (requestId: string, itemId?: string): AgentPending => ({
  type: 'approval',
  requestId,
  kind: 'command',
  title: `run ${requestId}`,
  detail: '',
  choices: [],
  ...(itemId ? { itemId } : {}),
});
const viewOf = (events: AgentEvent[]): AgentView => {
  let view = emptyAgentView('e');
  events.forEach((event, i) => (view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event })));
  return view;
};
const states = (view: AgentView): Record<string, string> =>
  Object.fromEntries(selectSubagents(view).list.map((s) => [s.id, s.state]));

describe('selectSubagents', () => {
  it('finds none in a session without subagents, and every item belongs to the main thread', () => {
    const view = viewOf([item({ id: 'a' }), item({ id: 'b', parentId: 'a' })]);
    const got = selectSubagents(view);
    expect(got.list).toEqual([]);
    expect(got.ownerOf('b')).toBe('');
  });

  it('reads title, type, background, totals and the latest step from the item and its steps', () => {
    const view = viewOf([
      sub('s', { title: 'dig', input: 'find it', meta: { subagentType: 'Explore', background: true, tokens: 1200, durationMs: 9000 } }),
      item({ id: 'c1', parentId: 's', kind: 'command', title: 'ls' }),
      item({ id: 'm1', parentId: 's', kind: 'message', title: '', output: '\nLooking at the parser\nmore' }),
      sub('codex', { title: 'review', meta: { model: 'gpt-x', lastTool: 'Read', seconds: 4 } }),
      sub('bare', { title: '' }),
    ]);
    const [s, codex, bare] = selectSubagents(view).list;
    expect(s).toMatchObject({ title: 'dig', type: 'Explore', background: true, tokens: 1200, durationMs: 9000, latestStep: 'Looking at the parser', order: 0 });
    expect(codex).toMatchObject({ type: 'gpt-x', background: false, latestStep: 'Read', durationMs: 4000, tokens: null });
    expect(bare).toMatchObject({ title: 'Subagent', type: null, latestStep: null, durationMs: null });
  });

  it('follows the parent chain to the nearest subagent, through items that are not subagents', () => {
    const view = viewOf([
      sub('outer'),
      item({ id: 'tool', parentId: 'outer' }),
      item({ id: 'deep', parentId: 'tool' }),
      sub('inner', { parentId: 'outer' }),
      item({ id: 'step', parentId: 'inner' }),
      item({ id: 'orphan', parentId: 'gone' }),
      item({ id: 'self', parentId: 'self' }),
      item({ id: 'x', parentId: 'y' }),
      item({ id: 'y', parentId: 'x' }),
    ]);
    const got = selectSubagents(view);
    expect(['tool', 'deep', 'inner', 'step', 'orphan', 'self', 'x', 'outer', 'unknown'].map(got.ownerOf)).toEqual([
      'outer', 'outer', 'outer', 'inner', '', '', '', '', '',
    ]);
    expect(got.byId.get('inner')!.parentId).toBe('outer');
    expect(got.byId.get('outer')!.parentId).toBeNull();
    // Its own steps only: not those of a subagent it started.
    expect(got.byId.get('outer')!.latestStep).toBe('inner');
    expect(hasSteps(view.entries, got, 'inner')).toBe(true);
  });

  it('derives the state from the status, a waiting request and the end of the session', () => {
    const events: AgentEvent[] = [
      sub('run'),
      sub('done', { status: 'completed' }),
      sub('bad', { status: 'failed' }),
      sub('no', { status: 'declined' }),
      sub('cut', { status: 'interrupted' }),
    ];
    expect(states(viewOf(events))).toEqual({ run: 'running', done: 'completed', bad: 'failed', no: 'declined', cut: 'interrupted' });
    // Nothing runs in a session that has ended.
    expect(states(viewOf([...events, { type: 'status', state: 'ended' }])).run).toBe('interrupted');
    const got = selectSubagents(viewOf(events));
    expect(got.list.map((s) => s.active)).toEqual([true, false, false, false, false]);
  });

  it('marks a subagent needs-you for a request of its own step and of a subagent it started, never for its own launch', () => {
    const base: AgentEvent[] = [sub('outer'), sub('inner', { parentId: 'outer' }), item({ id: 'step', parentId: 'inner', status: 'running' }), sub('other')];
    const withPending = (pending: AgentPending[]): AgentView => ({ ...viewOf(base), pending });
    const nested = selectSubagents(withPending([approval('r1', 'step')]));
    expect(nested.list.map((s) => s.state)).toEqual(['needs-you', 'needs-you', 'running']);
    expect(nested.byId.get('outer')!.request?.requestId).toBe('r1');
    // Asking to start `other` is the main thread's request; one that names no item, or an item not in the view, is nobody's.
    expect(states(withPending([approval('r2', 'other'), approval('r3'), approval('r4', 'gone')]))).toEqual({ outer: 'running', inner: 'running', other: 'running' });
    // The first request wins.
    expect(selectSubagents(withPending([approval('r5', 'step'), approval('r6', 'step')])).byId.get('inner')!.request?.requestId).toBe('r5');
  });

  it('reads a view from an older host that has no pending list', () => {
    const view = { ...viewOf([sub('s')]), pending: undefined } as unknown as AgentView;
    expect(states(view)).toEqual({ s: 'running' });
  });
});

describe('subagent list', () => {
  it('counts states most urgent first and says them in words', () => {
    const view = { ...viewOf([sub('a'), sub('b', { status: 'completed' }), sub('c', { status: 'failed' }), sub('d'), item({ id: 'st', parentId: 'd' })]), pending: [approval('r', 'st')] };
    const { list } = selectSubagents(view);
    expect(countSubagentStates(list)).toEqual([
      { state: 'needs-you', count: 1 },
      { state: 'running', count: 1 },
      { state: 'failed', count: 1 },
      { state: 'completed', count: 1 },
    ]);
    expect(subagentCountsText(list)).toBe('1 needs you, 1 running, 1 failed, 1 done');
    expect(subagentCountsText([])).toBe('');
  });

  it('lists active needs-you first then by start, finished newest first, and nests a subagent under the one that started it', () => {
    const view = {
      ...viewOf([
        sub('a1'),
        sub('f1', { status: 'completed' }),
        sub('a2'),
        item({ id: 'st', parentId: 'a2' }),
        sub('a1-child', { parentId: 'a1' }),
        sub('f2', { status: 'failed' }),
        sub('f1-child', { parentId: 'f1', status: 'completed' }),
        sub('a1-done-child', { parentId: 'a1', status: 'completed' }),
      ]),
      pending: [approval('r', 'st')],
    };
    const { active, finished } = subagentSections(selectSubagents(view).list);
    expect(active.map((r) => [r.subagent.id, r.nested])).toEqual([
      ['a2', false],
      ['a1', false],
      ['a1-child', true],
    ]);
    // A finished subagent whose starter is still active stands on its own in Finished.
    expect(finished.map((r) => [r.subagent.id, r.nested])).toEqual([
      ['a1-done-child', false],
      ['f2', false],
      ['f1', false],
      ['f1-child', true],
    ]);
  });

  it('folds a long Finished section to the two newest and every one that did not succeed', () => {
    const events = Array.from({ length: FINISHED_FOLD_MIN + 3 }, (_, i) => sub(`s${i}`, { status: i === 1 ? 'failed' : i === 2 ? 'interrupted' : 'completed' }));
    const { finished } = subagentSections(selectSubagents(viewOf(events)).list);
    const folded = foldFinished(finished, false);
    expect(folded.shown.map((r) => r.subagent.id)).toEqual(['s7', 's6', 's2', 's1']);
    expect(folded.hidden).toBe(4);
    expect(foldFinished(finished, true)).toEqual({ shown: finished, hidden: 0 });
    const few = finished.slice(0, FINISHED_FOLD_MIN);
    expect(foldFinished(few, false)).toEqual({ shown: few, hidden: 0 });
  });
});
