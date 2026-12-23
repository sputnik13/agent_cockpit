// @vitest-environment jsdom
/**
 * Diagrams in an agent's message (docs/design/agent-pane-controls.md "Diagrams in the transcript"): a mermaid or
 * graphviz fence renders in place through the Content panel's renderer, and a fence still streaming in is drawn as
 * code until its closing fence arrives (a diagram renderer fails on every partial source).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import type { Code, Root } from 'mdast';
import { emptyAgentView, foldAgentEvent } from '@shared/agent/fold';
import { selectSubagents } from '@shared/agent/subagents';
import type { AgentEvent } from '@shared/agent/types';

const mermaid = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(async (id: string, source: string) => ({ svg: `<svg id="${id}"><text>${source.length}</text></svg>` })),
  registerLayoutLoaders: vi.fn(),
}));
vi.mock('mermaid', () => ({ default: mermaid }));
vi.mock('@mermaid-js/layout-elk', () => ({ default: [] }));
const dot = vi.hoisted(() => vi.fn((_src: string) => '<svg><text>dot</text></svg>'));
vi.mock('@hpcc-js/wasm-graphviz', () => ({ Graphviz: { load: () => Promise.resolve({ dot }) } }));

vi.hoisted(() => {
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
  w.api = { events: { onTmux: () => () => {}, onAgent: () => () => {} } };
  w.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
});

import { Transcript } from './Transcript';
import { fenceClosed, RenderedMarkdown } from '../content/markdown';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const MERMAID = ['Here:', '', '```mermaid', 'flowchart TD', '  A --> B', '```', '', 'Done.'].join('\n');

function viewOf(events: AgentEvent[]) {
  let view = emptyAgentView('e');
  events.forEach((event, i) => {
    view = foldAgentEvent(view, { epoch: 'e', seq: i + 1, event });
  });
  return view;
}
const transcript = (events: AgentEvent[]) => {
  const view = viewOf(events);
  return <Transcript entries={view.entries} omitted={0} links={{ subagents: selectSubagents(view), shown: null, onOpen: () => {} }} />;
};
const labels = (c: HTMLElement, label: string): number =>
  [...c.querySelectorAll('span')].filter((s) => s.textContent === label).length;

describe('fenceClosed', () => {
  const code = (src: string): Code => (unified().use(remarkParse).parse(src) as Root).children.find((n) => n.type === 'code') as Code;
  it.each([
    ['closed backticks', '```mermaid\na\n```', true],
    ['closed by a longer fence', '```mermaid\na\n`````', true],
    ['closed tildes with trailing space', '~~~dot\na\n~~~  ', true],
    ['indented (up to three spaces) closing fence', '```mermaid\na\n   ```', true],
    ['unclosed: runs to the end', '```mermaid\nflowchart TD\n  A -->', false],
    ['unclosed: only the opening line', '```mermaid', false],
    ['unclosed: a partial closing fence', '```mermaid\na\n``', false],
    ['a shorter fence does not close', '````mermaid\na\n```', false],
    ['the other fence character does not close', '```mermaid\na\n~~~', false],
  ])('%s', (_name, src, closed) => {
    expect(fenceClosed(src, code(src))).toBe(closed);
  });
});

describe('RenderedMarkdown: a diagram fence while the source is streaming', () => {
  it('draws an unclosed mermaid fence as code while streaming, and never hands the partial source to mermaid', async () => {
    const { container } = render(<RenderedMarkdown source={'Here:\n\n```mermaid\nflowchart TD\n  A -->'} compact streaming />);
    await waitFor(() => expect(container.querySelector('pre > code')?.textContent).toContain('A -->'));
    expect(labels(container, 'Mermaid')).toBe(0);
    expect(mermaid.render).not.toHaveBeenCalled();
  });

  it('draws an unclosed graphviz fence as code while streaming', async () => {
    const { container } = render(<RenderedMarkdown source={'```dot\ndigraph { a ->'} compact streaming />);
    await waitFor(() => expect(container.querySelector('pre > code')?.textContent).toContain('digraph'));
    expect(labels(container, 'Graphviz')).toBe(0);
    expect(dot).not.toHaveBeenCalled();
  });

  it('draws a closed fence as a diagram while still streaming', async () => {
    const { container } = render(<RenderedMarkdown source={MERMAID.slice(0, MERMAID.indexOf('Done.'))} compact streaming />);
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1));
    expect(mermaid.render.mock.calls[0]![1]).toBe('flowchart TD\n  A --> B');
    expect(labels(container, 'Mermaid')).toBe(1);
    expect(container.querySelector('pre > code')).toBeNull();
  });

  it('without streaming (the Content panel), an unclosed fence is a diagram as before', async () => {
    const { container } = render(<RenderedMarkdown source={'```mermaid\nflowchart TD\n  A --> B'} />);
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1));
    expect(labels(container, 'Mermaid')).toBe(1);
  });
});

describe('Transcript: diagrams in a message', () => {
  const item = (status: 'running' | 'completed', output: string): AgentEvent => ({
    type: 'item',
    item: { id: 'm1', kind: 'message', title: '', status, output },
  });

  it('a completed message renders its mermaid fence in place, not as a code block', async () => {
    const { container } = render(transcript([item('completed', MERMAID)]));
    await waitFor(() => expect(container.querySelector('[data-agent-item="m1"] .cursor-grab svg')).not.toBeNull());
    expect(container.querySelector('[data-agent-item="m1"] pre > code')).toBeNull();
  });

  it('a message streaming in shows its open fence as code, renders it once closed, and keeps it when the message completes', async () => {
    const open = MERMAID.slice(0, MERMAID.indexOf('```\n\nDone'));
    const events: AgentEvent[] = [item('running', '')];
    for (let at = 0; at < open.length; at += 5) events.push({ type: 'delta', itemId: 'm1', channel: 'text', text: open.slice(at, at + 5) });
    const { container, rerender } = render(transcript(events));
    await waitFor(() => expect(container.querySelector('[data-agent-item="m1"] pre > code')?.textContent).toContain('A --> B'));
    expect(mermaid.render).not.toHaveBeenCalled();

    events.push({ type: 'delta', itemId: 'm1', channel: 'text', text: '```\n\nDone.' });
    rerender(transcript(events));
    await waitFor(() => expect(container.querySelector('[data-agent-item="m1"] .cursor-grab svg')).not.toBeNull());
    expect(mermaid.render).toHaveBeenCalledTimes(1);

    events.push(item('completed', MERMAID));
    rerender(transcript(events));
    await new Promise((r) => setTimeout(r, 20));
    expect(container.querySelector('[data-agent-item="m1"] .cursor-grab svg')).not.toBeNull();
    expect(mermaid.render).toHaveBeenCalledTimes(1);
  });

  it('a message that completes with its fence still open is then handed to the diagram renderer (same text)', async () => {
    const open = '```mermaid\nflowchart TD\n  A --> B';
    const { container, rerender } = render(transcript([item('running', open)]));
    await waitFor(() => expect(container.querySelector('[data-agent-item="m1"] pre > code')).not.toBeNull());
    rerender(transcript([item('running', open), item('completed', open)]));
    await waitFor(() => expect(mermaid.render).toHaveBeenCalledTimes(1));
    expect(labels(container, 'Mermaid')).toBe(1);
  });

  it('several diagrams in one message and across messages each render their own source', async () => {
    const two = ['```mermaid', 'flowchart TD', '  A1 --> A2', '```', '', '```mermaid', 'sequenceDiagram', '  B1->>B2: hi', '```', '', '```dot', 'digraph { X -> Y }', '```'].join('\n');
    const { container } = render(
      transcript([
        { type: 'item', item: { id: 'm1', kind: 'message', title: '', status: 'completed', output: two } },
        { type: 'item', item: { id: 'm2', kind: 'message', title: '', status: 'completed', output: '```mermaid\nflowchart LR\n  C1 --> C2\n```' } },
      ]),
    );
    await waitFor(() => expect(container.querySelectorAll('.cursor-grab svg')).toHaveLength(4));
    const sources = mermaid.render.mock.calls.map((c) => c[1]).sort();
    expect(sources).toEqual(['flowchart LR\n  C1 --> C2', 'flowchart TD\n  A1 --> A2', 'sequenceDiagram\n  B1->>B2: hi']);
    const ids = mermaid.render.mock.calls.map((c) => c[0]);
    expect(new Set(ids).size).toBe(3);
    expect(dot).toHaveBeenCalledWith('digraph { X -> Y }');
  });
});
