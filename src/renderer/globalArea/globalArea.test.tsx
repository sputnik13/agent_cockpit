// @vitest-environment jsdom
/**
 * The All projects area, slice 1 (docs/design/ui-global-area.md): its one saved value, the split, the toggle, the
 * chord, the Layout menu section, Dock in the popover, the sash's limits, the Attention button while the list is
 * docked, the here tag, the refused cross-dock drag and the area dock's arrangement. A REAL Dockview runs in jsdom
 * for the area; main's inbox ledger is stubbed (the store is fed snapshots).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ProjectInfo } from '@shared/ipc/channels';

const bridge = vi.hoisted(() => {
  const fake = {
    attention: { list: vi.fn(), dismiss: vi.fn(), clearFinished: vi.fn(), markSeen: vi.fn(), setVisible: vi.fn() },
    projects: { connect: vi.fn(), activate: vi.fn(), openDialog: vi.fn() },
    events: { onAttention: vi.fn() },
  };
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = fake;
  return fake;
});

import { useProjectsStore } from '../providerClient';
import { resetInboxForTest } from '../agent/inboxStore';
import { inboxItem, setInbox } from '../testing/inboxFixtures';
import { installFakeLocalStorage, installResizeObserverStub, removeFakeLocalStorage } from '../testing/dockviewHarness';
import { TooltipProvider } from '../ui';
import { AttentionButton } from '../attention/AttentionButton';
import { resetInboxOpenForTest, useInboxOpenStore } from '../attention/inboxOpenStore';
import { useInboxShortcut } from '../attention/useInboxShortcut';
import { LayoutMenu } from '../shell/LayoutMenu';
import { useWorkspaceControlsStore } from '../workspace/workspaceControlsStore';
import { Workspace, isForeignDrag, refuseForeignDrops, type DockviewApi } from '../workspace/Workspace';
import { __resetPanelFocusForTest } from '../workspace/panelFocus';
import { GlobalPanelIds } from '../workspace/panelIds';
import { resetUnifiedSelectForTest } from '../workspace/unifiedTabNav';
import { WindowBody } from './WindowBody';
import { AreaToggle } from './AreaToggle';
import { useGlobalAreaShortcut } from './useGlobalAreaShortcut';
import { giveFocusBack, mayTakeFocusAutomatically, rememberFocusBeforeArea, resetAreaFocusForTest, returnFocusToArea } from './areaFocus';
import {
  hideGlobalArea,
  resetGlobalArea,
  resetGlobalAreaForTest,
  showGlobalArea,
  toggleGlobalArea,
  useGlobalAreaStore,
} from './globalAreaStore';
import {
  GLOBAL_PANEL_COMPONENT,
  globalAreaApiForTest,
  globalDockviewComponents,
  globalPanelOptions,
  persistArrangement,
  restoreArrangement,
} from './GlobalArea';
import {
  AREA_DEFAULT_WIDTH,
  AREA_MIN_HEIGHT,
  AREA_MIN_WIDTH,
  DEFAULT_GLOBAL_AREA,
  GLOBAL_AREA_KEY,
  PROJECT_MIN_WIDTH,
  areaMaxSize,
  effectiveAreaSize,
  parseGlobalAreaRecord,
  readGlobalAreaRecord,
  saveGlobalAreaRecord,
} from './record';
import { sashDragSize, sashKeySize } from './WindowBody';

const project = (id: string, label: string): ProjectInfo =>
  ({ id, label, kind: 'local', connection: { kind: 'local', rootPath: `/repo/${id}` } }) as unknown as ProjectInfo;

let storage: Map<string, string>;

beforeEach(() => {
  storage = installFakeLocalStorage();
  installResizeObserverStub();
  for (const fn of Object.values(bridge.attention)) fn.mockReset().mockResolvedValue(undefined);
  __resetPanelFocusForTest();
  resetAreaFocusForTest();
  resetInboxForTest();
  resetInboxOpenForTest();
  resetUnifiedSelectForTest();
  resetGlobalAreaForTest();
  useProjectsStore.setState({
    projects: [project('p1', 'Project A'), project('p2', 'Project B')],
    activeId: 'p1',
    activate: vi.fn(async (id: string) => useProjectsStore.setState({ activeId: id })),
  });
  useWorkspaceControlsStore.setState({ available: false, openPanels: [], focusActivePanel: vi.fn() });
});

afterEach(() => {
  cleanup();
  useProjectsStore.setState({ projects: [], activeId: null });
  removeFakeLocalStorage();
});

/** Let Dockview's React portals render. */
const flush = async (): Promise<void> => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

