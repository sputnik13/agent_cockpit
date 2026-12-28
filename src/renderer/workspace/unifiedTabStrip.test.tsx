// @vitest-environment jsdom
/** UT14/UT15: the strip is an accessible tab list that scrolls and lists tabs on overflow. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { UnifiedTabStrip, stripPanelDomId, stripTabDomId } from './UnifiedTabStrip';
import type { StripTab } from './useUnifiedStrip';

afterEach(cleanup);

const term = (id: string, label: string): StripTab => ({
  key: { kind: 'terminal', backend: 'mux', epoch: 'e', id },
  id: `term:mux:e:${id}`,
  label,
  type: 'terminal',
  backend: 'mux',
});
const agent = (id: string, label: string): StripTab => ({
  key: { kind: 'agent', id },
  id: `agent:${id}`,
  label,
  type: 'agent',
  harness: 'claude',
});

function setup(tabs: StripTab[], activeId: string | null, over: Record<string, unknown> = {}) {
  const fns = {
    onSelect: vi.fn(),
    onClose: vi.fn(),
    onRename: vi.fn(),
    onMove: vi.fn(),
    onNewTerminal: vi.fn(),
  };
  render(<UnifiedTabStrip tabs={tabs} activeId={activeId} {...fns} {...over} />);
  return fns;
}
describe('UnifiedTabStrip harness marks', () => {
  it('gives each harness its own icon, named for assistive technology, and the unknown one the generic icon', () => {
    const a = (id: string, harness: 'claude' | 'codex' | null): StripTab => ({ ...agent(id, `Agent ${id}`), harness });
    setup([a('c', 'claude'), a('x', 'codex'), a('u', null), term('@1', 'one')], 'agent:c');
    const marks = [...document.querySelectorAll('[data-agent-harness]')];
    expect(marks.map((m) => m.getAttribute('data-agent-harness'))).toEqual(['claude', 'codex', 'unknown']);
    const srcs = marks.map((m) => m.querySelector('img')?.getAttribute('src') ?? null);
    expect(srcs[0]).toBeTruthy();
    expect(srcs[1]).toBeTruthy();
    expect(srcs[0]).not.toBe(srcs[1]);
    // The unknown harness has no mark of either: the generic agent icon.
    expect(srcs[2]).toBeNull();
    expect(marks[2]!.querySelector('svg')).not.toBeNull();
    expect(marks.map((m) => m.textContent?.trim())).toEqual(['Claude', 'Codex', '']);
  });
});

const tabs3 = [term('@1', 'one'), agent('a1', 'Agent'), term('@2', 'two')];

describe('UnifiedTabStrip accessibility (UT15)', () => {
  it('is a tablist of tabs wired to their bodies, with a roving tabindex', () => {
    setup(tabs3, 'agent:a1');
    expect(screen.getByRole('tablist')).toBeInTheDocument();
    const tabEls = screen.getAllByRole('tab');
    expect(tabEls.map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
    expect(tabEls.map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
    tabs3.forEach((t, i) => {
      expect(tabEls[i]!.id).toBe(stripTabDomId(t.id));
      expect(tabEls[i]!.getAttribute('aria-controls')).toBe(stripPanelDomId(t));
    });
    // both terminals control the one shared terminal body; the agent its own
    expect(stripPanelDomId(tabs3[0]!)).toBe(stripPanelDomId(tabs3[2]!));
    expect(stripPanelDomId(tabs3[1]!)).toBe('ut-panel-agent-a1');
  });

  it('keeps the first tab focusable when nothing is selected', () => {
    setup(tabs3, null);
    expect(screen.getAllByRole('tab').map((t) => t.tabIndex)).toEqual([0, -1, -1]);
  });

  it('the tablist owns only role=tab children, also while a tab is being renamed', () => {
    setup(tabs3, 'agent:a1');
    const onlyTabs = (): void => {
      const list = screen.getByRole('tablist');
      expect(list.children.length).toBeGreaterThan(0);
      for (const c of Array.from(list.children)) expect(c.getAttribute('role')).toBe('tab');
    };
    onlyTabs();
    fireEvent.doubleClick(screen.getAllByRole('tab')[0]!);
    expect(screen.getByLabelText('Rename one')).toBeTruthy();
    onlyTabs();
  });

  it('holds no interactive element inside a tab; close is a sibling reachable by pointer and Delete', () => {
    const { onClose } = setup(tabs3, 'agent:a1');
    for (const t of screen.getAllByRole('tab')) expect(t.querySelector('button')).toBeNull();
    const close = screen.getByRole('button', { name: 'Close tab one' });
    expect(close.tabIndex).toBe(-1);
    expect(close.className).toContain('focus-ring');
    fireEvent.click(close);
    expect(onClose).toHaveBeenCalledWith('term:mux:e:@1');
    fireEvent.keyDown(screen.getByRole('tab', { name: 'two' }), { key: 'Delete' });
    expect(onClose).toHaveBeenLastCalledWith('term:mux:e:@2');
  });

  it('moves focus with arrows (wrapping), Home and End without activating', () => {
    const { onSelect } = setup(tabs3, 'agent:a1');
    const [t1, ta, t2] = screen.getAllByRole('tab');
    ta!.focus();
    fireEvent.keyDown(ta!, { key: 'ArrowRight' });
    expect(t2).toHaveFocus();
    fireEvent.keyDown(t2!, { key: 'ArrowRight' });
    expect(t1).toHaveFocus();
    fireEvent.keyDown(t1!, { key: 'ArrowLeft' });
    expect(t2).toHaveFocus();
    fireEvent.keyDown(t2!, { key: 'Home' });
    expect(t1).toHaveFocus();
    fireEvent.keyDown(t1!, { key: 'End' });
    expect(t2).toHaveFocus();
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('activates with Enter and Space, renames a terminal tab and an agent tab with F2', () => {
    const { onSelect, onRename } = setup(tabs3, 'agent:a1');
    const [t1, ta] = screen.getAllByRole('tab');
    fireEvent.keyDown(t1!, { key: 'Enter' });
    expect(onSelect).toHaveBeenLastCalledWith('term:mux:e:@1');
    fireEvent.keyDown(ta!, { key: ' ' });
    expect(onSelect).toHaveBeenLastCalledWith('agent:a1');
    // U6/UT17: an agent tab renames like any other (its commit reaches the same callback).
    fireEvent.keyDown(ta!, { key: 'F2' });
    const agentInput = screen.getByLabelText('Rename Agent');
    fireEvent.change(agentInput, { target: { value: 'Fix login' } });
    fireEvent.keyDown(agentInput, { key: 'Enter' });
    expect(onRename).toHaveBeenLastCalledWith('agent:a1', 'Fix login');
    fireEvent.keyDown(t1!, { key: 'F2' });
    const input = screen.getByLabelText('Rename one');
    fireEvent.change(input, { target: { value: 'renamed' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onRename).toHaveBeenCalledWith('term:mux:e:@1', 'renamed');
  });

  it('double-click renames an agent tab; a pending agent tab (no session yet) cannot be renamed', () => {
    setup([term('@1', 'one'), agent('a1', 'Agent'), { ...agent('pending:x', 'Claude'), pending: true }], 'term:mux:e:@1');
    const [, ta, tp] = screen.getAllByRole('tab');
    fireEvent.doubleClick(ta!);
    expect(screen.getByLabelText('Rename Agent')).toBeInTheDocument();
    fireEvent.keyDown(screen.getByLabelText('Rename Agent'), { key: 'Escape' });
    fireEvent.doubleClick(tp!);
    fireEvent.keyDown(tp!, { key: 'F2' });
    expect(screen.queryByLabelText(/Rename/)).toBeNull();
  });

  it('ignores modified arrows so app shortcuts are not swallowed', () => {
    setup(tabs3, 'agent:a1');
    const [t1, ta] = screen.getAllByRole('tab');
    ta!.focus();
    fireEvent.keyDown(ta!, { key: 'ArrowLeft', metaKey: true });
    expect(t1).not.toHaveFocus();
  });
});

describe('UnifiedTabStrip overflow (UT14)', () => {
  const many = Array.from({ length: 20 }, (_, i) => term(`@${i}`, `tab ${i}`));
  function metrics(scrollWidth: number, clientWidth: number): () => void {
    const sw = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth');
    const cw = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => scrollWidth });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => clientWidth });
    return () => {
      if (sw) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', sw);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).scrollWidth;
      if (cw) Object.defineProperty(HTMLElement.prototype, 'clientWidth', cw);
      else delete (HTMLElement.prototype as unknown as Record<string, unknown>).clientWidth;
    };
  }

  it('scrolls the tab row, keeps + outside it, and lists every tab in the overflow menu', async () => {
    const restore = metrics(2000, 400);
    try {
      const { onSelect } = setup(many, many[0]!.id);
      const scroller = screen.getByRole('tablist').parentElement!; // the grid wrapper scrolls
      expect(scroller.className).toContain('overflow-x-auto');
      expect(scroller.contains(screen.getByRole('button', { name: 'New terminal' }))).toBe(false);
      fireEvent.pointerDown(screen.getByRole('button', { name: 'All tabs' }), { button: 0, ctrlKey: false });
      const items = await screen.findAllByRole('menuitemcheckbox');
      expect(items).toHaveLength(20);
      // The current tab is marked by a check (aria-checked), not by colour or a suffix.
      expect(screen.getByRole('menuitemcheckbox', { name: 'tab 0' })).toHaveAttribute('aria-checked', 'true');
      expect(screen.getByRole('menuitemcheckbox', { name: 'tab 17' })).toHaveAttribute('aria-checked', 'false');
      fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'tab 17' }));
      expect(onSelect).toHaveBeenCalledWith('term:mux:e:@17');
    } finally {
      restore();
    }
  });

  it('shows no overflow menu while the tabs fit', () => {
    const restore = metrics(300, 400);
    try {
      setup(tabs3, 'agent:a1');
      expect(screen.queryByRole('button', { name: 'All tabs' })).toBeNull();
    } finally {
      restore();
    }
  });

  it('scrolls the active tab into view on selection', () => {
    const spy = vi.fn();
    const proto = HTMLElement.prototype as unknown as { scrollIntoView?: () => void };
    const prev = proto.scrollIntoView;
    proto.scrollIntoView = spy;
    try {
      const props = { onSelect: vi.fn(), onClose: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onNewTerminal: vi.fn() };
      const { rerender } = render(<UnifiedTabStrip tabs={many} activeId={many[0]!.id} {...props} />);
      spy.mockClear();
      rerender(<UnifiedTabStrip tabs={many} activeId={many[15]!.id} {...props} />);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      proto.scrollIntoView = prev;
    }
  });
});

describe('agent tab state mark (UT7, UT15)', () => {
  const withState = (id: string, attention: StripTab['attention'], title: string | null = null): StripTab => ({
    ...agent(id, 'Fix parser'),
    attention,
    attentionTitle: title,
  });

  it('says the state in words in the tab name, not by colour alone', () => {
    setup([withState('a', 'needs-you', 'Run rm -rf'), withState('b', 'running'), withState('c', 'ended'), withState('d', 'idle'), withState('e', 'unknown')], 'agent:d');
    // The accessible name (aria-hidden glyphs excluded) carries the state as words.
    expect(screen.getAllByRole('tab', { name: /Fix parser, needs you$/ })).toHaveLength(1);
    expect(screen.getAllByRole('tab', { name: /Fix parser, running$/ })).toHaveLength(1);
    expect(screen.getAllByRole('tab', { name: /Fix parser, ended$/ })).toHaveLength(1);
    // Idle and unknown add nothing.
    expect(screen.getAllByRole('tab', { name: /Claude\s?Fix parser$/ })).toHaveLength(2);
  });

  it('each state has its own shape, and the tooltip names the waiting request only for needs-you', () => {
    setup([withState('a', 'needs-you', 'Run rm -rf'), withState('b', 'running'), withState('c', 'ended')], null);
    const marks = Array.from(document.querySelectorAll('[data-attention]')).map((e) => e.getAttribute('data-attention'));
    expect(marks).toEqual(['needs-you', 'running', 'ended']);
    expect(document.querySelector('[data-attention="needs-you"]')!.textContent).toBe('!');
    const titles = screen.getAllByRole('tab').map((t) => t.getAttribute('title'));
    expect(titles).toEqual([
      'Fix parser (needs you: Run rm -rf)\nClaude',
      'Fix parser (running)\nClaude',
      'Fix parser (ended)\nClaude',
    ]);
  });

  it('a session main is starting again shows a small "Restoring…" status, in words and in the tooltip', () => {
    setup([{ ...withState('a', 'unknown'), restoring: true }, withState('b', 'unknown')], null);
    const mark = document.querySelector('[data-attention="restoring"]');
    expect(mark?.textContent).toContain('Restoring…');
    expect(screen.getAllByRole('tab', { name: /Fix parser, restoring$/ })).toHaveLength(1);
    expect(screen.getAllByRole('tab')[0]!.getAttribute('title')).toBe('Fix parser (restoring: the session is being started again)\nClaude');
    // Without the flag, an unknown state still shows nothing.
    expect(document.querySelectorAll('[data-attention]')).toHaveLength(1);
  });

  it('shows nothing on a terminal tab, even if a state were set', () => {
    setup([{ ...term('@1', 'one'), attention: 'needs-you' }], null);
    expect(document.querySelector('[data-attention]')).toBeNull();
  });
});

describe('tab context in the tooltip (UT16, U9)', () => {
  it('an agent tab shows its directory and branch; a terminal tab with a static context the same', () => {
    setup(
      [
        { ...agent('a1', 'Fix'), directory: '/repo/wt', branch: 'feat/x' },
        { ...term('@1', 'one'), directory: '/repo', branch: 'main' },
        agent('a2', 'Plain'),
      ],
      'agent:a1',
    );
    expect(screen.getAllByRole('tab').map((t) => t.getAttribute('title'))).toEqual([
      'Fix\nClaude · /repo/wt · branch feat/x',
      'one\n/repo · branch main',
      'Plain\nClaude',
    ]);
  });
});

// docs/design/ui-ux-revamp.md, package 14: the tab menu, the overflow order and the pane actions.
describe('UnifiedTabStrip tab menu (package 14)', () => {
  it('right-click opens a labelled menu: Rename, Move left/right, then Close tab set apart', async () => {
    const fns = setup(tabs3, 'agent:a1');
    fireEvent.contextMenu(screen.getAllByRole('tab')[1]!, { clientX: 10, clientY: 10 });
    const menu = await screen.findByRole('menu');
    const items = [...menu.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent);
    expect(items[0]).toMatch(/^RenameF2$/);
    expect(items.slice(1, 3)).toEqual(['Move left', 'Move right']);
    expect(items[3]).toMatch(/^Close tabDelete$/);
    expect(menu.querySelector('[role="separator"]')).not.toBeNull();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Move left' }));
    expect(fns.onMove).toHaveBeenCalledWith('agent:a1', 0);
  });

  it('opens from the keyboard (Shift+F10) on the focused tab; Close tab runs the close verb', async () => {
    const fns = setup(tabs3, 'agent:a1');
    const t = screen.getAllByRole('tab')[2]!;
    t.focus();
    fireEvent.keyDown(t, { key: 'F10', shiftKey: true });
    expect(await screen.findByRole('menuitem', { name: 'Move right' })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Close tab' }));
    expect(fns.onClose).toHaveBeenCalledWith('term:mux:e:@2');
  });

  it('Rename from the menu starts the inline rename of that tab', async () => {
    setup(tabs3, 'agent:a1');
    fireEvent.contextMenu(screen.getAllByRole('tab')[0]!, { clientX: 1, clientY: 1 });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Rename' }));
    expect(await screen.findByRole('textbox', { name: 'Rename one' })).toBeInTheDocument();
  });

  it('a pending agent tab has nothing to name: Rename is off and says why', async () => {
    setup([term('@1', 'one'), { ...agent('p', 'Starting'), pending: true }], 'term:mux:e:@1');
    fireEvent.contextMenu(screen.getAllByRole('tab')[1]!, { clientX: 1, clientY: 1 });
    const rename = await screen.findByRole('menuitem', { name: 'Rename' });
    expect(rename).toHaveAttribute('aria-disabled', 'true');
    expect(rename).toHaveAccessibleDescription(/still starting/);
  });
});

describe('UnifiedTabStrip overflow order and pane actions (package 14)', () => {
  function widths(scroll: number, client: number, paneActions = 120): () => void {
    const proto = HTMLElement.prototype;
    const saved = ['scrollWidth', 'clientWidth', 'offsetWidth'].map(
      (k) => [k, Object.getOwnPropertyDescriptor(proto, k)] as const,
    );
    Object.defineProperty(proto, 'scrollWidth', { configurable: true, get: () => scroll });
    Object.defineProperty(proto, 'clientWidth', { configurable: true, get: () => client });
    Object.defineProperty(proto, 'offsetWidth', {
      configurable: true,
      get(this: HTMLElement) {
        if (this.hasAttribute('data-pane-actions-test')) return paneActions;
        if (this.hasAttribute('data-actions-more')) return 24;
        return 0;
      },
    });
    return () => {
      for (const [k, d] of saved) if (d) Object.defineProperty(proto, k, d);
    };
  }
  const paneNode = (): HTMLElement => {
    const el = document.createElement('div');
    el.setAttribute('data-pane-actions-test', '');
    const b = document.createElement('button');
    b.textContent = 'Split right';
    el.append(b);
    return el;
  };

  it('lists the tabs that need the user first in the overflow menu', async () => {
    const restore = widths(2000, 400);
    try {
      const needs: StripTab = { ...agent('n', 'Needs input'), attention: 'needs-you' };
      setup([term('@1', 'one'), term('@2', 'two'), needs], 'term:mux:e:@1');
      fireEvent.pointerDown(screen.getByRole('button', { name: 'All tabs' }), { button: 0, ctrlKey: false });
      const items = await screen.findAllByRole('menuitemcheckbox');
      expect(items.map((i) => i.textContent)).toEqual(['Needs input', 'one', 'two']);
    } finally {
      restore();
    }
  });

  it('places the pane actions at the end of the strip while the tabs fit', () => {
    const restore = widths(300, 400);
    try {
      const node = paneNode();
      setup(tabs3, 'agent:a1', { actionsNode: node });
      expect(screen.getByRole('button', { name: 'Split right' })).toBe(node.firstChild);
      expect(screen.queryByRole('button', { name: 'More pane actions' })).toBeNull();
    } finally {
      restore();
    }
  });

  it('collapses the pane actions into one "More pane actions" button before any tab is hidden', () => {
    const restore = widths(2000, 400);
    try {
      setup(tabs3, 'agent:a1', { actionsNode: paneNode() });
      expect(screen.queryByRole('button', { name: 'Split right' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'More pane actions' }));
      expect(screen.getByRole('dialog', { name: 'More pane actions' })).toContainElement(
        screen.getByRole('button', { name: 'Split right' }),
      );
    } finally {
      restore();
    }
  });
});

describe('UnifiedTabStrip window drag', () => {
  it('a tab that can never move (no menu item) starts no window drag; a movable one does, and ends it when it goes', async () => {
    const { currentWindowDrag, resetWindowDragForTest } = await import('../windows/windowDrag');
    resetWindowDragForTest();
    const mux: StripTab = { key: { kind: 'terminal', backend: 'mux', epoch: 'e', id: 'w1' }, id: 'term:mux:e:w1', label: 'web', type: 'terminal', backend: 'mux' };
    const moveMenu = (t: StripTab) => (t.label === 'shell' ? null : {});
    const fns = { onSelect: vi.fn(), onClose: vi.fn(), onRename: vi.fn(), onMove: vi.fn(), onNewTerminal: vi.fn() };
    const view = render(
      <UnifiedTabStrip tabs={[term('@1', 'shell'), mux]} activeId={null} {...fns} projectId="p1" moveMenu={moveMenu} onMoveToProject={vi.fn()} />,
    );
    const tab = (label: string) => screen.getAllByRole('tab').find((t) => t.textContent?.includes(label))!;
    const dataTransfer = { setData: vi.fn(), effectAllowed: 'move' };
    fireEvent.dragStart(tab('shell'), { dataTransfer });
    expect(currentWindowDrag()).toBeNull();
    expect(dataTransfer.setData).not.toHaveBeenCalledWith('application/x-agent-cockpit-window', expect.anything());
    fireEvent.dragStart(tab('web'), { dataTransfer });
    expect(currentWindowDrag()).toEqual({ projectId: 'p1', tabId: 'term:mux:e:w1' });
    // The dragged tab leaves the strip (closed meanwhile): its dragend never comes, so the drag ends here.
    view.rerender(<UnifiedTabStrip tabs={[term('@1', 'shell')]} activeId={null} {...fns} projectId="p1" moveMenu={moveMenu} onMoveToProject={vi.fn()} />);
    expect(currentWindowDrag()).toBeNull();
    resetWindowDragForTest();
  });
});

describe('creating a tab from the strip', () => {
  const openMenu = async (): Promise<HTMLElement> => {
    fireEvent.pointerDown(screen.getByRole('button', { name: 'More ways to open a tab' }), { button: 0, ctrlKey: false });
    return screen.findByRole('menu');
  };

  it('+ opens a terminal at once: no menu, no dialog', () => {
    const onNewAgent = vi.fn();
    const fns = setup(tabs3, 'agent:a1', { onNewAgent, onNewTerminalIn: vi.fn() });
    fireEvent.click(screen.getByRole('button', { name: 'New terminal' }));
    expect(fns.onNewTerminal).toHaveBeenCalledTimes(1);
    expect(onNewAgent).not.toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('the chevron menu holds New terminal, New agent… and New terminal in another folder…, each with its own action', async () => {
    const onNewAgent = vi.fn();
    const onNewTerminalIn = vi.fn();
    const fns = setup(tabs3, 'agent:a1', { onNewAgent, onNewTerminalIn });
    const menu = await openMenu();
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.replace(/[⌘⇧]|Ctrl\+|Shift\+|T$/g, '').trim())).toEqual([
      'New terminal',
      'New agent…',
      'New terminal in another folder…',
    ]);
    // No entry per harness: the harness is chosen in the dialog.
    expect(menu.textContent).not.toMatch(/Claude|Codex|Antigravity/);
    fireEvent.click(screen.getByRole('menuitem', { name: /New agent…/ }));
    expect(onNewAgent).toHaveBeenCalledTimes(1);
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /New terminal in another folder…/ }));
    expect(onNewTerminalIn).toHaveBeenCalledTimes(1);
    await openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: /^New terminal(?! in)/ }));
    expect(fns.onNewTerminal).toHaveBeenCalledTimes(1);
  });

  it('where no agent can start, New agent… is listed disabled with the reason', async () => {
    setup(tabs3, 'agent:a1', { agentsDisabledReason: 'This project has no directory to start an agent session in.' });
    await openMenu();
    const item = screen.getByRole('menuitem', { name: /New agent…/ });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveAttribute('title', 'This project has no directory to start an agent session in.');
  });
});

describe('a tab’s folder hint', () => {
  it('is drawn after the name only for a tab that has one, and is part of what a screen reader hears', () => {
    setup([{ ...term('@1', 'shell'), folderHint: 'api' }, { ...term('@2', 'shell'), folderHint: 'web' }, term('@3', 'build')], 'term:mux:e:@1');
    expect([...document.querySelectorAll('[data-tab-folder-hint]')].map((el) => el.textContent)).toEqual([', in api', ', in web']);
    // (jsdom's name computation trims the hidden words; a browser keeps the space.)
    expect(screen.getByRole('tab', { name: /^shell, in ?api$/ })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: /^build$/ })).toBeInTheDocument();
  });
});

describe('UnifiedTabStrip: "New <kind> in…" (the same work elsewhere)', () => {
  const items = async (index: number): Promise<string[]> => {
    fireEvent.contextMenu(screen.getAllByRole('tab')[index]!, { clientX: 1, clientY: 1 });
    const menu = await screen.findByRole('menu');
    return [...menu.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent ?? '');
  };

  it('names the tab’s own kind (a terminal, or its agent) and hands the tab asked from to the caller; nothing else happens', async () => {
    const onNewLike = vi.fn();
    const codex: StripTab = { ...agent('a2', 'Review'), harness: 'codex' };
    const fns = setup([term('@1', 'one'), codex], 'term:mux:e:@1', { onNewLike });
    expect(await items(0)).toContain('New terminal in…');
    fireEvent.click(screen.getByRole('menuitem', { name: 'New terminal in…' }));
    expect(onNewLike).toHaveBeenLastCalledWith('term:mux:e:@1');
    cleanup();
    setup([term('@1', 'one'), codex], 'term:mux:e:@1', { onNewLike });
    const agentItems = await items(1);
    expect(agentItems).toContain('New Codex in…');
    expect(agentItems).not.toContain('New terminal in…');
    fireEvent.click(screen.getByRole('menuitem', { name: 'New Codex in…' }));
    expect(onNewLike).toHaveBeenLastCalledWith('agent:a2');
    // The tab asked from is not closed, moved or selected by it.
    expect(fns.onClose).not.toHaveBeenCalled();
    expect(fns.onMove).not.toHaveBeenCalled();
  });

  it('is not offered on a tab that is not a session yet (pending, or waiting for its host), on an agent of an unknown kind, or where the caller offers none', async () => {
    const onNewLike = vi.fn();
    const pending: StripTab = { ...agent('p1', 'Claude'), pending: true };
    const waiting: StripTab = { ...term('@9', 'shell'), waiting: true } as StripTab;
    const unknown: StripTab = { ...agent('u1', 'Agent'), harness: null };
    setup([pending, waiting, unknown], 'agent:p1', { onNewLike });
    for (const index of [0, 1, 2]) {
      expect((await items(index)).filter((label) => /^New .* in…$/.test(label))).toEqual([]);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      cleanup();
      setup([pending, waiting, unknown], 'agent:p1', { onNewLike });
    }
    cleanup();
    setup([term('@1', 'one')], 'term:mux:e:@1');
    expect((await items(0)).filter((label) => /^New .* in…$/.test(label))).toEqual([]);
  });
});
