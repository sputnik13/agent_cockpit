// @vitest-environment jsdom
/**
 * Typing in the composer never re-renders the transcript (docs/ARCHITECTURE.md "Unified Terminal and Agent Tabs",
 * "Agent pane rendering"): the draft and the caret are per-keystroke state of the pane, and a transcript of a long
 * session is thousands of nodes (Markdown, command output). A streaming update re-renders only the rows it changed.
 *
 * Renders are counted through what each row draws, from modules the rows import: an assistant message draws
 * `RenderedMarkdown`, a user turn `SentImages`, an activity row its kind's icon; the transcript itself draws a
 * `SubagentMarker` for each run that started a subagent (unmemoized, so it counts every render of the transcript). A
 * Markdown parse is counted at `remark-parse`, which every render of a document attaches.
 */
// The harness installs the fake `window.api` that `providerClient` captures at import: it comes first.
import { LOCAL, agentApi as api, flush, mountAgentPane, setupAgentPaneTest } from '../testing/agentPaneHarness';
import { createElement, type ComponentType } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent } from '@testing-library/react';
import type { AgentEvent, AgentItem } from '@shared/agent/types';
import { applyAgentPush } from './agentStore';
import { useDraftStore } from './draftStore';

const counts = vi.hoisted(() => ({ icons: new Map<string, number>(), markdown: 0, user: 0, markers: 0, parses: 0 }));

vi.mock('../ui/icons', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(real)) {
    out[name] =
      typeof value === 'function'
        ? (props: object) => {
            counts.icons.set(name, (counts.icons.get(name) ?? 0) + 1);
            return createElement(value as ComponentType<object>, props);
          }
        : value;
  }
  return out;
});
vi.mock('../content/markdown', async (importOriginal) => {
  const real = await importOriginal<typeof import('../content/markdown')>();
  return {
    ...real,
    RenderedMarkdown: (props: Parameters<typeof real.RenderedMarkdown>[0]) => {
      counts.markdown += 1;
      return createElement(real.RenderedMarkdown, props);
    },
  };
});
vi.mock('./ImageAttachments', async (importOriginal) => {
  const real = await importOriginal<typeof import('./ImageAttachments')>();
  return {
    ...real,
    SentImages: (props: Parameters<typeof real.SentImages>[0]) => {
      counts.user += 1;
      return createElement(real.SentImages, props);
    },
  };
});
vi.mock('./SubagentParts', async (importOriginal) => {
  const real = await importOriginal<typeof import('./SubagentParts')>();
  return {
    ...real,
    SubagentMarker: (props: Parameters<typeof real.SubagentMarker>[0]) => {
      counts.markers += 1;
      return createElement(real.SubagentMarker, props);
    },
  };
});
vi.mock('remark-parse', async (importOriginal) => {
  const real = await importOriginal<{ default: (...args: unknown[]) => unknown }>();
  return {
    ...real,
    default: function remarkParseCounted(this: unknown, ...args: unknown[]) {
      counts.parses += 1;
      return real.default.apply(this, args);
    },
  };
});

/** The icons only an activity row draws (one per row: its kind). */
const ROW_ICONS = ['TerminalIcon', 'FileIcon', 'ToolIcon', 'GlobeIcon', 'ThinkIcon'];
const rowRenders = (): number => ROW_ICONS.reduce((n, name) => n + (counts.icons.get(name) ?? 0), 0);
const reset = (): void => {
  counts.icons.clear();
  counts.markdown = 0;
  counts.user = 0;
  counts.markers = 0;
  counts.parses = 0;
};
const snapshotCounts = () => ({
  rows: rowRenders(),
  messages: counts.markdown,
  users: counts.user,
  transcript: counts.markers,
  parses: counts.parses,
});
const NONE = { rows: 0, messages: 0, users: 0, transcript: 0, parses: 0 };

const item = (over: Partial<AgentItem> & Pick<AgentItem, 'id' | 'kind'>): AgentEvent => ({
  type: 'item',
  item: { title: '', status: 'completed', ...over },
});

const MARKDOWN = (n: number): string =>
  [
    `## Step ${n}`,
    '',
    `Changed **${n}** files; see \`src/file-${n}.ts\`.`,
    '',
    '- first point',
    '- second point',
    '',
    '```ts',
    `export const value${n} = ${n};`,
    '```',
  ].join('\n');

/**
 * A long session: per turn a user message, a run of four steps (one card folded under a summary; the tool call has a
 * step of its own under it), a subagent (its marker under the card) and an answer.
 */