function Shell({ withProjectControl = true }: { withProjectControl?: boolean }): JSX.Element {
  useGlobalAreaShortcut();
  useInboxShortcut();
  return (
    <TooltipProvider>
      <header>
        <AttentionButton />
        <LayoutMenu />
        <AreaToggle />
      </header>
      <WindowBody>
        {withProjectControl ? (
          <button type="button" data-testid="project-control">
            in the project
          </button>
        ) : null}
      </WindowBody>
    </TooltipProvider>
  );
}

const area = (): HTMLElement => document.querySelector<HTMLElement>('[data-global-area]')!;
const toggle = (): HTMLElement => screen.getByRole('button', { name: 'All projects area' });
const chord = (key: string, target: EventTarget = document.activeElement ?? window): void => {
  fireEvent.keyDown(target, { key, ctrlKey: true, shiftKey: true });
};
const projectControl = (): HTMLElement => screen.getByTestId('project-control');
const dockedRows = (): HTMLElement[] => [...area().querySelectorAll<HTMLElement>('[data-inbox-row]')];

describe('the saved value', () => {
  it('round-trips every field under its one key and nothing else', () => {
    saveGlobalAreaRecord({ shown: true, side: 'bottom', width: 400, height: 300, arrangement: { grid: 1 } });
    expect([...storage.keys()]).toEqual([GLOBAL_AREA_KEY]);
    expect(readGlobalAreaRecord()).toEqual({ shown: true, side: 'bottom', width: 400, height: 300, arrangement: { grid: 1 } });
  });

  it('gives the defaults for no value, an unparseable value or a non-object, and keeps the bad value until a save replaces it', () => {
    expect(readGlobalAreaRecord()).toEqual(DEFAULT_GLOBAL_AREA);
    expect(DEFAULT_GLOBAL_AREA).toMatchObject({ shown: false, side: 'right', width: 340, height: 240 });
    storage.set(GLOBAL_AREA_KEY, '{not json');
    expect(readGlobalAreaRecord()).toEqual(DEFAULT_GLOBAL_AREA);
    // Reading never deletes it.
    expect(storage.get(GLOBAL_AREA_KEY)).toBe('{not json');
    for (const raw of ['null', '[]', '"x"', '7']) expect(parseGlobalAreaRecord(raw)).toEqual(DEFAULT_GLOBAL_AREA);
    saveGlobalAreaRecord({ shown: true });
    expect(JSON.parse(storage.get(GLOBAL_AREA_KEY)!)).toEqual({ ...DEFAULT_GLOBAL_AREA, shown: true });
  });

  it('reads field by field: an invalid or missing field takes its default, an unknown one is ignored', () => {
    expect(
      parseGlobalAreaRecord(JSON.stringify({ shown: 'yes', side: 'top', width: 100, height: 'tall', arrangement: [1], extra: 1 })),
    ).toEqual(DEFAULT_GLOBAL_AREA);
    expect(parseGlobalAreaRecord(JSON.stringify({ shown: true, width: 512.4 }))).toEqual({
      ...DEFAULT_GLOBAL_AREA,
      shown: true,
      width: 512,
    });
  });

  it('keeps the fields this build does not know (a newer build’s) and values it does not accept when it saves', () => {
    storage.set(GLOBAL_AREA_KEY, JSON.stringify({ shown: false, side: 'top', width: 400, panes: { logs: 1 }, v: 2 }));
    saveGlobalAreaRecord({ shown: true });
    expect(JSON.parse(storage.get(GLOBAL_AREA_KEY)!)).toEqual({
      ...DEFAULT_GLOBAL_AREA,
      shown: true,
      side: 'top',
      width: 400,
      panes: { logs: 1 },
      v: 2,
    });
    // This build reads the side it does not know as its default.
    expect(readGlobalAreaRecord().side).toBe('right');
  });

  it('merges every save into a fresh read, so the shell and the dock never write back each other’s stale copy', () => {
    saveGlobalAreaRecord({ arrangement: { from: 'dock' } });
    saveGlobalAreaRecord({ shown: true });
    expect(readGlobalAreaRecord()).toMatchObject({ shown: true, arrangement: { from: 'dock' } });
  });
});

