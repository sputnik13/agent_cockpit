// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { emptyAgentView, foldAgentEvent, type AgentSnapshot } from '@shared/agent/fold';
import type { AgentEvent, AgentItem } from '@shared/agent/types';

// `agentCockpit` captures `window.api` at import time: install the fake first.
const api = vi.hoisted(() => {
  const fake = {
    provider: { listDir: vi.fn().mockResolvedValue([]) },
    agent: {
      attach: vi.fn(),
      snapshot: vi.fn(),
      harnessStatus: vi.fn(),
      send: vi.fn(),
      approve: vi.fn(),
      decline: vi.fn(),
      answer: vi.fn(),
      interrupt: vi.fn(),
    },
    events: { onTmux: () => () => {}, onAgent: () => () => {} },
  };
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
  w.api = fake;
  w.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  return fake;
});

import { useProjectsStore } from '../providerClient';
import { applyAgentPush, resetAgentStoreForTest } from './agentStore';
import { AgentPane } from './AgentPane';
import { useHarnessStore } from './harnessStore';
import { useHarnessStatusStore } from './harnessStatusStore';
import { selectSubagentsArea, useSubagentsAreaStore } from './subagentsAreaStore';

const P = 'p-local';
const A = 'a-sub';
const ref = { projectId: P, agentId: A };

const flush = async (): Promise<void> => {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
};

const item = (over: Partial<AgentItem> & { id: string }): AgentEvent => ({
  type: 'item',
  item: { kind: 'tool', title: over.id, status: 'completed', ...over },
});
const sub = (id: string, over: Partial<AgentItem> = {}): AgentEvent =>
  item({ id, kind: 'subagent', title: `task ${id}`, status: 'running', ...over });
const message = (id: string, text: string, parentId?: string): AgentEvent =>
  item({ id, kind: 'message', title: '', output: text, ...(parentId ? { parentId } : {}) });
const approval = (requestId: string, itemId: string): AgentEvent => ({
  type: 'approval',
  requestId,
  itemId,
  kind: 'command',
  title: `run ${requestId}`,
  detail: 'rm x',
  choices: [{ id: 'yes', label: 'Allow', scope: 'once' }],
});

let seq = 0;
const mount = async (events: AgentEvent[], over: Partial<AgentSnapshot> = {}) => {
  let view = emptyAgentView('e');
  seq = 0;
  for (const event of [{ type: 'status', state: 'idle' } as AgentEvent, ...events]) {
    seq += 1;
    view = foldAgentEvent(view, { epoch: 'e', seq, event });
  }
  api.agent.snapshot.mockResolvedValue({ ...view, agentId: A, cwd: '/repo', harness: 'claude', link: 'attached', linkDetail: null, ...over });
  const got = render(<AgentPane projectId={P} agentId={A} active />);
  await flush();
  return got;
};
const push = (event: AgentEvent): void => {
  seq += 1;
  act(() => applyAgentPush({ ...ref, epoch: 'e', seq, event }));
};

const q = <T extends Element = HTMLElement>(selector: string): T | null => document.querySelector<T>(selector);
const area = (): HTMLElement | null => q('[data-agent-subagents]');
const toggle = (): HTMLButtonElement | null => q<HTMLButtonElement>('[data-agent-subagents-toggle]');
const markers = (): HTMLElement[] => Array.from(document.querySelectorAll<HTMLElement>('[data-agent-subagents-marker]'));
const rows = (): string[] => Array.from(document.querySelectorAll<HTMLElement>('[data-subagent-row]')).map((r) => r.dataset['subagentRow']!);
const transcript = (): HTMLElement => document.querySelector<HTMLElement>('[aria-label="Conversation"]')!;
const key = (target: Element, k: string, more: KeyboardEventInit = {}): void => {
  fireEvent.keyDown(target, { key: k, ...more });
};
const chord = (target: Element): void => key(target, 'B', { ctrlKey: true, shiftKey: true });