function longSession(turns: number): AgentEvent[] {
  const events: AgentEvent[] = [
    {
      type: 'session',
      sessionId: 's',
      harness: 'codex',
      capabilities: { fileMentions: true, rewind: 'history', earlierHistory: true } as never,
      setup: { permissionMode: 'default', settingSources: ['user'], mcp: [], notLoaded: [], unsupported: [] },
    },
    { type: 'commands', commands: [{ name: 'review', description: 'Review changes' }] as never },
  ];
  for (let t = 0; t < turns; t += 1) {
    events.push({ type: 'user', text: `Please do step ${t}`, point: `p${t}` });
    events.push(item({ id: `c${t}`, kind: 'command', title: `npm test -- ${t}`, input: `npm test -- ${t}`, output: 'ok\n'.repeat(40) }));
    events.push(item({ id: `f${t}`, kind: 'file-change', title: 'Edit', paths: [`src/a${t}.ts`, `src/b${t}.ts`] }));
    events.push(item({ id: `t${t}`, kind: 'tool', title: 'search', input: '{"q":"x"}', output: 'result\n'.repeat(10) }));
    events.push(item({ id: `n${t}`, kind: 'web', parentId: `t${t}`, title: 'fetch', output: 'page' }));
    events.push(item({ id: `s${t}`, kind: 'subagent', title: `helper ${t}`, input: 'look around', output: 'found it' }));
    events.push(item({ id: `r${t}`, kind: 'reasoning', output: 'thinking about it' }));
    events.push(item({ id: `m${t}`, kind: 'message', output: MARKDOWN(t) }));
  }
  events.push({ type: 'status', state: 'idle' });
  return events;
}

const TURNS = 50;

setupAgentPaneTest({ snapshot: null, reset: () => useDraftStore.setState({ byKey: {} }) });

async function mountLong(events: AgentEvent[] = longSession(TURNS)) {
  const view = await mountAgentPane(events, { harness: 'codex', agentId: 'tr', props: { onClosed: () => {} } });
  // Markdown renders asynchronously (its parse is awaited): let every message settle before counting.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  await flush();
  return view;
}

/** One key as a browser types it into the box: keydown, keypress, the value changes (input), the caret moves, keyup. */
function typeKey(box: HTMLTextAreaElement, key: string): void {
  fireEvent.keyDown(box, { key });
  fireEvent.keyPress(box, { key, charCode: key.charCodeAt(0) });
  const value = box.value + key;
  fireEvent.input(box, { target: { value } });
  box.setSelectionRange(value.length, value.length);
  fireEvent.keyUp(box, { key });
}

describe('typing in the composer of a long session', () => {
  it('mounts the whole transcript once (the fixture is what the counts below measure)', async () => {
    reset();
    const view = await mountLong();
    expect(view.container.querySelectorAll('[data-agent-user]')).toHaveLength(TURNS);
    expect(view.container.querySelectorAll('[data-agent-kind="message"]')).toHaveLength(TURNS);
    expect(view.container.querySelectorAll('[data-agent-activity]')).toHaveLength(TURNS);
    const mounted = snapshotCounts();
    expect(mounted.messages).toBeGreaterThanOrEqual(TURNS);
    expect(mounted.rows).toBeGreaterThanOrEqual(TURNS * 5);
    expect(mounted.transcript).toBeGreaterThanOrEqual(TURNS);
    expect(view.container.querySelectorAll('[data-agent-subagents-marker]')).toHaveLength(TURNS);
    expect(mounted.parses).toBeGreaterThanOrEqual(TURNS);
  });

  it('re-renders no transcript row and parses no Markdown for each key typed', async () => {
    const view = await mountLong();
    const box = view.container.querySelector('textarea')!;
    box.focus();
    reset();
    for (const key of 'hello world') typeKey(box, key);
    await flush();
    expect(box.value).toBe('hello world');
    expect(snapshotCounts()).toEqual(NONE);
  });

  it('re-renders no transcript row when only the caret moves (click, arrow keys, select)', async () => {
    const view = await mountLong();
    const box = view.container.querySelector('textarea')!;
    box.focus();
    for (const key of 'abc') typeKey(box, key);
    await flush();
    reset();
    box.setSelectionRange(1, 1);
    fireEvent.click(box);
    box.setSelectionRange(0, 0);
    fireEvent.keyUp(box, { key: 'ArrowLeft' });
    box.setSelectionRange(0, 2);
    fireEvent.select(box);
    await flush();
    expect(snapshotCounts()).toEqual(NONE);
  });

  it('opening the slash-command list and the @ list re-renders no transcript row', async () => {
    api.agent.searchFiles.mockResolvedValue({ files: [{ path: 'src/a.ts', dir: false }], truncated: false });
    const view = await mountLong();
    const box = view.container.querySelector('textarea')!;
    box.focus();
    reset();
    typeKey(box, '/');
    await flush();
    expect(view.container.querySelector('[aria-label="Commands and skills"]')).not.toBeNull();
    fireEvent.input(box, { target: { value: '' } });
    for (const key of ' @sr') typeKey(box, key);
    await act(async () => {
      await new Promise((r) => setTimeout(r, 200));
    });
    await flush();
    expect(view.container.querySelector('[data-agent-mentions]')).not.toBeNull();
    expect(snapshotCounts()).toEqual(NONE);
  });
});

