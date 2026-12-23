// @vitest-environment jsdom
/**
 * One header row per panel group (docs/design/ui-ux-revamp.md, package 6), on a REAL Dockview with the
 * REAL `PanelHost`: a panel's actions render in its group header (not in its body), follow the group's
 * active panel, keep the panel's focus seam (focus in them is focus in the panel; focus entering them
 * activates the group, as focus entering the body does) and collapse behind "More actions" when the
 * group is narrower than its tabs plus the actions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import type { FunctionComponent } from 'react';
import type { IDockviewPanelProps } from 'dockview-react';

const actions = vi.hoisted(() => ({ refreshChanges: vi.fn(), refreshTasks: vi.fn() }));

vi.mock('../changes', async () => {
  const { PanelHeaderActions } = await import('../ui');
  const ChangesPanel = (): JSX.Element => (
    <div data-panel="changes">
      <PanelHeaderActions label="Changes actions">
        <button type="button" onClick={actions.refreshChanges}>
          Refresh changes
        </button>
      </PanelHeaderActions>
      <input data-testid="in-changes" />
    </div>
  );
  return { ChangesPanel };
});
vi.mock('../beads', async () => {
  const { PanelHeaderActions } = await import('../ui');
  const h = await import('../testing/dockviewHarness');
  const BeadsPanel = (): JSX.Element => (
    <div data-panel="beads">
      <PanelHeaderActions label="Workgraph actions">
        <button type="button" onClick={actions.refreshTasks}>
          Refresh tasks
        </button>
      </PanelHeaderActions>
    </div>
  );
  return { BeadsPanel, TaskDetail: h.stubPanel('taskDetail') };
});
vi.mock('../explorer', async () => ({ ExplorerPanel: (await import('../testing/dockviewHarness')).stubPanel('explorer') }));
vi.mock('../run', async () => ({ RunPanel: (await import('../testing/dockviewHarness')).stubPanel('run') }));
vi.mock('../notes', async () => ({ NotesPanel: (await import('../testing/dockviewHarness')).stubPanel('notes') }));
vi.mock('../content', () => ({ ContentTabs: () => null, ContentViewer: () => null }));
vi.mock('./TerminalWorkspace', async () => {
  const { PanelHeaderActions } = await import('../ui');
  // Like the real workspace: the tab strip fills the group header.
  const TerminalWorkspace = (): JSX.Element => (
    <div data-panel="terminal">
      <PanelHeaderActions label="Terminal tabs" fill>
        <div role="tablist" aria-label="Terminal tab strip">
          <button type="button" role="tab" aria-selected>
            zsh
          </button>
        </div>
      </PanelHeaderActions>
    </div>
  );
  return { TerminalWorkspace };
});
vi.mock('../attention/AttentionPanel', () => ({ AttentionPanel: () => null }));

import { Workspace, type DockviewApi } from './Workspace';
import { dockviewComponents } from './panels';
import { panelOptions } from './presets';
import { __resetPanelFocusForTest, focusPanel } from './panelFocus';
import { installResizeObserverStub } from '../testing/dockviewHarness';
import { TooltipProvider } from '../ui';

async function mount(build: (api: DockviewApi) => void): Promise<DockviewApi> {
  installResizeObserverStub();
  let api!: DockviewApi;
  render(
    <TooltipProvider>
      <Workspace
        components={dockviewComponents as Record<string, FunctionComponent<IDockviewPanelProps>>}
        onReady={(e) => {
          api = e.api;
          build(e.api);
        }}
      />
    </TooltipProvider>,
  );
  await act(async () => {
    await Promise.resolve();
  });
  return api;
}

const headerOf = (api: DockviewApi, panelId: string): HTMLElement =>
  api.getPanel(panelId)!.group.element.querySelector<HTMLElement>('.dv-tabs-and-actions-container')!;
const bodyOf = (panelId: string): HTMLElement | null => document.querySelector(`[data-panel="${panelId}"]`);

beforeEach(() => {
  __resetPanelFocusForTest();
  actions.refreshChanges.mockClear();
  actions.refreshTasks.mockClear();
});
afterEach(cleanup);

/** jsdom has no layout: give the header, Dockview's tabs and the actions widths by class. */
function stubWidths(headerWidth: number): () => void {
  const proto = HTMLElement.prototype;
  const saved = {
    client: Object.getOwnPropertyDescriptor(proto, 'clientWidth'),
    offset: Object.getOwnPropertyDescriptor(proto, 'offsetWidth'),
    scroll: Object.getOwnPropertyDescriptor(proto, 'scrollWidth'),
  };
  Object.defineProperty(proto, 'clientWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('dv-tabs-and-actions-container') ? headerWidth : 0;
    },
  });
  Object.defineProperty(proto, 'scrollWidth', {
    configurable: true,
    get(this: HTMLElement) {
      return this.classList.contains('dv-tabs-container') ? 90 : 0;
    },
  });
  Object.defineProperty(proto, 'offsetWidth', {
    configurable: true,
    get(this: HTMLElement) {
      if (this.classList.contains('ac-panel-header-slot')) return 200;
      if (this.hasAttribute('data-group-fixed')) return 24;
      return 0;
    },
  });
  return () => {
    for (const [key, d] of [
      ['clientWidth', saved.client],
      ['offsetWidth', saved.offset],
      ['scrollWidth', saved.scroll],
    ] as const) {
      if (d) Object.defineProperty(proto, key, d);
    }
  };
}