describe('sizes', () => {
  it('holds the area between its minimum and what leaves the project area 720px wide (360px tall)', () => {
    expect(effectiveAreaSize('right', 100, 1600)).toBe(AREA_MIN_WIDTH);
    expect(effectiveAreaSize('right', 340, 1600)).toBe(340);
    // At the minimum window width the area is limited to about 300px.
    expect(areaMaxSize('right', 1024)).toBe(1024 - PROJECT_MIN_WIDTH - 3);
    expect(effectiveAreaSize('right', 340, 1024)).toBe(301);
    // Below that the area keeps its own minimum (the window is at its minimum).
    expect(effectiveAreaSize('left', 340, 900)).toBe(AREA_MIN_WIDTH);
    expect(effectiveAreaSize('bottom', 400, 640)).toBe(640 - 360 - 3);
    expect(effectiveAreaSize('bottom', 10, 2000)).toBe(AREA_MIN_HEIGHT);
    // Not laid out yet: no upper limit.
    expect(effectiveAreaSize('right', 900, 0)).toBe(900);
  });

  it('the sash: arrows step 16px towards and away from the project area, Home and End go to the limits', () => {
    expect(sashKeySize('right', 'ArrowLeft', 340, 280, 500)).toBe(356);
    expect(sashKeySize('right', 'ArrowRight', 340, 280, 500)).toBe(324);
    expect(sashKeySize('left', 'ArrowRight', 340, 280, 500)).toBe(356);
    expect(sashKeySize('bottom', 'ArrowUp', 240, 160, 400)).toBe(256);
    expect(sashKeySize('right', 'ArrowRight', 285, 280, 500)).toBe(280);
    expect(sashKeySize('right', 'Home', 340, 280, 500)).toBe(280);
    expect(sashKeySize('right', 'End', 340, 280, 500)).toBe(500);
    expect(sashKeySize('right', 'x', 340, 280, 500)).toBeNull();
    expect(sashDragSize('right', 340, { x: 1000, y: 0 }, { x: 960, y: 0 })).toBe(380);
    expect(sashDragSize('bottom', 240, { x: 0, y: 500 }, { x: 0, y: 540 })).toBe(200);
  });

  it('the sash is a separator naming its size and limits; a drag ends in one save, Enter restores the default', async () => {
    saveGlobalAreaRecord({ shown: true, width: 400 });
    resetGlobalAreaForTest();
    render(<Shell />);
    await flush();
    const sash = screen.getByRole('separator', { name: 'Resize the All projects area' });
    expect(sash).toHaveAttribute('aria-orientation', 'vertical');
    expect(sash).toHaveAttribute('aria-valuenow', '400');
    expect(sash).toHaveAttribute('aria-valuemin', String(AREA_MIN_WIDTH));
    expect(area()).toHaveStyle({ width: '400px' });
    fireEvent.pointerDown(sash, { button: 0, clientX: 1000, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(sash, { clientX: 900, clientY: 10, pointerId: 1 });
    expect(area()).toHaveStyle({ width: '500px' });
    // Nothing saved mid-drag.
    expect(readGlobalAreaRecord().width).toBe(400);
    fireEvent.pointerMove(sash, { clientX: 1500, clientY: 10, pointerId: 1 });
    expect(area()).toHaveStyle({ width: `${AREA_MIN_WIDTH}px` });
    fireEvent.pointerUp(sash, { pointerId: 1 });
    expect(readGlobalAreaRecord().width).toBe(AREA_MIN_WIDTH);
    fireEvent.keyDown(sash, { key: 'Enter' });
    expect(readGlobalAreaRecord().width).toBe(AREA_DEFAULT_WIDTH);
    expect(area()).toHaveStyle({ width: `${AREA_DEFAULT_WIDTH}px` });
  });
});

describe('first launch and the split', () => {
  it('starts hidden with no saved value: no dock is built, the toggle is not pressed, and nothing is written', async () => {
    render(<Shell />);
    await flush();
    expect(area()).not.toBeVisible();
    expect(area().querySelector('.dockview-theme-agent-cockpit')).toBeNull();
    expect(document.querySelector('[data-area-sash]')).toBeNull();
    expect(toggle()).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('main', { name: 'Project workspace' })).toContainElement(projectControl());
    expect(storage.has(GLOBAL_AREA_KEY)).toBe(false);
  });

  it('is a complementary landmark beside the project area at 340px, holding Attention', async () => {
    render(<Shell />);
    act(() => toggleGlobalArea());
    await flush();
    expect(screen.getByRole('complementary', { name: 'All projects' })).toBe(area());
    expect(area()).toBeVisible();
    expect(area()).toHaveStyle({ width: '340px' });
    expect(area().querySelector(`[data-panel-id="${GlobalPanelIds.attention}"]`)).not.toBeNull();
    expect(useGlobalAreaStore.getState().openPanels).toEqual([GlobalPanelIds.attention]);
    // Its group header names the area and has no maximise control.
    expect(within(area()).getByText('All projects')).toHaveAttribute('data-area-label');
    expect(within(area()).queryByRole('button', { name: 'Maximize panel' })).toBeNull();
  });

  it('hiding keeps the dock and its list mounted (the same elements), only not laid out', async () => {
    setInbox([inboxItem({ projectId: 'p1', agentId: 'a' })]);
    render(<Shell />);
    act(() => toggleGlobalArea());
    await flush();
    const row = dockedRows()[0]!;
    act(() => hideGlobalArea());
    expect(area()).toHaveStyle({ display: 'none' });
    expect(row.isConnected).toBe(true);
    act(() => toggleGlobalArea());
    await flush();
    expect(dockedRows()[0]).toBe(row);
  });
});

describe('showing and hiding', () => {
  it('the toggle shows and hides the area without moving the keyboard, and saves the visibility', async () => {
    render(<Shell />);
    projectControl().focus();
    fireEvent.click(toggle());
    await flush();
    expect(toggle()).toHaveAttribute('aria-pressed', 'true');
    expect(area()).toBeVisible();
    expect(readGlobalAreaRecord().shown).toBe(true);
    expect(document.activeElement).toBe(projectControl());
    fireEvent.click(toggle());
    expect(area()).not.toBeVisible();
    expect(readGlobalAreaRecord().shown).toBe(false);
  });

  it('⇧⌘G (Ctrl+Shift+G here) shows the area and moves the keyboard in; again, hides it and gives the keyboard back', async () => {
    setInbox([inboxItem({ projectId: 'p2', agentId: 'a' })]);
    render(<Shell />);
    projectControl().focus();
    chord('G');
    await flush();
    expect(area()).toBeVisible();
    expect(document.activeElement).toBe(dockedRows()[0]);
    chord('G');
    expect(area()).not.toBeVisible();
    expect(document.activeElement).toBe(projectControl());
  });

  it('the chord is ignored in a text input and on key repeat', async () => {
    render(
      <>
        <Shell />
        <input aria-label="rename" />
      </>,
    );
    const input = screen.getByRole('textbox', { name: 'rename' });
    input.focus();
    chord('G', input);
    fireEvent.keyDown(window, { key: 'G', ctrlKey: true, shiftKey: true, repeat: true });
    expect(useGlobalAreaStore.getState().shown).toBe(false);
  });

  it('hiding while the area holds the keyboard gives it back; when that element is gone, to the project’s active panel', async () => {
    const focusActivePanel = vi.fn();
    useWorkspaceControlsStore.setState({ focusActivePanel });
    const { rerender } = render(<Shell />);
    projectControl().focus();
    chord('G');
    await flush();
    expect(area()).toContainElement(document.activeElement as HTMLElement);
    // The element the keyboard came from goes away (a project switch replaced it).
    rerender(<Shell withProjectControl={false} />);
    expect(area()).toContainElement(document.activeElement as HTMLElement);
    act(() => hideGlobalArea());
    expect(focusActivePanel).toHaveBeenCalledOnce();
  });

  it('the Layout menu shows the area without moving the keyboard', async () => {
    render(<Shell />);
    fireEvent.keyDown(screen.getByRole('button', { name: /^Layout/ }), { key: 'Enter' });
    const menu = screen.getByRole('menu', { name: 'Layout' });
    fireEvent.click(within(menu).getByRole('menuitemcheckbox', { name: 'Show the area' }));
    await flush();
    expect(useGlobalAreaStore.getState().shown).toBe(true);
    expect(area()).not.toContainElement(document.activeElement as HTMLElement);
  });

  it('closing the last panel hides the area; showing it again restores Attention', async () => {
    render(<Shell />);
    act(() => toggleGlobalArea());
    await flush();
    act(() => useGlobalAreaStore.getState().dock!.closePanel(GlobalPanelIds.attention));
    expect(useGlobalAreaStore.getState().shown).toBe(false);
    expect(useGlobalAreaStore.getState().openPanels).toEqual([]);
    act(() => toggleGlobalArea());
    await flush();
    expect(useGlobalAreaStore.getState().openPanels).toEqual([GlobalPanelIds.attention]);
    expect(area().querySelector(`[data-panel-id="${GlobalPanelIds.attention}"]`)).not.toBeNull();
  });
});

describe('Attention and the docked list', () => {
  it('Dock in the popover opens the All projects area and puts the keyboard in the list; the chord gives it back', async () => {
    setInbox([inboxItem({ projectId: 'p2', agentId: 'a' })]);
    render(<Shell />);
    projectControl().focus();
    chord('A');
    expect(document.querySelector('[data-attention-popover]')).not.toBeNull();
    fireEvent.click(within(document.querySelector<HTMLElement>('[data-attention-popover]')!).getByRole('button', { name: 'Dock' }));
    await flush();
    expect(document.querySelector('[data-attention-popover]')).toBeNull();
    expect(useGlobalAreaStore.getState().shown).toBe(true);
    expect(document.activeElement).toBe(dockedRows()[0]);
    chord('A');
    expect(document.querySelector('[data-attention-popover]')).toBeNull();
    expect(document.activeElement).toBe(projectControl());
  });

  it('while the list is docked the button and ⇧⌘A move the keyboard into it and back, never opening the popover; the count stays', async () => {
    setInbox([inboxItem({ projectId: 'p1', agentId: 'a' }), inboxItem({ projectId: 'p2', agentId: 'b' })]);
    render(<Shell />);
    act(() => showGlobalArea());
    await flush();
    const button = screen.getByRole('button', { name: /^Attention, 2 windows need you/ });
    expect(button).toHaveAttribute('data-attention-docked');
    projectControl().focus();
    fireEvent.click(button);
    expect(useInboxOpenStore.getState().open).toBe(false);
    expect(document.activeElement).toBe(dockedRows()[0]);
    fireEvent.click(button);
    expect(useInboxOpenStore.getState().open).toBe(false);
    expect(document.activeElement).toBe(projectControl());
    chord('A');
    expect(document.activeElement).toBe(dockedRows()[0]);
    chord('A');
    expect(document.activeElement).toBe(projectControl());
    expect(useInboxOpenStore.getState().open).toBe(false);
    // Hidden again: the popover, as before.
    act(() => hideGlobalArea());
    fireEvent.click(screen.getByRole('button', { name: /^Attention/ }));
    expect(useInboxOpenStore.getState().open).toBe(true);
  });

  it('marks the rows of the project on screen "here"; a switch moves the marks and never reorders or scrolls the list', async () => {
    setInbox([
      inboxItem({ projectId: 'p2', agentId: 'b', since: 500 }),
      inboxItem({ projectId: 'p1', agentId: 'a', since: 700 }),
      inboxItem({ projectId: 'p2', agentId: 'c', kind: 'finished', since: 900 }),
    ]);
    render(<Shell />);
    act(() => showGlobalArea());
    await flush();
    const order = (): string[] => dockedRows().map((r) => r.getAttribute('data-inbox-row')!);
    const here = (): string[] =>
      dockedRows()
        .filter((r) => r.querySelector('[data-inbox-here]'))
        .map((r) => r.getAttribute('data-inbox-project')!);
    const before = order();
    expect(here()).toEqual(['p1']);
    expect(dockedRows().find((r) => r.querySelector('[data-inbox-here]'))!.getAttribute('aria-label')).toContain('Project A (here)');
    const scroller = area().querySelector<HTMLElement>('[data-inbox-sections]')!.parentElement!;
    scroller.scrollTop = 37;
    const rowNodes = dockedRows();
    act(() => useProjectsStore.setState({ activeId: 'p2' }));
    expect(order()).toEqual(before);
    expect(here()).toEqual(['p2', 'p2']);
    expect(scroller.scrollTop).toBe(37);
    // The same row elements (not rebuilt).
    expect(dockedRows()).toEqual(rowNodes);
    // "This project only" stays a toggle, off by default.
    expect(within(area()).getByRole('button', { name: 'This project only' })).toHaveAttribute('aria-pressed', 'false');
  });

  it('with "This project only" on, a switch that removes the focused row leaves the keyboard on the list, not the page', async () => {
    setInbox([inboxItem({ projectId: 'p1', agentId: 'a' }), inboxItem({ projectId: 'p2', agentId: 'b' })]);
    render(<Shell />);
    act(() => showGlobalArea());
    await flush();
    fireEvent.click(within(area()).getByRole('button', { name: 'This project only' }));
    expect(dockedRows().map((r) => r.getAttribute('data-inbox-project'))).toEqual(['p1']);
    act(() => dockedRows()[0]!.focus());
    act(() => useProjectsStore.setState({ activeId: 'p2' }));
    expect(dockedRows().map((r) => r.getAttribute('data-inbox-project'))).toEqual(['p2']);
    expect(document.activeElement).toBe(area().querySelector('[data-inbox-surface="panel"]'));
    // The keyboard left the list for the page (a click on nothing focusable): a later removal takes nothing.
    act(() => dockedRows()[0]!.focus());
    act(() => (document.activeElement as HTMLElement).blur());
    await flush();
    act(() => useProjectsStore.setState({ activeId: 'p1' }));
    expect(document.activeElement).toBe(document.body);
  });

  it('the popover marks no row "here"', () => {
    setInbox([inboxItem({ projectId: 'p1', agentId: 'a' })]);
    render(<Shell />);
    chord('A');
    expect(document.querySelector('[data-attention-popover] [data-inbox-here]')).toBeNull();
  });
});

describe('the area dock', () => {
  async function mountAreaDock(): Promise<DockviewApi> {
    let api!: DockviewApi;
    render(<Workspace components={globalDockviewComponents} onReady={(e) => (api = e.api)} />);
    await flush();
    return api;
  }

  it('leaves out a panel id this build does not know and gives Attention when nothing is left', async () => {
    const api = await mountAreaDock();
    api.addPanel(globalPanelOptions(GlobalPanelIds.attention));
    api.addPanel({ id: 'all-logs', component: GLOBAL_PANEL_COMPONENT, params: { panelId: 'all-logs' }, title: 'Logs' });
    const saved = api.toJSON();
    api.clear();
    act(() => restoreArrangement(api, saved));
    expect(api.panels.map((p) => p.id)).toEqual([GlobalPanelIds.attention]);
    api.clear();
    act(() => restoreArrangement(api, { not: 'a layout' }));
    expect(api.panels.map((p) => p.id)).toEqual([GlobalPanelIds.attention]);
    api.clear();
    act(() => restoreArrangement(api, null));
    expect(api.panels.map((p) => p.id)).toEqual([GlobalPanelIds.attention]);
  });

  it('never saves the arrangement while the area is hidden or its dock has no box', async () => {
    const api = await mountAreaDock();
    act(() => restoreArrangement(api, null));
    useGlobalAreaStore.setState({ shown: false });
    api.layout(340, 600);
    expect(persistArrangement(api)).toBe(false);
    useGlobalAreaStore.setState({ shown: true });
    api.layout(0, 0);
    expect(persistArrangement(api)).toBe(false);
    expect(readGlobalAreaRecord().arrangement).toBeNull();
    api.layout(340, 600);
    expect(persistArrangement(api)).toBe(true);
    expect(readGlobalAreaRecord().arrangement).toMatchObject({ panels: { [GlobalPanelIds.attention]: expect.anything() } });
  });

  it('a drag that comes from the other dock is refused at the group seams; one from its own dock is not', async () => {
    expect(isForeignDrag(undefined, { id: 'a' })).toBe(false);
    expect(isForeignDrag({ viewId: 'a' }, { id: 'a' })).toBe(false);
    expect(isForeignDrag({ viewId: 'b' }, { id: 'a' })).toBe(true);
    // Wired on every dock the host builds: fire the REAL instance's own emitters.
    const api = await mountAreaDock();
    let other!: DockviewApi;
    render(<Workspace components={globalDockviewComponents} onReady={(e) => (other = e.api)} />);
    await flush();
    expect(other.id).not.toBe(api.id);
    type Emitters = { component: { _onWillDrop: { fire(e: unknown): void }; _onWillShowOverlay: { fire(e: unknown): void } } };
    const fire = (dock: DockviewApi, which: '_onWillDrop' | '_onWillShowOverlay', viewId: string) => {
      const ev = { getData: () => ({ viewId, groupId: 'g', panelId: 'p' }), preventDefault: vi.fn() };
      (dock as unknown as Emitters).component[which].fire(ev);
      return ev.preventDefault;
    };
    expect(fire(api, '_onWillDrop', other.id)).toHaveBeenCalled();
    expect(fire(api, '_onWillShowOverlay', other.id)).toHaveBeenCalled();
    expect(fire(api, '_onWillDrop', api.id)).not.toHaveBeenCalled();
    expect(fire(api, '_onWillShowOverlay', api.id)).not.toHaveBeenCalled();
    // The guard itself, on a fake api.
    const handlers: Array<(e: { getData(): { viewId: string } | undefined; preventDefault(): void }) => void> = [];
    const fake = {
      id: 'mine',
      onWillShowOverlay: (h: (typeof handlers)[number]) => (handlers.push(h), { dispose() {} }),
      onWillDrop: (h: (typeof handlers)[number]) => (handlers.push(h), { dispose() {} }),
    };
    refuseForeignDrops(fake as unknown as Parameters<typeof refuseForeignDrops>[0]);
    const prevent = vi.fn();
    for (const h of handlers) h({ getData: () => ({ viewId: 'theirs' }), preventDefault: prevent });
    expect(prevent).toHaveBeenCalledTimes(2);
  });
});

describe('the window body’s size limits (a measured body)', () => {
  /** A ResizeObserver whose callbacks the test fires, for the window body only (Dockview's own observers stay idle). */
  let observers: Array<{ cb: ResizeObserverCallback; els: Element[] }>;
  let saved: typeof ResizeObserver;
  beforeEach(() => {
    observers = [];
    saved = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      private entry: { cb: ResizeObserverCallback; els: Element[] };
      constructor(cb: ResizeObserverCallback) {
        this.entry = { cb, els: [] };
        observers.push(this.entry);
      }
      observe(el: Element): void {
        this.entry.els.push(el);
      }
      unobserve(): void {}
      disconnect(): void {
        this.entry.els = [];
      }
    } as unknown as typeof ResizeObserver;
  });
  afterEach(() => {
    globalThis.ResizeObserver = saved;
  });
  const measureBody = (width: number, height: number): void => {
    const body = document.querySelector('[data-window-body]')!;
    act(() => {
      for (const o of observers.filter((x) => x.els.includes(body)))
        o.cb([{ target: body, contentRect: { width, height } } as unknown as ResizeObserverEntry], {} as ResizeObserver);
    });
  };

  it('a 1024px body holds the area at 301px so the project area keeps 720px; a 0 by 0 report changes nothing', async () => {
    saveGlobalAreaRecord({ shown: true, width: 400 });
    resetGlobalAreaForTest();
    render(<Shell />);
    await flush();
    expect(area()).toHaveStyle({ width: '400px' });
    measureBody(1024, 800);
    expect(area()).toHaveStyle({ width: '301px' });
    const sash = screen.getByRole('separator', { name: 'Resize the All projects area' });
    expect(sash).toHaveAttribute('aria-valuemax', '301');
    // A body with no box (hidden, not laid out) is no observation: the limit stays.
    measureBody(0, 0);
    expect(area()).toHaveStyle({ width: '301px' });
  });

  it('the sash cannot drag or key the area past the limit, and saves the limited size', async () => {
    saveGlobalAreaRecord({ shown: true, width: 300 });
    resetGlobalAreaForTest();
    render(<Shell />);
    await flush();
    measureBody(1024, 800);
    const sash = screen.getByRole('separator', { name: 'Resize the All projects area' });
    fireEvent.pointerDown(sash, { button: 0, clientX: 700, clientY: 10, pointerId: 1 });
    fireEvent.pointerMove(sash, { clientX: 100, clientY: 10, pointerId: 1 });
    fireEvent.pointerUp(sash, { pointerId: 1 });
    expect(readGlobalAreaRecord().width).toBe(301);
    fireEvent.keyDown(sash, { key: 'Home' });
    expect(readGlobalAreaRecord().width).toBe(AREA_MIN_WIDTH);
    fireEvent.keyDown(sash, { key: 'End' });
    expect(readGlobalAreaRecord().width).toBe(301);
  });

  it('at the bottom, a 640px tall body leaves the project area 360px', async () => {
    saveGlobalAreaRecord({ shown: true, side: 'bottom', height: 400 });
    resetGlobalAreaForTest();
    render(<Shell />);
    await flush();
    measureBody(1400, 640);
    expect(area()).toHaveStyle({ height: `${640 - 360 - 3}px` });
  });
});