describe('a streaming update in a long session', () => {
  const push = (seq: number, event: AgentEvent): void =>
    act(() => applyAgentPush({ projectId: LOCAL, agentId: 'tr', epoch: 'e', seq, event }));

  it('re-renders only the message that grew', async () => {
    const events = longSession(TURNS);
    events.push(item({ id: 'live', kind: 'message', status: 'running', output: 'Working on' }));
    const view = await mountLong(events);
    const seq = events.length;
    reset();
    push(seq + 1, { type: 'delta', itemId: 'live', channel: 'text', text: ' it' });
    push(seq + 2, { type: 'delta', itemId: 'live', channel: 'text', text: ' now' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    await flush();
    expect(view.container.querySelector('[data-agent-item="live"]')?.textContent).toContain('Working on it now');
    const after = snapshotCounts();
    expect(after.rows).toBe(0);
    expect(after.users).toBe(0);
    // One render per delta of the growing message, and one parse of each new text (none of the 50 others).
    expect(after.messages).toBeGreaterThanOrEqual(2);
    expect(after.messages).toBeLessThanOrEqual(4);
    expect(after.parses).toBeLessThanOrEqual(2);
  });

  it('re-renders only the activity row that changed (and its card), not every row', async () => {
    const events = longSession(TURNS);
    events.push({ type: 'user', text: 'one more', point: 'pz' });
    events.push(item({ id: 'z1', kind: 'command', status: 'running', title: 'make', input: 'make' }));
    const view = await mountLong(events);
    const seq = events.length;
    reset();
    push(seq + 1, item({ id: 'z1', kind: 'command', status: 'completed', title: 'make', input: 'make', output: 'done' }));
    push(seq + 2, item({ id: 'z2', kind: 'file-change', status: 'completed', title: 'Edit', paths: ['src/z.ts'] }));
    await flush();
    expect(view.container.querySelector('[data-agent-item="z1"]')?.getAttribute('data-agent-status')).toBe('completed');
    expect(view.container.querySelector('[data-agent-item="z2"]')).not.toBeNull();
    const after = snapshotCounts();
    // z1 twice (its update, then its card gaining z2) and z2 once; never the 200 rows before them.
    expect(after.rows).toBeGreaterThan(0);
    expect(after.rows).toBeLessThanOrEqual(4);
    expect(after.messages).toBe(0);
    expect(after.users).toBe(0);
    expect(after.parses).toBe(0);
  });

  it('a row shows its own update at once, before anything else in its card changes', async () => {
    const events = longSession(TURNS);
    events.push({ type: 'user', text: 'one more', point: 'pz' });
    events.push(item({ id: 'z0', kind: 'file-change', status: 'completed', title: 'Edit', paths: ['src/y.ts'] }));
    events.push(item({ id: 'z1', kind: 'command', status: 'running', title: 'make', input: 'make' }));
    const view = await mountLong(events);
    const seq = events.length;
    reset();
    // The card's item count stays the same: only z1's own identity tells the card to draw it again.
    push(seq + 1, item({ id: 'z1', kind: 'command', status: 'completed', title: 'make', input: 'make', output: 'done' }));
    await flush();
    expect(view.container.querySelector('[data-agent-item="z1"]')?.getAttribute('data-agent-status')).toBe('completed');
    const after = snapshotCounts();
    expect(after.rows).toBe(1);
    expect(after.messages).toBe(0);
  });

  it('a step two levels down re-renders itself and the rows it is under, no other row', async () => {
    const events = longSession(TURNS);
    events.push({ type: 'user', text: 'one more', point: 'pz' });
    events.push(item({ id: 'g0', kind: 'tool', title: 'outer', output: 'outer' }));
    events.push(item({ id: 'g1', kind: 'tool', parentId: 'g0', title: 'middle', output: 'middle' }));
    events.push(item({ id: 'g2', kind: 'web', parentId: 'g1', title: 'inner', output: 'inner page' }));
    const view = await mountLong(events);
    const seq = events.length;
    reset();
    // g0 and g1 keep their identity; only g2 changes, so only the recursion of the subtree comparison sees it.
    push(seq + 1, item({ id: 'g2', kind: 'web', parentId: 'g1', title: 'inner', output: 'inner page, again' }));
    await flush();
    expect(view.container.querySelector('[data-agent-item="g2"]')?.textContent).toContain('inner page, again');
    const after = snapshotCounts();
    expect(after.rows).toBe(3);
    expect(after.messages).toBe(0);
    expect(after.users).toBe(0);
  });

  it('a step nested under another re-renders itself and the row it is under, no other row', async () => {
    const events = longSession(TURNS);
    const view = await mountLong(events);
    const seq = events.length;
    const last = TURNS - 1;
    reset();
    push(seq + 1, item({ id: `n${last}`, kind: 'web', parentId: `t${last}`, title: 'fetch', output: 'page, again' }));
    await flush();
    expect(view.container.querySelector(`[data-agent-item="n${last}"]`)?.textContent).toContain('page, again');
    const after = snapshotCounts();
    // The step and its row (the card around them compares its items and draws nothing of its own here).
    expect(after.rows).toBe(2);
    expect(after.messages).toBe(0);
    expect(after.users).toBe(0);
  });
});
