// @vitest-environment jsdom
/**
 * Package 9 of docs/design/ui-ux-revamp.md: the one 36px top bar (project tabs in the drag area, the Layout menu,
 * Attention, Hosts and the app buttons) and its project-tab list (one Tab stop, arrows, the overflow menu).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ProjectInfo } from '@shared/ipc/channels';
import type { ConnectionStatus } from '@shared/providers/types';
import { useProjectsStore, useSessionStore } from '../providerClient';
import { TooltipProvider } from '../ui';
import { useHostsStore } from '../hosts';
import { resetInboxForTest } from '../agent/inboxStore';
import { inboxItem, setInbox } from '../testing/inboxFixtures';
import { useWorkspaceControlsStore } from '../workspace/workspaceControlsStore';
import { COLUMN_RATIOS } from '../workspace/presets';
import { ProjectTabs, windowChrome } from './ProjectTabs';
import { layoutMenuEntries } from './LayoutMenu';
import { fitProjectTabs } from './projectTabsFit';
import { resetWelcomeForTest, useWelcomeStore, WELCOME_DISMISSED_KEY } from './welcomeStore';
import { installFakeLocalStorage, removeFakeLocalStorage } from '../testing/dockviewHarness';

const project = (id: string, label = id): ProjectInfo =>
  ({ id, label, kind: 'local', connection: { kind: 'local', rootPath: `/repo/${id}` } }) as unknown as ProjectInfo;

const activate = vi.fn(async (_id: string) => undefined);

function renderBar(): void {
  render(<ProjectTabs />, { wrapper: TooltipProvider });
}

beforeEach(() => {
  installFakeLocalStorage();
  resetWelcomeForTest();
  resetInboxForTest();
  activate.mockClear();
  useProjectsStore.setState({
    projects: [project('p1', 'alpha'), project('p2', 'beta'), project('p3', 'gamma')],
    activeId: 'p2',
    activate,
  });
  useWorkspaceControlsStore.setState({ available: false, view: 'edit', openPanels: [] });
  useHostsStore.setState({ dialogOpen: false });
  (window as unknown as { api: unknown }).api = { projects: { openDialog: async () => null } };
});

afterEach(() => {
  cleanup();
  useProjectsStore.setState({ projects: [], activeId: null });
  useSessionStore.setState({ statuses: {} });
  delete (window as unknown as { api?: unknown }).api;
  removeFakeLocalStorage();
});

describe('the top bar', () => {
  it('is one header that drags the window, with every control opted out of the drag', () => {
    renderBar();
    const bar = document.querySelector('[data-top-bar]')!;
    expect(bar.tagName).toBe('HEADER');
    expect(bar).toHaveClass('app-drag', 'h-[36px]');
    for (const tab of screen.getAllByRole('tab')) expect(tab).toHaveClass('app-no-drag');
    const controls = screen.getByRole('button', { name: 'Preferences' }).closest('.app-no-drag');
    expect(controls).not.toBeNull();
    expect(controls).toContainElement(screen.getByRole('button', { name: /^Attention/ }));
    expect(controls).toContainElement(screen.getByRole('button', { name: 'Hosts' }));
    expect(controls).toContainElement(screen.getByRole('button', { name: /^Layout/ }));
  });

  it('leaves room for the OS window controls on the side the platform draws them', () => {
    expect(windowChrome('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Electron/42')).toBe('mac');
    expect(windowChrome('Mozilla/5.0 (X11; Linux x86_64) Electron/42')).toBe('frame');
    const ua = vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh) Electron/42');
    renderBar();
    const bar = document.querySelector<HTMLElement>('[data-top-bar]')!;
    expect(bar.dataset['windowChrome']).toBe('mac');
    expect(bar.style.paddingLeft).toBe('80px');
    ua.mockRestore();
  });

  it('keeps the Hosts button and its shortcut, opening the Hosts dialog', () => {
    renderBar();
    const hosts = screen.getByRole('button', { name: 'Hosts' });
    // jsdom has no platform: primary is Ctrl.
    expect(hosts).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+H');
    fireEvent.click(hosts);
    expect(useHostsStore.getState().dialogOpen).toBe(true);
  });

  it('keeps the Attention button with its shortcut and count', () => {
    setInbox([inboxItem({ projectId: 'p1', agentId: 'a' })]);
    renderBar();
    const attention = screen.getByRole('button', { name: 'Attention, 1 window needs you' });
    expect(attention).toHaveAttribute('aria-keyshortcuts', 'Control+Shift+A');
  });

  it('the Layout button names the view; with no workbench or project its project entries are off and the area section is not', () => {
    renderBar();
    const projectEntriesDisabled = (): boolean[] => {
      fireEvent.keyDown(screen.getByRole('button', { name: /^Layout: / }), { key: 'Enter' });
      const menu = screen.getByRole('menu', { name: 'Layout' });
      const states = [
        within(menu).getByRole('menuitemcheckbox', { name: 'Terminal' }),
        within(menu).getByRole('menuitemcheckbox', { name: 'Show the area' }),
      ].map((el) => el.hasAttribute('data-disabled'));
      fireEvent.keyDown(menu, { key: 'Escape' });
      return states;
    };
    // The button stays enabled: the All projects area's section works with no project open.
    expect(screen.getByRole('button', { name: 'Layout: Edit' })).toBeEnabled();
    expect(projectEntriesDisabled()).toEqual([true, false]);
    act(() => useWorkspaceControlsStore.setState({ available: true, view: 'review' }));
    expect(screen.getByRole('button', { name: 'Layout: Review' })).toBeEnabled();
    expect(projectEntriesDisabled()).toEqual([false, false]);
    // A workbench with no project open has no layout to change.
    act(() => useProjectsStore.setState({ activeId: null }));
    expect(projectEntriesDisabled()).toEqual([true, false]);
  });

  it('the Layout menu opens from the keyboard with the views, panels and reset in that order', () => {
    useWorkspaceControlsStore.setState({ available: true, view: 'edit', openPanels: ['terminal', 'changes'] });
    renderBar();
    fireEvent.keyDown(screen.getByRole('button', { name: 'Layout: Edit' }), { key: 'Enter' });
    const menu = screen.getByRole('menu', { name: 'Layout' });
    const checks = within(menu).getAllByRole('menuitemcheckbox');
    expect(checks.map((c) => [c.textContent, c.getAttribute('aria-checked')])).toEqual([
      ['EditCtrl+E', 'true'],
      ['ReviewCtrl+R', 'false'],
      ['Terminal', 'true'],
      ['Content', 'false'],
      ['Changes', 'true'],
      ['Workgraph', 'false'],
      ['Task', 'false'],
      ['Run', 'false'],
      ['Notes', 'false'],
      ['Explorer', 'false'],
      // The project Attention panel is not offered (it is listed only while the layout holds it); the All projects
      // area's section follows. Before the area was first shown it lists what it will hold (Attention, by default).
      ['Show the areaCtrl+Shift+G', 'false'],
      ['Attention', 'true'],
      ['Hosts', 'false'],
    ]);
    expect(within(menu).getAllByRole('menuitem').map((i) => i.textContent)).toEqual([
      'Columns 1:3:1 (default)',
      'Columns 1:2:1',
      'Columns 1:1:1',
      'Columns 2:3:1',
      'Reset the area',
    ]);
  });

  it('shows "Show welcome" in place of the tabs once the welcome was hidden and there is no project', () => {
    useProjectsStore.setState({ projects: [], activeId: null });
    renderBar();
    expect(screen.getByText('No projects yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Show welcome' })).toBeNull();
    act(() => useWelcomeStore.getState().dismiss());
    expect(localStorage.getItem(WELCOME_DISMISSED_KEY)).toBe('1');
    fireEvent.click(screen.getByRole('button', { name: 'Show welcome' }));
    expect(useWelcomeStore.getState().dismissed).toBe(false);
    expect(localStorage.getItem(WELCOME_DISMISSED_KEY)).toBeNull();
  });
});

describe('the Layout menu entries', () => {
  const handlers = () => ({
    choosePreset: vi.fn(),
    openPanel: vi.fn(),
    closePanel: vi.fn(),
    resetTo: vi.fn(),
  });

  it('chooses a view, closes a checked panel, opens an unchecked one and resets to a ratio', () => {
    const h = handlers();
    const entries = layoutMenuEntries({ view: 'review', openPanels: ['terminal'], mac: true, ...h });
    const item = (label: string) => {
      const found = entries.find((e) => !('type' in e) && e.label === label);
      if (!found || 'type' in found) throw new Error(label);
      return found;
    };
    expect(item('Review')).toMatchObject({ checked: true, shortcut: '⌘R', ariaShortcut: 'Meta+R' });
    expect(item('Edit')).toMatchObject({ checked: false, shortcut: '⌘E' });
    item('Edit').onSelect();
    expect(h.choosePreset).toHaveBeenCalledWith('edit');
    item('Terminal').onSelect();
    expect(h.closePanel).toHaveBeenCalledWith('terminal');
    expect(h.openPanel).not.toHaveBeenCalled();
    item('Notes').onSelect();
    expect(h.openPanel).toHaveBeenCalledWith('notes');
    item('Columns 2:3:1').onSelect();
    expect(h.resetTo).toHaveBeenCalledWith(COLUMN_RATIOS[3]);
    // Reset is last, after its own section label.
    const labels = entries.filter((e) => 'type' in e && e.type === 'label').map((e) => (e as { label: string }).label);
    expect(labels).toEqual(['View', 'Panels of this project', "Reset this view's layout"]);
  });

  it('lists the project Attention panel only while the loaded layout holds it, so it can still be closed', () => {
    const h = handlers();
    const titles = (openPanels: Array<'terminal' | 'attention'>): string[] =>
      layoutMenuEntries({ view: 'edit', openPanels, mac: true, ...h }).flatMap((e) =>
        !('type' in e) ? [`${e.label}:${String(e.checked)}`] : [],
      );
    expect(titles(['terminal'])).not.toContain('Attention:false');
    expect(titles(['terminal', 'attention'])).toContain('Attention:true');
    const entries = layoutMenuEntries({ view: 'edit', openPanels: ['attention'], mac: true, ...h });
    const attention = entries.find((e) => !('type' in e) && e.label === 'Attention');
    if (!attention || 'type' in attention) throw new Error('Attention');
    attention.onSelect();
    expect(h.closePanel).toHaveBeenCalledWith('attention');
  });

  it('adds the All projects area section last: show (with the chord), its panels checked by the arrangement, reset', () => {
    const h = handlers();
    const area = { shown: true, openPanels: ['all-attention' as const], toggleArea: vi.fn(), togglePanel: vi.fn(), resetArea: vi.fn() };
    const entries = layoutMenuEntries({ view: 'edit', openPanels: [], mac: true, projectAvailable: false, ...h, area });
    const labels = entries.filter((e) => 'type' in e && e.type === 'label').map((e) => (e as { label: string }).label);
    expect(labels).toEqual(['View', 'Panels of this project', "Reset this view's layout", 'All projects area']);
    const at = entries.findIndex((e) => 'type' in e && e.type === 'label' && e.label === 'All projects area');
    const section = entries.slice(at + 1) as Array<{ label: string; checked?: boolean; disabled?: boolean; shortcut?: string; onSelect: () => void }>;
    expect(section.map((e) => [e.label, e.checked, e.disabled])).toEqual([
      ['Show the area', true, undefined],
      ['Attention', true, undefined],
      ['Hosts', false, undefined],
      ['Reset the area', undefined, undefined],
    ]);
    expect(section[0]!.shortcut).toBe('⇧⌘G');
    section[0]!.onSelect();
    section[1]!.onSelect();
    section[2]!.onSelect();
    section[3]!.onSelect();
    expect(area.toggleArea).toHaveBeenCalledOnce();
    expect(area.togglePanel).toHaveBeenCalledWith('all-attention');
    expect(area.togglePanel).toHaveBeenCalledWith('all-hosts');
    expect(area.resetArea).toHaveBeenCalledOnce();
    // With no project, the project entries are disabled and say why.
    const edit = entries.find((e) => !('type' in e) && e.label === 'Edit') as { disabled?: boolean; title?: string };
    expect(edit).toMatchObject({ disabled: true, title: 'Open a project to change its layout' });
  });
});

describe('the project tabs', () => {
  it('are one tab list with one Tab stop on the active project', () => {
    renderBar();
    const list = screen.getByRole('tablist', { name: 'Projects' });
    const tabs = within(list).getAllByRole('tab');
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false']);
    expect(tabs.map((t) => t.tabIndex)).toEqual([-1, 0, -1]);
  });

  it('arrows, Home and End move focus without switching; Enter and Space switch', () => {
    renderBar();
    const tabs = screen.getAllByRole('tab');
    tabs[1]!.focus();
    fireEvent.keyDown(tabs[1]!, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[2]);
    expect(tabs[2]!.tabIndex).toBe(0);
    fireEvent.keyDown(tabs[2]!, { key: 'ArrowRight' }); // wraps
    expect(document.activeElement).toBe(tabs[0]);
    fireEvent.keyDown(tabs[0]!, { key: 'End' });
    expect(document.activeElement).toBe(tabs[2]);
    fireEvent.keyDown(tabs[2]!, { key: 'Home' });
    expect(document.activeElement).toBe(tabs[0]);
    expect(activate).not.toHaveBeenCalled();
    fireEvent.keyDown(tabs[0]!, { key: 'Enter' });
    expect(activate).toHaveBeenLastCalledWith('p1');
    fireEvent.keyDown(screen.getAllByRole('tab')[2]!, { key: ' ' });
    expect(activate).toHaveBeenLastCalledWith('p3');
  });

  it('shows no host code or hostname on a tab, keeping the detail in its tooltip and its own status dot', () => {
    const far = {
      id: 'r1',
      label: 'far',
      kind: 'remote',
      connection: { kind: 'remote', host: 'build.example', user: 'alice', port: 22, remotePath: '/srv/far' },
    } as unknown as ProjectInfo;
    useProjectsStore.setState({ projects: [project('p1', 'alpha'), far], activeId: 'r1' });
    useSessionStore.setState({ statuses: { r1: { state: 'failed' } as ConnectionStatus } });
    renderBar();
    const [localTab, remoteTab] = screen.getAllByRole('tab');
    // Visible: index, status dot and label only (attention marks when any): no host chip, code, host or user. A
    // project with a failed host adds the one `! host` badge, which names no host in sight.
    const seen = (tab: HTMLElement): string => {
      const copy = tab.cloneNode(true) as HTMLElement;
      copy.querySelectorAll('.sr-only').forEach((n) => n.remove());
      return copy.textContent ?? '';
    };
    expect(seen(localTab!)).toMatch(/^1alpha$/);
    expect(seen(remoteTab!)).toMatch(/^2far! host$/);
    expect(localTab!.querySelector('[data-project-host-badge]')).toBeNull();
    for (const tab of [localTab!, remoteTab!]) {
      expect(within(tab).queryByRole('img', { name: /^host / })).toBeNull();
      expect(tab.textContent).not.toMatch(/loc|bui|build|alice/);
    }
    // The full connection detail stays in the tooltip.
    expect(remoteTab).toHaveAttribute('title', expect.stringContaining('alice@build.example:/srv/far'));
    // The dot is the project's own connection state.
    expect(remoteTab!.querySelector('.rounded-full.bg-removed')).not.toBeNull();
  });

  it('a click on a tab switches and gives the keyboard back to the All projects area when it was there', () => {
    renderBar();
    const aside = document.createElement('aside');
    aside.setAttribute('data-global-area', '');
    const row = document.createElement('button');
    aside.appendChild(row);
    document.body.appendChild(aside);
    // The browser's own press: not prevented (a tab must stay draggable), it focuses the tab.
    const press = (tab: HTMLElement): boolean => {
      const notPrevented = fireEvent.mouseDown(tab);
      tab.focus();
      return notPrevented;
    };
    try {
      row.focus();
      const tab = screen.getAllByRole('tab')[2]!;
      expect(press(tab)).toBe(true);
      fireEvent.click(tab);
      expect(activate).toHaveBeenLastCalledWith('p3');
      expect(document.activeElement).toBe(row);
      // With the keyboard elsewhere the click leaves it on the tab, as before.
      const other = screen.getAllByRole('tab')[0]!;
      row.blur();
      press(other);
      fireEvent.click(other);
      expect(activate).toHaveBeenLastCalledWith('p1');
      expect(document.activeElement).toBe(other);
    } finally {
      aside.remove();
    }
  });

  it('keeps the ⌘/Ctrl+number chord on the tab position', () => {
    renderBar();
    fireEvent.keyDown(window, { key: '3', ctrlKey: true });
    expect(activate).toHaveBeenLastCalledWith('p3');
  });

  describe('that do not fit', () => {
    let restore: Array<() => void> = [];
    beforeEach(() => {
      // jsdom has no layout: each tab is 100px wide, the row 350px.
      const width = (proto: object, prop: 'offsetWidth' | 'clientWidth', get: (el: HTMLElement) => number) => {
        const before = Object.getOwnPropertyDescriptor(proto, prop);
        Object.defineProperty(proto, prop, { configurable: true, get() { return get(this as HTMLElement); } });
        restore.push(() => (before ? Object.defineProperty(proto, prop, before) : delete (proto as Record<string, unknown>)[prop]));
      };
      width(HTMLElement.prototype, 'offsetWidth', (el) => (el.dataset['projectTab'] ? 100 : 0));
      width(Element.prototype, 'clientWidth', (el) => (el.querySelector?.('[role="tablist"]') && el.classList.contains('relative') ? 350 : 0));
      useProjectsStore.setState({
        projects: ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) => project(id)),
        activeId: 'p1',
      });
    });
    afterEach(() => {
      restore.forEach((r) => r());
      restore = [];
    });

    it('move into "N more", keeping the active project and one that needs the user', () => {
      setInbox([inboxItem({ projectId: 'p4', agentId: 'a' })]);
      renderBar();
      const shown = screen.getAllByRole('tab').map((t) => t.dataset['projectTab']);
      expect(shown).toEqual(['p1', 'p4']);
      const hidden = document.querySelector('[data-project-tab="p2"]')!;
      expect(hidden).toHaveAttribute('aria-hidden', 'true');
      expect(hidden).toHaveAttribute('tabindex', '-1');
      const more = screen.getByRole('button', { name: /3 more/ });
      fireEvent.keyDown(more, { key: 'Enter' });
      const menu = screen.getByRole('menu', { name: 'More projects' });
      const items = within(menu).getAllByRole('menuitem');
      expect(items.map((i) => i.textContent)).toEqual(['p2Ctrl+2', 'p3Ctrl+3', 'p5Ctrl+5']);
      fireEvent.click(items[1]!);
      expect(activate).toHaveBeenLastCalledWith('p3');
    });
  });
});

describe('fitProjectTabs', () => {
  const fit = (widths: number[], available: number, activeIndex = 0, needs: boolean[] = []) =>
    fitProjectTabs({ widths, available, moreWidth: 50, activeIndex, needs: widths.map((_, i) => needs[i] ?? false) });

  it('shows every tab when they fit, or before the row has a width', () => {
    expect(fit([100, 100], 200)).toEqual([0, 1]);
    expect(fit([4, 4, 4], 0)).toEqual([0, 1, 2]);
  });

  it('keeps the active tab first, then those that need the user, then the rest in order', () => {
    expect(fit([100, 100, 100, 100], 260, 3)).toEqual([0, 3]);
    expect(fit([100, 100, 100, 100], 260, 3, [false, false, true])).toEqual([2, 3]);
  });

  it('lets a narrower later tab take room a wide one could not, and never drops the active tab', () => {
    expect(fit([100, 300, 60], 220, 0)).toEqual([0, 2]);
    expect(fit([500, 100], 300, 0)).toEqual([0]);
  });
});