describe('the area dock, laid out', () => {
  it('saves its arrangement on a layout change while shown and laid out', async () => {
    render(<Shell />);
    act(() => showGlobalArea());
    await flush();
    const api = globalAreaApiForTest()!;
    act(() => api.layout(340, 600));
    expect(readGlobalAreaRecord().arrangement).toBeNull();
    act(() => void api.addGroup());
    await flush();
    expect(readGlobalAreaRecord().arrangement).toMatchObject({ panels: { [GlobalPanelIds.attention]: expect.anything() } });
  });

  it('Reset the area keeps it shown with Attention (clearing for a reset is not closing the last panel)', async () => {
    render(<Shell />);
    act(() => showGlobalArea());
    await flush();
    act(() => globalAreaApiForTest()!.layout(340, 600));
    act(() => resetGlobalArea());
    await flush();
    expect(useGlobalAreaStore.getState().shown).toBe(true);
    expect(useGlobalAreaStore.getState().openPanels).toEqual([GlobalPanelIds.attention]);
    expect(area().querySelector(`[data-panel-id="${GlobalPanelIds.attention}"]`)).not.toBeNull();
  });

  it('Reset the area while it is hidden, or before it was ever shown, saves the default arrangement', async () => {
    saveGlobalAreaRecord({ arrangement: { panels: { 'all-attention': {} }, grid: 'x' } });
    resetGlobalAreaForTest();
    act(() => resetGlobalArea());
    expect(readGlobalAreaRecord().arrangement).toBeNull();
    render(<Shell />);
    act(() => showGlobalArea());
    await flush();
    act(() => globalAreaApiForTest()!.layout(340, 600));
    act(() => void globalAreaApiForTest()!.addGroup());
    await flush();
    act(() => hideGlobalArea());
    expect(readGlobalAreaRecord().arrangement).not.toBeNull();
    act(() => resetGlobalArea());
    expect(readGlobalAreaRecord().arrangement).toBeNull();
  });

  it('the Layout menu checks the panels the area will hold before it is first shown', () => {
    expect(useGlobalAreaStore.getState().openPanels).toEqual([GlobalPanelIds.attention]);
    render(<Shell />);
    fireEvent.keyDown(screen.getByRole('button', { name: /^Layout/ }), { key: 'Enter' });
    const menu = screen.getByRole('menu', { name: 'Layout' });
    const attention = within(menu).getByRole('menuitemcheckbox', { name: 'Attention' });
    expect(attention).toHaveAttribute('aria-checked', 'true');
    // Choosing it with no dock built shows the area with it (there is nothing to close yet).
    fireEvent.click(attention);
    expect(useGlobalAreaStore.getState().shown).toBe(true);
  });

  it('showing it again after its last panel closed re-adds Attention without moving the keyboard', async () => {
    render(<Shell />);
    act(() => toggleGlobalArea());
    await flush();
    act(() => useGlobalAreaStore.getState().dock!.closePanel(GlobalPanelIds.attention));
    projectControl().focus();
    fireEvent.click(toggle());
    await flush();
    expect(useGlobalAreaStore.getState().openPanels).toEqual([GlobalPanelIds.attention]);
    expect(document.activeElement).toBe(projectControl());
  });
});