describe('group header actions (real Dockview, real PanelHost)', () => {
  it("renders the active panel's actions in its group header, not in its body, with the same handler", async () => {
    const api = await mount((a) => {
      a.addPanel(panelOptions('changes'));
    });
    const header = headerOf(api, 'changes');
    const group = within(header).getByRole('group', { name: 'Changes actions' });
    expect(within(bodyOf('changes')!).queryByRole('button', { name: 'Refresh changes' })).toBeNull();
    fireEvent.click(within(group).getByRole('button', { name: 'Refresh changes' }));
    expect(actions.refreshChanges).toHaveBeenCalledTimes(1);
    // The group's maximize control sits in the same row.
    expect(within(header).getByRole('button', { name: 'Maximize panel' })).toBeInTheDocument();
  });

  it("follows the group's active panel: switching tabs swaps the actions", async () => {
    const api = await mount((a) => {
      a.addPanel(panelOptions('changes'));
      a.addPanel({ ...panelOptions('beads'), position: { referencePanel: 'changes', direction: 'within' } });
    });
    const header = headerOf(api, 'changes');
    expect(within(header).getByRole('button', { name: 'Refresh tasks' })).toBeInTheDocument();
    expect(within(header).queryByRole('button', { name: 'Refresh changes' })).toBeNull();
    act(() => api.getPanel('changes')!.api.setActive());
    expect(within(header).getByRole('button', { name: 'Refresh changes' })).toBeInTheDocument();
    expect(within(header).queryByRole('button', { name: 'Refresh tasks' })).toBeNull();
  });

  it('focus in the header actions is focus in the panel: the default focus handler does not take it', async () => {
    const api = await mount((a) => {
      a.addPanel(panelOptions('changes'));
    });
    const button = within(headerOf(api, 'changes')).getByRole('button', { name: 'Refresh changes' });
    button.focus();
    act(() => focusPanel('changes'));
    expect(button).toHaveFocus();
  });

  it('focus entering the header actions activates their group, as focus entering the body does', async () => {
    const api = await mount((a) => {
      a.addPanel(panelOptions('changes'));
      a.addPanel({ ...panelOptions('beads'), position: { referencePanel: 'changes', direction: 'right' } });
    });
    expect(api.activeGroup?.id).toBe(api.getPanel('beads')!.group.id);
    act(() => within(headerOf(api, 'changes')).getByRole('button', { name: 'Refresh changes' }).focus());
    expect(api.activeGroup?.id).toBe(api.getPanel('changes')!.group.id);
  });
});