beforeEach(() => {
  for (const fn of Object.values(api.agent)) {
    fn.mockReset();
    fn.mockResolvedValue(undefined);
  }
  resetAgentStoreForTest();
  useSubagentsAreaStore.setState({ byKey: {} });
  useHarnessStatusStore.setState({ byProject: {} });
  useProjectsStore.setState({
    projects: [{ id: P, label: P, kind: 'local', connection: { kind: 'local', rootPath: '/repo' } }] as never,
    activeId: P,
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('subagents in the transcript', () => {
  it('keeps a subagent and its steps out of the cards: one marker per run, and the run is not broken', async () => {
    await mount([
      { type: 'user', text: 'go' },
      item({ id: 't1' }),
      sub('s1'),
      item({ id: 'c1', parentId: 's1', kind: 'command', title: 'secret-step' }),
      item({ id: 't2' }),
      sub('s2', { status: 'completed' }),
      item({ id: 't3' }),
      message('m', 'All done'),
      sub('s3', { status: 'failed' }),
    ]);
    const t = transcript();
    // No subagent row, no step of a subagent, in the transcript's document.
    expect(t.querySelector('[data-agent-kind="subagent"]')).toBeNull();
    expect(t.querySelector('[data-agent-item="c1"]')).toBeNull();
    expect(t.textContent).not.toContain('secret-step');
    // The steps before and after the subagents are one card, summarised by its own rows only.
    const cards = t.querySelectorAll('[data-agent-activity]');
    expect(cards).toHaveLength(1);
    expect(cards[0]!.textContent).toContain('3 steps · 3 tool calls');
    // One marker for the run that started two; one, alone, for the run that has no other step.
    expect(markers().map((m) => m.dataset['agentSubagentsMarker'])).toEqual(['s1 s2', 's3']);
    expect(markers()[0]!.textContent).toContain('2 subagents · task s1, task s2');
    expect(markers()[0]!.textContent).toContain('1 running');
    expect(markers()[0]!.textContent).toContain('1 done');
    expect(markers()[1]!.textContent).toContain('Subagent · task s3');
    expect(markers()[1]!.textContent).toContain('failed');
    expect(markers()[0]!.closest('[data-agent-run]')!.querySelector('[data-agent-activity]')).toBe(cards[0]);
  });

  it('updates a marker in place, shows a step whose subagent left the view as a top-level step, and keeps only the main plan', async () => {
    await mount([
      sub('s1'),
      item({ id: 'orphan', parentId: 'gone', title: 'orphan-step' }),
      { type: 'plan', steps: [{ text: 'main step', status: 'active' }] },
      { type: 'plan', parentId: 's1', steps: [{ text: 'sub step', status: 'active' }] },
    ]);
    expect(transcript().querySelector('[data-agent-item="orphan"]')).not.toBeNull();
    expect(transcript().textContent).toContain('main step');
    expect(transcript().textContent).not.toContain('sub step');
    expect(markers()[0]!.querySelector('[data-subagent-state="running"]')).not.toBeNull();
    push(sub('s1', { status: 'completed', output: 'found' }));
    expect(markers()).toHaveLength(1);
    expect(markers()[0]!.querySelector('[data-subagent-state="completed"]')).not.toBeNull();
  });

  it('shows no "Working" line while the main thread waits for a subagent, and shows it beside a background one', async () => {
    await mount([sub('s1'), item({ id: 'c1', parentId: 's1' }), { type: 'status', state: 'running' }]);
    expect(q('[data-agent-working]')).toBeNull();
    cleanup();
    resetAgentStoreForTest();
    await mount([sub('s1', { meta: { background: true } }), item({ id: 'c1', parentId: 's1' }), { type: 'status', state: 'running' }]);
    expect(q('[data-agent-working]')).not.toBeNull();
  });
});

describe('the header button', () => {
  it('is absent without subagents, counts the active ones (else all) and names the counts', async () => {
    await mount([item({ id: 't1' })]);
    expect(toggle()).toBeNull();
    push(sub('s1'));
    push(sub('s2', { status: 'completed' }));
    expect(toggle()!.getAttribute('aria-label')).toBe('Subagents: 1 running, 1 done');
    expect(q('[data-agent-subagents-count]')!.textContent).toBe('1');
    expect(toggle()!.querySelector('[data-attention="running"]')).not.toBeNull();
    expect(toggle()!.getAttribute('aria-expanded')).toBe('false');
    push(sub('s1', { status: 'completed' }));
    expect(q('[data-agent-subagents-count]')!.textContent).toBe('2');
    expect(toggle()!.querySelector('[data-attention]')).toBeNull();
  });

  it('opens and closes the area, which never opens, closes or takes focus by itself', async () => {
    await mount([sub('s1')]);
    const box = q<HTMLTextAreaElement>('textarea')!;
    box.focus();
    // A subagent starting, finishing and failing changes the button and the marker only.
    push(sub('s2'));
    push(sub('s1', { status: 'failed', output: 'boom' }));
    push(sub('s2', { status: 'completed' }));
    expect(area()).toBeNull();
    expect(document.activeElement).toBe(box);

    fireEvent.click(toggle()!);
    expect(area()).not.toBeNull();
    expect(toggle()!.getAttribute('aria-expanded')).toBe('true');
    expect(toggle()!.getAttribute('aria-controls')).toBe(area()!.id);
    expect(area()!.getAttribute('role')).toBe('complementary');
    expect(area()!.getAttribute('aria-label')).toBe('Subagents');
    // Activating the button does not move focus into the area.
    expect(area()!.contains(document.activeElement)).toBe(false);
    // While open, new events still change nothing about it.
    push(sub('s3'));
    expect(q('[data-subagent-detail]')).toBeNull();
    expect(rows()).toEqual(['s3', 's2', 's1']);
    fireEvent.click(toggle()!);
    expect(area()).toBeNull();
  });

  it('marks a failure not looked at yet, until the area has been opened', async () => {
    await mount([sub('s1', { status: 'failed' }), sub('s2')]);
    expect(q('[data-agent-subagents-failed]')!.textContent).toContain('1');
    fireEvent.click(toggle()!);
    expect(q('[data-agent-subagents-failed]')).toBeNull();
    // One that fails while the area is open was on screen too.
    push(sub('s2', { status: 'failed' }));
    fireEvent.click(toggle()!);
    expect(q('[data-agent-subagents-failed]')).toBeNull();
    push(sub('s3', { status: 'failed' }));
    expect(q('[data-agent-subagents-failed]')!.textContent).toContain('1');
  });

  it('shows the needs-you badge for a request raised inside a subagent', async () => {
    await mount([sub('s1'), item({ id: 'c1', parentId: 's1', status: 'running' }), approval('r1', 'c1')]);
    expect(toggle()!.getAttribute('aria-label')).toBe('Subagents: 1 needs you');
    expect(toggle()!.querySelector('[data-attention="needs-you"]')).not.toBeNull();
    expect(markers()[0]!.querySelector('[data-subagent-state="needs-you"]')).not.toBeNull();
  });
});

describe('opening the area and keyboard focus', () => {
  it('opens one subagent on its detail with focus on its title; Escape goes back to its row, then closes to the marker', async () => {
    await mount([sub('s1'), sub('s2'), message('m', 'between'), sub('s3', { input: 'the prompt' })]);
    const marker = markers()[1]!;
    marker.focus();
    fireEvent.click(marker);
    expect(q('[data-subagent-detail]')!.dataset['subagentDetail']).toBe('s3');
    expect(document.activeElement).toBe(q('[data-subagent-title]'));
    expect(q('[data-subagent-title]')!.textContent).toBe('task s3');
    // The marker of the subagent on show is the current one.
    expect(markers()[1]!.getAttribute('aria-current')).toBe('true');
    expect(markers()[0]!.getAttribute('aria-current')).toBeNull();

    key(document.activeElement!, 'Escape');
    expect(q('[data-subagent-detail]')).toBeNull();
    expect((document.activeElement as HTMLElement).dataset['subagentRow']).toBe('s3');
    key(document.activeElement!, 'Escape');
    expect(area()).toBeNull();
    expect(document.activeElement).toBe(markers()[1]);
  });

  it('opens several subagents on the list with focus on the first of them, and moves between rows with the arrows', async () => {
    await mount([sub('old', { status: 'completed' }), message('m', 'between'), sub('s1'), sub('s2')]);
    fireEvent.click(markers()[1]!);
    expect(q('[data-subagent-detail]')).toBeNull();
    expect(rows()).toEqual(['s1', 's2', 'old']);
    const focused = (): string | undefined => (document.activeElement as HTMLElement).dataset['subagentRow'];
    expect(focused()).toBe('s1');
    // One tab stop: the row that has focus.
    const stops = (): string[] =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-subagent-row]'))
        .filter((r) => r.tabIndex === 0)
        .map((r) => r.dataset['subagentRow']!);
    expect(stops()).toEqual(['s1']);
    key(document.activeElement!, 'ArrowDown');
    expect(focused()).toBe('s2');
    expect(stops()).toEqual(['s2']);
    key(document.activeElement!, 'End');
    expect(focused()).toBe('old');
    key(document.activeElement!, 'ArrowDown');
    expect(focused()).toBe('old');
    key(document.activeElement!, 'Home');
    expect(focused()).toBe('s1');
    key(document.activeElement!, 'ArrowUp');
    expect(focused()).toBe('s1');
    expect(within(area()!).getByRole('heading', { name: /Active/ })).toBeInTheDocument();
    expect(within(area()!).getByRole('heading', { name: /Finished/ })).toBeInTheDocument();
  });

  it('opens with the chord from the message box and puts focus back there when pressed again', async () => {
    await mount([sub('s1'), sub('s2')]);
    const box = q<HTMLTextAreaElement>('textarea')!;
    box.focus();
    chord(box);
    expect(area()).not.toBeNull();
    expect((document.activeElement as HTMLElement).dataset['subagentRow']).toBe('s1');
    chord(document.activeElement!);
    expect(area()).toBeNull();
    expect(document.activeElement).toBe(box);
    // A held key does nothing, and neither does the chord without Shift.
    key(box, 'B', { ctrlKey: true, shiftKey: true, repeat: true });
    key(box, 'b', { ctrlKey: true });
    expect(area()).toBeNull();
  });

  it('keeps the selection and the Finished fold when closed and reopened, and falls back to the list when the subagent is gone', async () => {
    await mount([sub('s1'), ...Array.from({ length: 7 }, (_, i) => sub(`f${i}`, { status: i === 0 ? 'failed' : 'completed' }))]);
    fireEvent.click(toggle()!);
    // Two newest plus the one that did not succeed; the rest behind a disclosure.
    expect(rows()).toEqual(['s1', 'f6', 'f5', 'f0']);
    const more = q<HTMLButtonElement>('[data-subagents-more]')!;
    expect(more.textContent).toContain('4 more finished');
    fireEvent.click(more);
    expect(rows()).toHaveLength(8);
    fireEvent.click(q('[data-subagent-row="f3"]')!);
    expect(q('[data-subagent-detail]')!.dataset['subagentDetail']).toBe('f3');
    fireEvent.click(q('[data-subagents-close]')!);
    fireEvent.click(toggle()!);
    expect(q('[data-subagent-detail]')!.dataset['subagentDetail']).toBe('f3');
    push({ type: 'reset' });
    expect(q('[data-subagent-detail]')).toBeNull();
    expect(area()!.textContent).toContain('No subagents in this session.');
    expect(selectSubagentsArea(P, A)(useSubagentsAreaStore.getState()).finishedOpen).toBe(true);
  });
});

describe('a subagent detail', () => {
  it('shows the prompt collapsed, the plan while active, the steps by the transcript flow, and a subagent it started as one row', async () => {
    await mount([
      sub('outer', { input: 'outer prompt', meta: { subagentType: 'Explore', background: true, tokens: 12_300, durationMs: 83_000 } }),
      item({ id: 'c1', parentId: 'outer', kind: 'command', title: 'ls -la', output: 'files' }),
      message('om', 'Outer says hi', 'outer'),
      sub('inner', { parentId: 'outer', title: 'inner task' }),
      item({ id: 'ic', parentId: 'inner', kind: 'command', title: 'inner-step' }),
      { type: 'plan', parentId: 'outer', steps: [{ text: 'sub step', status: 'active' }] },
    ]);
    fireEvent.click(markers()[0]!);
    const detail = q('[data-subagent-detail]')!;
    expect(detail.textContent).toContain('Explore');
    expect(detail.textContent).toContain('background');
    expect(detail.textContent).toContain('1m 23s');
    expect(detail.textContent).toContain('12.3k tokens');
    const prompt = within(detail).getByRole('button', { name: 'Prompt' });
    expect(prompt.getAttribute('aria-expanded')).toBe('false');
    expect(detail.querySelector('pre[hidden]')!.textContent).toBe('outer prompt');
    expect(detail.querySelector('[data-agent-plan]')!.textContent).toContain('sub step');
    const steps = detail.querySelector('[data-subagent-steps]')!;
    expect(steps.querySelector('[data-agent-item="c1"]')).not.toBeNull();
    expect(steps.querySelector('[data-agent-item="om"][data-agent-kind="message"]')).not.toBeNull();
    // The inner subagent is one row here; its own steps are in its own detail.
    expect(steps.querySelector('[data-agent-item="ic"]')).toBeNull();
    const inner = steps.querySelector<HTMLElement>('[data-agent-subagents-marker="inner"]')!;
    fireEvent.click(inner);
    expect(q('[data-subagent-detail]')!.dataset['subagentDetail']).toBe('inner');
    expect(document.activeElement).toBe(q('[data-subagent-title]'));
    expect(q('[data-subagent-steps]')!.querySelector('[data-agent-item="ic"]')).not.toBeNull();
    // Back names where it goes: the subagent that started this one.
    const back = q<HTMLButtonElement>('[data-subagent-back]')!;
    expect(back.textContent).toContain('task outer');
    fireEvent.click(back);
    expect(q('[data-subagent-detail]')!.dataset['subagentDetail']).toBe('outer');
    expect(q('[data-subagent-back]')!.textContent).toContain('Subagents');
    // In the list the inner one sits under its starter, and says so.
    fireEvent.click(q('[data-subagent-back]')!);
    expect(rows()).toEqual(['outer', 'inner']);
    expect(q('[data-subagent-row="inner"]')!.textContent).toContain('started by task outer');
    expect(q('[data-subagent-row="outer"]')!.textContent).toContain('inner task');
  });

  it('shows the result, the error and what a stopped run reported, and copies a result', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    await mount([
      sub('ok', { status: 'completed', output: 'the answer' }),
      sub('bad', { status: 'failed', output: 'it broke' }),
      sub('cut', { status: 'interrupted' }),
    ]);
    fireEvent.click(toggle()!);
    fireEvent.click(q('[data-subagent-row="ok"]')!);
    let detail = q('[data-subagent-detail]')!;
    expect(detail.textContent).toContain('Result');
    expect(detail.textContent).toContain('the answer');
    // A run put back from history has no steps.
    expect(detail.textContent).toContain("The steps of this run are not in the session's history.");
    fireEvent.click(within(detail).getByRole('button', { name: 'Copy result' }));
    await flush();
    expect(writeText).toHaveBeenCalledWith('the answer');
    expect(detail.textContent).toContain('Copied');

    fireEvent.click(q('[data-subagent-back]')!);
    fireEvent.click(q('[data-subagent-row="bad"]')!);
    detail = q('[data-subagent-detail]')!;
    expect(detail.querySelector('[data-agent-error]')!.textContent).toContain('it broke');

    fireEvent.click(q('[data-subagent-back]')!);
    fireEvent.click(q('[data-subagent-row="cut"]')!);
    detail = q('[data-subagent-detail]')!;
    expect(detail.textContent).toContain('Interrupted');
    expect(detail.textContent).toContain('The harness reported nothing more.');
    expect(within(detail).queryByRole('button', { name: 'Copy result' })).toBeNull();
  });
});

describe('a request from a subagent', () => {
  it('names the subagent on the card, opens its steps, and goes from the detail to the card; nothing is answered from the area', async () => {
    await mount([
      sub('s1'),
      item({ id: 'c1', parentId: 's1', kind: 'command', title: 'rm x', status: 'running' }),
      item({ id: 'main', kind: 'command', title: 'ls', status: 'running' }),
      approval('r1', 'c1'),
      approval('r2', 'main'),
    ]);
    const card = q('[data-agent-request="r1"]')!;
    const origin = card.querySelector<HTMLElement>('[data-agent-request-origin]')!;
    expect(origin.textContent).toContain('From subagent task s1');
    // A request of the main thread has no such line.
    expect(q('[data-agent-request="r2"]')!.querySelector('[data-agent-request-origin]')).toBeNull();

    fireEvent.click(within(origin).getByRole('button', { name: 'Show its steps' }));
    const detail = q('[data-subagent-detail]')!;
    expect(detail.dataset['subagentDetail']).toBe('s1');
    expect(detail.querySelector('[data-subagent-waiting]')!.textContent).toContain('Waiting for you: run r1');
    expect(within(detail).queryByRole('button', { name: 'Allow' })).toBeNull();
    fireEvent.click(within(detail).getByRole('button', { name: 'Go to the request' }));
    expect(document.activeElement).toBe(card);
    expect(api.agent.approve).not.toHaveBeenCalled();
    // The cards stay reachable beside the area.
    fireEvent.click(within(card).getByRole('button', { name: 'Allow' }));
    expect(api.agent.approve).toHaveBeenCalledWith(ref, 'r1', 'yes', undefined);
  });
});

describe('announcements', () => {
  it('says that subagents ended, once for several within a second, and never what was over on arrival', async () => {
    vi.useFakeTimers();
    await mount([sub('s1'), sub('s2'), sub('s3'), sub('old', { status: 'failed' })]);
    const live = q('[data-agent-subagents-live]')!;
    act(() => void vi.advanceTimersByTime(1500));
    expect(live.textContent).toBe('');
    push(sub('s1', { status: 'completed' }));
    // Progress is not announced.
    push(item({ id: 'c', parentId: 's2' }));
    expect(live.textContent).toBe('');
    act(() => void vi.advanceTimersByTime(1000));
    expect(live.textContent).toBe('Subagent task s1 finished');
    push(sub('s2', { status: 'completed' }));
    act(() => void vi.advanceTimersByTime(400));
    push(sub('s3', { status: 'failed' }));
    act(() => void vi.advanceTimersByTime(1000));
    expect(live.textContent).toBe('1 subagent finished, 1 failed');
    push(sub('s4'));
    push(sub('s5'));
    push(sub('s4', { status: 'completed' }));
    push(sub('s5', { status: 'completed' }));
    act(() => void vi.advanceTimersByTime(1000));
    expect(live.textContent).toBe('2 subagents finished');
  });
});

describe('what the reader did with the area', () => {
  it('is dropped with the tab and with the project', () => {
    const store = useSubagentsAreaStore.getState();
    store.setOpen(P, A, true, ['x']);
    store.setOpen(P, 'other', true, []);
    store.setOpen('p2', A, true, []);
    expect(selectSubagentsArea(P, A)(useSubagentsAreaStore.getState())).toMatchObject({ open: true, seenFailed: ['x'] });
    useHarnessStore.setState({ byProject: { [P]: { tabs: [{ agentId: A, title: 't', cwd: '/repo', harness: 'claude', sessionId: null }], active: A, loaded: true } } } as never);
    useHarnessStore.getState().removeTab(P, A);
    expect(Object.keys(useSubagentsAreaStore.getState().byKey).sort()).toEqual([`${P} other`, `p2 ${A}`]);
    useHarnessStore.getState().evict(P);
    expect(Object.keys(useSubagentsAreaStore.getState().byKey)).toEqual([`p2 ${A}`]);
  });
});
