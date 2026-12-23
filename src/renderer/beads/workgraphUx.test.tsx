// @vitest-environment jsdom
/**
 * Package 11 of the UX revamp (docs/design/ui-ux-revamp.md, "Workgraph and task detail"): state words, the view
 * switch, the graph's arrow direction and legend, and Task detail's reading layout and header actions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import type { BeadsDep, BeadsIssue, BeadsTaskGraph } from '@shared/ipc/channels';

const api = vi.hoisted(() => {
  const provider = {
    detectBeads: vi.fn(),
    getTaskGraph: vi.fn(),
    getTask: vi.fn(),
    beadsClose: vi.fn(),
    beadsReopen: vi.fn(),
    beadsListComments: vi.fn(),
    beadsComment: vi.fn(),
    beadsCreate: vi.fn(),
  };
  const events = { onWatch: () => () => undefined };
  const fake = { provider, events };
  (globalThis as unknown as { window: { api: unknown } }).window.api = fake;
  return fake;
});

import { BeadsPanel } from './BeadsPanel';
import { TaskDetail, issueMarkdown } from './TaskDetail';
import { GraphView, arrowEnds } from './GraphView';
import { StateBadge, ExtraWaitBadges } from './StateBadge';
import { VIEW_OPTIONS, viewForKey } from './WorkgraphControls';
import { useBeadsStore } from './beadsStore';
import {
  WG_MORE_STATES,
  WG_PRIMARY_STATES,
  WG_STATES,
  deriveState,
  stateCounts,
  stateWord,
} from './graphSelectors';
import { focusedSubgraph } from './graphLayout';
import { keyAt, localProject, seedProjects } from '@renderer/testing/locationFixtures';
import { Toaster, useToastStore } from '../ui';

function mk(id: string, status: string, opts: Partial<BeadsIssue> = {}): BeadsIssue {
  return {
    id,
    title: `Title ${id}`,
    body: '',
    status,
    priority: 2,
    issueType: 'task',
    labels: [],
    externalRef: null,
    createdAt: '2026-05-01T00:00:00Z',
    updatedAt: '2026-05-01T10:31:00Z',
    ...opts,
  };
}

function graphOf(issues: BeadsIssue[], deps: BeadsDep[] = []): BeadsTaskGraph {
  return { source: { kind: 'jsonl', path: '' }, schemaCompatible: true, issues, deps };
}

/** One bead in every state: ready, in progress, waiting on 2, flag-blocked, an epic with 3 open children, draft,
 *  deferred, a free-text status and done. */
const ALL = graphOf(
  [
    mk('p-ready', 'open'),
    mk('p-prog', 'in_progress'),
    mk('p-wait', 'open'),
    mk('p-flag', 'blocked'),
    mk('p-epic', 'open', { issueType: 'epic' }),
    mk('p-c1', 'open'),
    mk('p-c2', 'in_progress'),
    mk('p-c3', 'open'),
    mk('p-draft', 'draft'),
    mk('p-defer', 'deferred'),
    mk('p-odd', 'done'),
    mk('p-closed', 'closed'),
  ],
  [
    { from: 'p-wait', to: 'p-ready', type: 'blocks' },
    { from: 'p-wait', to: 'p-prog', type: 'blocks' },
    { from: 'p-wait', to: 'p-closed', type: 'blocks' },
    { from: 'p-c1', to: 'p-epic', type: 'parent-child' },
    { from: 'p-c2', to: 'p-epic', type: 'parent-child' },
    { from: 'p-c3', to: 'p-epic', type: 'parent-child' },
  ],
);
const byId = (g: BeadsTaskGraph, id: string): BeadsIssue => g.issues.find((i) => i.id === id)!;

const PROJECT = 'test-project';
/** The project's home location key (step 4, P4.3): the workgraph slice is keyed by it. */
const K = keyAt('/repo');

function install(graph: BeadsTaskGraph): void {
  api.provider.detectBeads.mockResolvedValue(true);
  api.provider.getTaskGraph.mockResolvedValue(graph);
  api.provider.getTask.mockResolvedValue(null);
  api.provider.beadsListComments.mockResolvedValue([]);
}

async function load(): Promise<void> {
  await act(async () => {
    await useBeadsStore.getState().load(K);
  });
}