describe('collapse rule (group narrower than its tabs plus actions)', () => {
  it('a narrow group shows the actions behind "More actions", holding the same live controls', async () => {
    const restore = stubWidths(240); // 240 - 90 tabs - 24 maximize - 16 < 200 natural
    try {
      const api = await mount((a) => {
        a.addPanel(panelOptions('changes'));
      });
      const header = headerOf(api, 'changes');
      expect(within(header).queryByRole('button', { name: 'Refresh changes' })).toBeNull();
      fireEvent.click(within(header).getByRole('button', { name: 'More Changes actions' }));
      const pop = screen.getByRole('dialog', { name: 'More Changes actions' });
      fireEvent.click(within(pop).getByRole('button', { name: 'Refresh changes' }));
      expect(actions.refreshChanges).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('focus leaving the popover closes it; the button names the dialog it opens', async () => {
    const restore = stubWidths(240);
    try {
      const api = await mount((a) => {
        a.addPanel(panelOptions('changes'));
      });
      const more = within(headerOf(api, 'changes')).getByRole('button', { name: 'More Changes actions' });
      expect(more).toHaveAttribute('aria-haspopup', 'dialog');
      fireEvent.click(more);
      const pop = screen.getByRole('dialog', { name: 'More Changes actions' });
      expect(more).toHaveAttribute('aria-controls', pop.id);
      const refresh = within(pop).getByRole('button', { name: 'Refresh changes' });
      expect(refresh).toHaveFocus();
      // Tab out to a control outside the popover (the panel's input).
      act(() => {
        fireEvent.focusOut(refresh, { relatedTarget: screen.getByTestId('in-changes') });
      });
      expect(screen.queryByRole('dialog', { name: 'More Changes actions' })).toBeNull();
      expect(more).toHaveAttribute('aria-expanded', 'false');
    } finally {
      restore();
    }
  });

  it('a wide group keeps the actions in the row', async () => {
    const restore = stubWidths(600);
    try {
      const api = await mount((a) => {
        a.addPanel(panelOptions('changes'));
      });
      const header = headerOf(api, 'changes');
      expect(within(header).getByRole('button', { name: 'Refresh changes' })).toBeInTheDocument();
      expect(within(header).queryByRole('button', { name: 'More Changes actions' })).toBeNull();
    } finally {
      restore();
    }
  });
});

/**
 * Moving a panel into another group (drag and drop, or `moveTo`): Dockview updates the old and the new
 * group headers in one commit, so the new group takes the panel's slot while the old one lets go of it.
 * The old group must never pull the slot back out of the new group's header.
 */
describe('moving a panel between groups keeps its actions in its new header', () => {
  const refreshIn = (api: DockviewApi, panelId: string): HTMLElement | null =>
    within(headerOf(api, panelId)).queryByRole('button', { name: 'Refresh changes' });

  it('a sibling stays behind in the old group', async () => {
    const api = await mount((a) => {
      a.addPanel(panelOptions('notes'));
      a.addPanel({ ...panelOptions('changes'), position: { referencePanel: 'notes', direction: 'within' } });
      a.addPanel({ ...panelOptions('beads'), position: { referencePanel: 'notes', direction: 'right' } });
    });
    const source = api.getPanel('notes')!.group;
    const target = api.getPanel('beads')!.group;
    expect(refreshIn(api, 'changes')).toBeInTheDocument();
    await act(async () => {
      api.getPanel('changes')!.api.moveTo({ group: target, position: 'center' });
    });
    expect(api.getPanel('changes')!.group.id).toBe(target.id);
    expect(target.activePanel?.id).toBe('changes');
    fireEvent.click(refreshIn(api, 'changes')!);
    expect(actions.refreshChanges).toHaveBeenCalledTimes(1);
    // The old group shows only its remaining panel's (none) actions.
    expect(within(source.element).queryByRole('button', { name: 'Refresh changes' })).toBeNull();
  });

  it('the old group is left empty and disposed', async () => {
    const api = await mount((a) => {
      a.addPanel(panelOptions('changes'));
      a.addPanel({ ...panelOptions('beads'), position: { referencePanel: 'changes', direction: 'right' } });
    });
    const target = api.getPanel('beads')!.group;
    await act(async () => {
      api.getPanel('changes')!.api.moveTo({ group: target, position: 'center' });
    });
    expect(api.groups).toHaveLength(1);
    expect(refreshIn(api, 'changes')).toBeInTheDocument();
    // Back to the other tab and again: the actions follow the active panel in the new group.
    act(() => api.getPanel('beads')!.api.setActive());
    expect(refreshIn(api, 'beads')).toBeNull();
    act(() => api.getPanel('changes')!.api.setActive());
    expect(refreshIn(api, 'changes')).toBeInTheDocument();
  });

  it('the Terminal keeps its tab strip in the header of the group it moves to', async () => {
    const api = await mount((a) => {
      a.addPanel(panelOptions('terminal'));
      a.addPanel({ ...panelOptions('notes'), position: { referencePanel: 'terminal', direction: 'within' } });
      a.addPanel({ ...panelOptions('changes'), position: { referencePanel: 'terminal', direction: 'right' } });
    });
    act(() => api.getPanel('terminal')!.api.setActive());
    expect(within(headerOf(api, 'terminal')).getByRole('tab', { name: 'zsh' })).toBeInTheDocument();
    const target = api.getPanel('changes')!.group;
    await act(async () => {
      api.getPanel('terminal')!.api.moveTo({ group: target, position: 'center' });
    });
    const header = headerOf(api, 'terminal');
    expect(within(header).getByRole('group', { name: 'Terminal tabs' })).toBeInTheDocument();
    expect(within(header).getByRole('tab', { name: 'zsh' })).toBeInTheDocument();
  });

  it('a move while the actions are collapsed (popover open) shows them behind the new header\'s button', async () => {
    const restore = stubWidths(240);
    try {
      const api = await mount((a) => {
        a.addPanel(panelOptions('notes'));
        a.addPanel({ ...panelOptions('changes'), position: { referencePanel: 'notes', direction: 'within' } });
        a.addPanel({ ...panelOptions('beads'), position: { referencePanel: 'notes', direction: 'right' } });
      });
      fireEvent.click(within(headerOf(api, 'changes')).getByRole('button', { name: 'More Changes actions' }));
      expect(screen.getByRole('dialog', { name: 'More Changes actions' })).toBeInTheDocument();
      const target = api.getPanel('beads')!.group;
      await act(async () => {
        api.getPanel('changes')!.api.moveTo({ group: target, position: 'center' });
      });
      expect(api.getPanel('changes')!.group.id).toBe(target.id);
      fireEvent.click(within(headerOf(api, 'changes')).getByRole('button', { name: 'More Changes actions' }));
      const pops = screen.getAllByRole('dialog', { name: 'More Changes actions' });
      expect(pops).toHaveLength(1);
      fireEvent.click(within(pops[0]!).getByRole('button', { name: 'Refresh changes' }));
      expect(actions.refreshChanges).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('a panel moved into a group whose popover is open shows its actions in that popover', async () => {
    const restore = stubWidths(240);
    try {
      const api = await mount((a) => {
        a.addPanel(panelOptions('notes'));
        a.addPanel({ ...panelOptions('changes'), position: { referencePanel: 'notes', direction: 'within' } });
        a.addPanel({ ...panelOptions('beads'), position: { referencePanel: 'notes', direction: 'right' } });
      });
      fireEvent.click(within(headerOf(api, 'beads')).getByRole('button', { name: 'More Workgraph actions' }));
      expect(screen.getByRole('dialog', { name: 'More Workgraph actions' })).toBeInTheDocument();
      const target = api.getPanel('beads')!.group;
      await act(async () => {
        api.getPanel('changes')!.api.moveTo({ group: target, position: 'center' });
      });
      const pop = screen.getByRole('dialog', { name: 'More Changes actions' });
      fireEvent.click(within(pop).getByRole('button', { name: 'Refresh changes' }));
      expect(actions.refreshChanges).toHaveBeenCalledTimes(1);
      expect(within(pop).queryByRole('button', { name: 'Refresh tasks' })).toBeNull();
    } finally {
      restore();
    }
  });
});