describe('the keyboard and the area’s controls', () => {
  it('the chord does nothing while a modal dialog is open', () => {
    render(<Shell />);
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('data-state', 'open');
    document.body.appendChild(dialog);
    try {
      chord('G', window);
      expect(useGlobalAreaStore.getState().shown).toBe(false);
    } finally {
      dialog.remove();
    }
    chord('G', window);
    expect(useGlobalAreaStore.getState().shown).toBe(true);
  });

  it('a press on the toggle does not take the keyboard: hiding from inside the area gives it back', async () => {
    setInbox([inboxItem({ projectId: 'p2', agentId: 'a' })]);
    render(<Shell />);
    projectControl().focus();
    chord('G');
    await flush();
    expect(document.activeElement).toBe(dockedRows()[0]);
    // The press is prevented, so the area keeps the keyboard until the click hides it.
    expect(fireEvent.mouseDown(toggle())).toBe(false);
    fireEvent.click(toggle());
    expect(area()).not.toBeVisible();
    expect(document.activeElement).toBe(projectControl());
  });

  it('putting the keyboard back after a project tab press briefly took it does not change where hiding gives it', async () => {
    setInbox([inboxItem({ projectId: 'p2', agentId: 'a' })]);
    render(<Shell />);
    projectControl().focus();
    chord('G');
    await flush();
    const row = dockedRows()[0]!;
    // The press focuses a tab in the top bar; the click then puts the keyboard back on the row.
    const tab = document.createElement('div');
    tab.tabIndex = 0;
    document.querySelector('header')!.appendChild(tab);
    tab.focus();
    act(() => returnFocusToArea(row));
    expect(document.activeElement).toBe(row);
    chord('G');
    expect(document.activeElement).toBe(projectControl());
  });

  it('moving the keyboard within the area never replaces where it goes back to', async () => {
    setInbox([inboxItem({ projectId: 'p2', agentId: 'a' })]);
    render(<Shell />);
    projectControl().focus();
    chord('G');
    await flush();
    // From one area element to another (the toolbar's toggle): the body sees a focus from inside the area.
    act(() => within(area()).getByRole('button', { name: 'This project only' }).focus());
    act(() => rememberFocusBeforeArea());
    chord('G');
    expect(document.activeElement).toBe(projectControl());
    // The same rule directly.
    projectControl().focus();
    rememberFocusBeforeArea();
    act(() => showGlobalArea());
    await flush();
    dockedRows()[0]!.focus();
    rememberFocusBeforeArea();
    expect(mayTakeFocusAutomatically()).toBe(false);
    giveFocusBack();
    expect(document.activeElement).toBe(projectControl());
    expect(mayTakeFocusAutomatically()).toBe(true);
  });
});