beforeEach(() => {
  const mem = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => mem.get(k) ?? null,
    setItem: (k: string, v: string) => void mem.set(k, String(v)),
    removeItem: (k: string) => void mem.delete(k),
    clear: () => mem.clear(),
    key: (i: number) => [...mem.keys()][i] ?? null,
    get length() {
      return mem.size;
    },
  });
  for (const f of Object.values(api.provider)) f.mockReset();
  useBeadsStore.setState({ byLocation: {} });
  seedProjects([localProject(PROJECT, '/repo')], PROJECT);
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('state words', () => {
  it('names each state in words, with the count or the stored value it depends on', () => {
    expect(stateWord(ALL, byId(ALL, 'p-ready'))).toBe('Ready');
    expect(stateWord(ALL, byId(ALL, 'p-prog'))).toBe('In progress');
    // Two open blockers; the closed one does not count.
    expect(stateWord(ALL, byId(ALL, 'p-wait'))).toBe('Waiting on 2');
    expect(stateWord(ALL, byId(ALL, 'p-flag'))).toBe('Blocked');
    expect(stateWord(ALL, byId(ALL, 'p-epic'))).toBe('3 open children');
    expect(stateWord(ALL, byId(ALL, 'p-draft'))).toBe('Draft');
    expect(stateWord(ALL, byId(ALL, 'p-defer'))).toBe('Deferred');
    expect(stateWord(ALL, byId(ALL, 'p-odd'))).toBe('Other: done');
    expect(stateWord(ALL, byId(ALL, 'p-closed'))).toBe('Done');
  });

  it('keeps the stored-status mapping: a free-text "done" is Other, never Done or Ready', () => {
    expect(deriveState(ALL, byId(ALL, 'p-odd'))).toBe('unknown');
  });

  it('counts every bead per state, and the chips and More split every state exactly once', () => {
    const counts = stateCounts(ALL);
    expect(counts.ready).toBe(3); // p-ready, p-c1, p-c3
    expect(counts.dep_blocked).toBe(1);
    expect(counts.child_blocked).toBe(1);
    expect(counts.unknown).toBe(1);
    expect(counts.done).toBe(1);
    expect(Object.values(counts).reduce((a, b) => a + b, 0)).toBe(ALL.issues.length);
    expect([...WG_PRIMARY_STATES, ...WG_MORE_STATES].sort()).toEqual([...WG_STATES].sort());
  });

  it('a badge carries an icon and the word; an unknown status says so with a dashed warn badge', () => {
    render(<StateBadge graph={ALL} issue={byId(ALL, 'p-odd')} />);
    const badge = screen.getByText('Other: done');
    expect(badge).toHaveAttribute('title', 'Status is not one of the standard values');
    expect(badge).toHaveClass('border-dashed', 'text-warn');
    expect(badge.querySelector('svg')).not.toBeNull();
  });

  it('an extra badge names a reason the state word does not already say, never repeating it', () => {
    // A flag-blocked bead with an open dependency: the word is Blocked, the extra badge Waiting on 1.
    const g = graphOf(
      [mk('a', 'blocked'), mk('b', 'open')],
      [{ from: 'a', to: 'b', type: 'blocks' }],
    );
    const { unmount } = render(<ExtraWaitBadges graph={g} issue={byId(g, 'a')} />);
    expect(screen.getByLabelText('blocked by open work')).toHaveTextContent('Waiting on 1');
    unmount();
    // A waiting bead's own word already says Waiting on 2: no extra badge.
    const { container } = render(<ExtraWaitBadges graph={ALL} issue={byId(ALL, 'p-wait')} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('list rows show the state word, never the raw stored status', async () => {
    install(ALL);
    render(<BeadsPanel />);
    await load();
    const waiting = screen.getByText('Title p-wait').closest('[role="listitem"]') as HTMLElement;
    expect(within(waiting).getByText('Waiting on 2')).toBeInTheDocument();
    const prog = screen.getByText('Title p-prog').closest('[role="listitem"]') as HTMLElement;
    expect(within(prog).getByText('In progress')).toBeInTheDocument();
    expect(screen.queryByText('in_progress')).not.toBeInTheDocument();
    expect(screen.getByText('Other: done')).toBeInTheDocument();
  });
});

describe('view switch', () => {
  it('lists Tree, Graph, List, Columns as one tab list with one Tab stop; the chosen view shows its name', async () => {
    install(ALL);
    render(<BeadsPanel />);
    await load();
    const tabs = within(screen.getByRole('tablist', { name: 'Workgraph view' })).getAllByRole(
      'tab',
    );
    expect(tabs.map((t) => t.getAttribute('aria-label'))).toEqual([
      'Tree view',
      'Graph view',
      'List view',
      'Columns view',
    ]);
    // The default view is the list.
    const list = screen.getByRole('tab', { name: 'List view' });
    expect(list).toHaveAttribute('aria-selected', 'true');
    expect(tabs.filter((t) => t.tabIndex === 0)).toEqual([list]);
    expect(list).toHaveTextContent('List');
    expect(screen.getByRole('tab', { name: 'Tree view' })).toHaveTextContent('');
    expect(screen.getByRole('tab', { name: 'Tree view' })).toHaveAttribute('title', 'Tree');
  });

  it('arrow keys move the choice and the focus', async () => {
    install(ALL);
    render(<BeadsPanel />);
    await load();
    const list = screen.getByRole('tab', { name: 'List view' });
    list.focus();
    fireEvent.keyDown(list, { key: 'ArrowRight' });
    const columns = screen.getByRole('tab', { name: 'Columns view' });
    expect(columns).toHaveAttribute('aria-selected', 'true');
    expect(columns).toHaveFocus();
    expect(useBeadsStore.getState().byLocation[K]!.view).toBe('columns');
    fireEvent.keyDown(columns, { key: 'Home' });
    expect(screen.getByRole('tab', { name: 'Tree view' })).toHaveFocus();
    expect(useBeadsStore.getState().byLocation[K]!.view).toBe('tree');
  });

  it('wraps at both ends and ignores other keys', () => {
    expect(viewForKey('columns', 'ArrowRight')).toBe(VIEW_OPTIONS[0]!.value);
    expect(viewForKey('tree', 'ArrowLeft')).toBe('columns');
    expect(viewForKey('graph', 'End')).toBe('columns');
    expect(viewForKey('graph', 'a')).toBeNull();
  });
});

describe('graph arrows', () => {
  // b depends on a: a blocks b, so the arrow runs a -> b. c is a's child.
  const G = graphOf(
    [mk('a', 'open'), mk('b', 'open'), mk('c', 'open')],
    [
      { from: 'b', to: 'a', type: 'blocks' },
      { from: 'c', to: 'a', type: 'parent-child' },
    ],
  );

  it('a "blocks" arrow points at the bead that waits; a hierarchy arrow at the parent', () => {
    const laid = focusedSubgraph(G, 'a', 2);
    const blocks = laid.edges.find((e) => e.kind === 'blocks')!;
    expect(arrowEnds(blocks)).toEqual({ tail: 'a', head: 'b' });
    const child = laid.edges.find((e) => e.kind !== 'blocks')!;
    expect(arrowEnds(child)).toEqual({ tail: 'c', head: 'a' });
  });

  it('draws the arrows that way, labels "blocks" edges and explains them in a legend', () => {
    const { container } = render(
      <GraphView
        graph={G}
        selectedId="a"
        onSelect={() => undefined}
        visibleStates={new Set(WG_STATES)}
      />,
    );
    const edge = container.querySelector('[data-edge="blocks"]')!;
    expect(edge).toHaveAttribute('data-tail', 'a');
    expect(edge).toHaveAttribute('data-head', 'b');
    expect(edge.querySelector('text')).toHaveTextContent('blocks');
    expect(screen.getByRole('note', { name: 'Graph legend' })).toHaveTextContent(
      'blocks: the arrow points at the bead that waits',
    );
  });

  it('nodes name their state in words', () => {
    render(
      <GraphView
        graph={ALL}
        selectedId="p-wait"
        onSelect={() => undefined}
        visibleStates={new Set(WG_STATES)}
      />,
    );
    expect(screen.getByText('Waiting on 2')).toBeInTheDocument();
  });
});

describe('Task detail', () => {
  const T = graphOf(
    [
      mk('t-epic', 'open', { issueType: 'epic', title: 'Refunds as their own resource' }),
      mk('t-2', 'in_progress', {
        title: 'Refund endpoint',
        body: 'Add the endpoint.',
        priority: 1,
      }),
      mk('t-1', 'open', { title: 'Split invoice handler' }),
      mk('t-3', 'open', { title: 'Remove legacy routes' }),
      mk('t-done', 'closed', { title: 'Old work' }),
    ],
    [
      { from: 't-2', to: 't-epic', type: 'parent-child' },
      { from: 't-2', to: 't-1', type: 'blocks' },
      { from: 't-3', to: 't-2', type: 'blocks' },
    ],
  );

  async function open(id: string): Promise<void> {
    install(T);
    render(
      <>
        <TaskDetail />
        <Toaster />
      </>,
    );
    await load();
    await act(async () => {
      useBeadsStore.getState().select(K, id);
    });
  }

  it('reads as a document: type, id and parent, title, facts, then Depends on and Blocks', async () => {
    await open('t-2');
    const doc = screen.getByRole('article', { name: 'Task t-2' });
    expect(doc).toHaveClass('max-w-[680px]');
    expect(within(doc).getByRole('heading', { name: 'Refund endpoint' })).toBeInTheDocument();
    expect(
      within(doc).getByRole('button', { name: 'Refunds as their own resource' }),
    ).toBeInTheDocument();
    expect(within(doc).getByText('In progress')).toBeInTheDocument();
    expect(within(doc).getByText('P1')).toBeInTheDocument();
    const dependsOn = within(doc).getByRole('region', { name: 'Depends on' });
    expect(within(dependsOn).getByText('Split invoice handler')).toBeInTheDocument();
    expect(within(dependsOn).getByText('Ready')).toBeInTheDocument();
    const blocks = within(doc).getByRole('region', { name: 'Blocks' });
    expect(within(blocks).getByText('Remove legacy routes')).toBeInTheDocument();
    expect(within(blocks).getByText('Waiting on 1')).toBeInTheDocument();
    // Lifecycle is no longer a full-width section in the body.
    expect(within(doc).queryByRole('region', { name: 'Lifecycle' })).not.toBeInTheDocument();
  });

  it('the parent link selects the parent', async () => {
    await open('t-2');
    fireEvent.click(screen.getByRole('button', { name: 'Refunds as their own resource' }));
    expect(useBeadsStore.getState().byLocation[K]!.selectedId).toBe('t-epic');
  });

  it('"Close bead…" in the header asks for an optional reason and closes the bead', async () => {
    await open('t-2');
    api.provider.beadsClose.mockResolvedValue(undefined);
    fireEvent.click(screen.getByRole('button', { name: 'Close bead…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Close t-2?' });
    fireEvent.change(within(dialog).getByLabelText(/Reason/), { target: { value: 'Shipped' } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close bead' }));
    });
    expect(api.provider.beadsClose).toHaveBeenCalledWith('t-2', 'Shipped', PROJECT, undefined);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  it("br's refusal shows in the dialog and keeps it open", async () => {
    await open('t-2');
    api.provider.beadsClose.mockRejectedValue(new Error('cannot close: open children'));
    fireEvent.click(screen.getByRole('button', { name: 'Close bead…' }));
    const dialog = await screen.findByRole('dialog', { name: 'Close t-2?' });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close bead' }));
    });
    expect(within(dialog).getByRole('alert')).toHaveTextContent('cannot close: open children');
    expect(screen.getByRole('dialog', { name: 'Close t-2?' })).toBeInTheDocument();
  });

  it('a closed bead offers "Reopen bead" in the header instead', async () => {
    await open('t-done');
    api.provider.beadsReopen.mockResolvedValue(undefined);
    expect(screen.queryByRole('button', { name: 'Close bead…' })).not.toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reopen bead' }));
    });
    expect(api.provider.beadsReopen).toHaveBeenCalledWith('t-done', PROJECT, undefined);
  });

  it('a failed reopen says so in a failure toast', async () => {
    await open('t-done');
    api.provider.beadsReopen.mockRejectedValue(new Error('locked'));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Reopen bead' }));
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not reopen t-done');
  });

  it('Copy as Markdown writes the title, the facts and the description', () => {
    expect(issueMarkdown(T, byId(T, 't-2'))).toBe(
      '# Refund endpoint\n\n`t-2` · task · P1 · In progress\n\nAdd the endpoint.\n',
    );
  });
});
