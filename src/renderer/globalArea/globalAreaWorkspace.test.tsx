// @vitest-environment jsdom
/**
 * The All projects area beside the REAL workbench (`CockpitWorkspace`, a real Dockview, the real `PanelHost` and its
 * focus seam), with only heavy panel contents stubbed: package 1's acceptance checks in
 * docs/design/ui-global-area.md "Phased Packages" that need both docks.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import type { ProjectInfo } from '@shared/ipc/channels';

vi.hoisted(() => {
  (globalThis as unknown as { window: Record<string, unknown> }).window.api = {
    attention: { list: async () => undefined, markSeen: async () => undefined, setVisible: async () => undefined },
    events: { onAttention: () => () => {} },
  };
});
vi.mock('../beads', async () => {
  const h = await import('../testing/dockviewHarness');
  return { BeadsPanel: h.stubPanel('beads'), TaskDetail: h.stubPanel('taskDetail') };
});
vi.mock('../changes', async () => ({ ChangesPanel: (await import('../testing/dockviewHarness')).stubPanel('changes') }));
vi.mock('../explorer', async () => ({ ExplorerPanel: (await import('../testing/dockviewHarness')).stubPanel('explorer') }));
vi.mock('../run', async () => ({ RunPanel: (await import('../testing/dockviewHarness')).stubPanel('run') }));
vi.mock('../notes', async () => ({ NotesPanel: (await import('../testing/dockviewHarness')).stubPanel('notes') }));
vi.mock('../workspace/TerminalWorkspace', async () => ({
  TerminalWorkspace: (await import('../testing/dockviewHarness')).TerminalStub,
}));
vi.mock('../content', () => ({ ContentTabs: () => null, ContentViewer: () => null }));
vi.mock('../workspace/panelFocus', async (importActual) => {
  const actual = await importActual<typeof import('../workspace/panelFocus')>();
  return { ...actual, focusPanelForce: vi.fn(actual.focusPanelForce) };
});
vi.mock('../workspace/focusMemory', async (importActual) => {
  const actual = await importActual<typeof import('../workspace/focusMemory')>();
  return { ...actual, writeFocus: vi.fn(actual.writeFocus) };
});

import { useProjectsStore } from '../providerClient';
import { resetInboxForTest } from '../agent/inboxStore';
import { inboxItem, setInbox } from '../testing/inboxFixtures';
import {
  addStubPanel,
  inputOf,
  installFakeLocalStorage,
  mountDockview,
  removeFakeLocalStorage,
} from '../testing/dockviewHarness';
import { CockpitWorkspace } from '../workspace/CockpitWorkspace';
import { layoutKey } from '../workspace/layoutKeys';
import { useWorkspaceControlsStore } from '../workspace/workspaceControlsStore';
import { readFocus, writeFocus } from '../workspace/focusMemory';
import { __resetPanelFocusForTest, focusPanelForce } from '../workspace/panelFocus';
import { GlobalPanelIds, PanelIds } from '../workspace/panelIds';
import { registerUnifiedSelect, resetUnifiedSelectForTest } from '../workspace/unifiedTabNav';
import type { DockviewApi } from '../workspace/Workspace';
import { resetInboxOpenForTest } from '../attention/inboxOpenStore';
import { WindowBody } from './WindowBody';
import { resetAreaFocusForTest } from './areaFocus';
import { hideGlobalArea, resetGlobalAreaForTest, showGlobalArea, useGlobalAreaStore } from './globalAreaStore';
import { GLOBAL_AREA_KEY } from './record';
import { TooltipProvider } from '../ui';
import { useHostsStore } from '../hosts/hostsStore';
import type { HostInfo } from '@shared/hosts';

const PROJECTS = [
  { id: 'p1', label: 'Project A', connection: { kind: 'local', rootPath: '/repo/p1' } },
  { id: 'p2', label: 'Project B', connection: { kind: 'local', rootPath: '/repo/p2' } },
] as unknown as ProjectInfo[];

let storage: Map<string, string>;

const flush = (): Promise<void> =>
  act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
const nextFrame = (): Promise<void> =>
  act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  });

/** Save a project's Edit layout as a user's would be (built on a real Dockview with the app's panel options). */
async function seedLayout(projectId: string, build: (api: DockviewApi) => void): Promise<string> {
  let json: unknown;
  await mountDockview((api) => {
    build(api);
    json = api.toJSON();
  });
  cleanup();
  const saved = JSON.stringify(json);
  localStorage.setItem(layoutKey(projectId, 'edit'), saved);
  return saved;
}

const twoColumns = (api: DockviewApi): void => {
  addStubPanel(api, PanelIds.terminal);
  addStubPanel(api, PanelIds.changes, { referencePanel: PanelIds.terminal, direction: 'right' });
  api.getPanel(PanelIds.terminal)!.api.setActive();
};

async function start(): Promise<void> {
  render(
    <WindowBody>
      <CockpitWorkspace />
    </WindowBody>,
  );
  await flush();
  await nextFrame();
  await flush();
}

const area = (): HTMLElement => document.querySelector<HTMLElement>('[data-global-area]')!;
const areaRows = (): HTMLElement[] => [...area().querySelectorAll<HTMLElement>('[data-inbox-row]')];
const layoutValues = (): Array<[string, string]> =>
  [...storage.entries()].filter(([k]) => k.startsWith('agent-cockpit:layout:')).sort(([a], [b]) => a.localeCompare(b));

beforeEach(async () => {
  storage = installFakeLocalStorage();
  __resetPanelFocusForTest();
  resetAreaFocusForTest();
  resetInboxForTest();
  resetInboxOpenForTest();
  resetUnifiedSelectForTest();
  resetGlobalAreaForTest();
  vi.mocked(focusPanelForce).mockClear();
  vi.mocked(writeFocus).mockClear();
  await seedLayout('p1', twoColumns);
  await seedLayout('p2', twoColumns);
  useProjectsStore.setState({
    projects: PROJECTS,
    activeId: 'p1',
    activate: vi.fn(async (id: string) => useProjectsStore.setState({ activeId: id })),
  });
});

afterEach(() => {
  cleanup();
  useProjectsStore.setState({ projects: [], activeId: null });
  removeFakeLocalStorage();
});

describe('focus across a project switch', () => {
  it('a switch with the keyboard in the area leaves it there, on the same (not remounted) list', async () => {
    setInbox([inboxItem({ projectId: 'p1', agentId: 'a' }), inboxItem({ projectId: 'p2', agentId: 'b' })]);
    writeFocus('panel', 'p2', PanelIds.changes);
    await start();
    act(() => showGlobalArea({ focus: true }));
    await flush();
    const row = areaRows()[0]!;
    expect(document.activeElement).toBe(row);
    const panelRoot = area().querySelector(`[data-panel-id="${GlobalPanelIds.attention}"]`);
    vi.mocked(focusPanelForce).mockClear();
    act(() => useProjectsStore.setState({ activeId: 'p2' }));
    await flush();
    await nextFrame();
    await flush();
    expect(document.activeElement).toBe(row);
    expect(area().querySelector(`[data-panel-id="${GlobalPanelIds.attention}"]`)).toBe(panelRoot);
    // The project's remembered focus was not restored over it.
    expect(focusPanelForce).not.toHaveBeenCalled();
  });

  it('a switch with the keyboard in the project restores that project’s focused panel, as before', async () => {
    writeFocus('panel', 'p2', PanelIds.changes);
    await start();
    act(() => showGlobalArea());
    await flush();
    inputOf(PanelIds.terminal)!.focus();
    vi.mocked(focusPanelForce).mockClear();
    act(() => useProjectsStore.setState({ activeId: 'p2' }));
    await flush();
    expect(focusPanelForce).toHaveBeenCalledTimes(1);
  });

  it('a jump from a row of the docked list takes the keyboard into the project, and the area stays open', async () => {
    setInbox([inboxItem({ projectId: 'p2', agentId: 'b' })]);
    await start();
    act(() => showGlobalArea({ focus: true }));
    await flush();
    fireEvent.click(areaRows()[0]!);
    await flush();
    await nextFrame();
    await flush();
    // The switch itself left the keyboard in the area ...
    expect(area()).toContainElement(document.activeElement as HTMLElement);
    // ... and the jump's own select, once the target project's strip is up, takes it to the target.
    const select = vi.fn(() => inputOf(PanelIds.terminal)!.focus());
    act(() => void registerUnifiedSelect('p2', { select, order: () => ['agent:b'], activeId: () => null }));
    expect(select).toHaveBeenCalledWith('agent:b', { focusRequest: true });
    expect(useProjectsStore.getState().activeId).toBe('p2');
    expect(useGlobalAreaStore.getState().shown).toBe(true);
    expect(area()).not.toContainElement(document.activeElement as HTMLElement);
    expect(document.querySelector('[data-dock-area="project"]')).toContainElement(document.activeElement as HTMLElement);
  });

  it('Ctrl+` still focuses the terminal from the area', async () => {
    await start();
    act(() => showGlobalArea({ focus: true }));
    await flush();
    expect(area()).toContainElement(document.activeElement as HTMLElement);
    fireEvent.keyDown(window, { key: '`', code: 'Backquote', ctrlKey: true });
    expect(document.activeElement).toBe(inputOf(PanelIds.terminal));
  });

  it('the area never writes project focus memory, and the body says which area has the keyboard', async () => {
    await start();
    act(() => showGlobalArea({ focus: true }));
    await flush();
    const body = document.querySelector('[data-window-body]')!;
    expect(body).toHaveAttribute('data-keyboard-area', 'global');
    // A genuine activation in the area (its last panel closed, then shown again with Attention re-added).
    act(() => useGlobalAreaStore.getState().dock!.closePanel(GlobalPanelIds.attention));
    act(() => showGlobalArea({ focus: true }));
    await flush();
    expect(area()).toContainElement(document.activeElement as HTMLElement);
    expect(vi.mocked(writeFocus).mock.calls.filter(([, , v]) => v === GlobalPanelIds.attention)).toEqual([]);
    expect(readFocus('panel', 'p1')).not.toBe(GlobalPanelIds.attention);
    act(() => inputOf(PanelIds.terminal)!.focus());
    expect(body).toHaveAttribute('data-keyboard-area', 'project');
  });
});

/** How many times an element matching `selector` (or holding one) left the page from now on. */
function watchDetach(selector: string): { count: () => number; stop: () => void } {
  let n = 0;
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      for (const node of r.removedNodes) {
        if (node instanceof Element && (node.matches(selector) || node.querySelector(selector))) n++;
      }
    }
  });
  mo.observe(document.body, { childList: true, subtree: true });
  return { count: () => n, stop: () => mo.disconnect() };
}

// Dockview takes a panel it renders again out of the page, which in Chromium resets every scroll position inside it
// (an agent transcript following its end showed its first row: local_repo_explorer-tqme.54). jsdom keeps no scroll
// position, so the cause is what is asserted; the built-app check is scripts/screenshots/verify-agent-scroll.mjs.
describe('showing a panel that is already on screen keeps it in the page', () => {
  it('Ctrl+` from another panel moves the keyboard into the terminal without re-rendering it', async () => {
    await start();
    act(() => inputOf(PanelIds.changes)!.focus());
    await flush();
    vi.mocked(writeFocus).mockClear();
    const terminal = document.querySelector('[data-panel="terminal"]');
    const detach = watchDetach('[data-panel="terminal"]');
    fireEvent.keyDown(window, { key: '`', code: 'Backquote', ctrlKey: true });
    await flush();
    detach.stop();
    expect(detach.count()).toBe(0);
    expect(document.querySelector('[data-panel="terminal"]')).toBe(terminal);
    expect(document.activeElement).toBe(inputOf(PanelIds.terminal));
    // Still a genuine activation: the terminal is the project's remembered panel.
    expect(readFocus('panel', 'p1')).toBe(PanelIds.terminal);
  });

  it('choosing a panel that is on screen from the Panels menu activates it without re-rendering it', async () => {
    await start();
    act(() => inputOf(PanelIds.terminal)!.focus());
    const changes = document.querySelector('[data-panel="changes"]');
    const detach = watchDetach('[data-panel="changes"]');
    act(() => useWorkspaceControlsStore.getState().openPanel(PanelIds.changes));
    await flush();
    detach.stop();
    expect(detach.count()).toBe(0);
    expect(document.querySelector('[data-panel="changes"]')).toBe(changes);
    expect(readFocus('panel', 'p1')).toBe(PanelIds.changes);
  });

  it('the Attention button on the shown docked list does not re-render it', async () => {
    await start();
    act(() => showGlobalArea());
    await flush();
    act(() => inputOf(PanelIds.terminal)!.focus());
    const sel = `[data-panel-id="${GlobalPanelIds.attention}"]`;
    const list = area().querySelector(sel);
    expect(list).not.toBeNull();
    const detach = watchDetach(sel);
    act(() => useGlobalAreaStore.getState().dock!.openPanel(GlobalPanelIds.attention, { focus: true }));
    await flush();
    detach.stop();
    expect(detach.count()).toBe(0);
    expect(area().querySelector(sel)).toBe(list);
    expect(area()).toContainElement(document.activeElement as HTMLElement);
  });
});

describe('the Hosts panel across a project switch', () => {
  const host = (hostId: string, name: string, projectIds: string[]): HostInfo =>
    ({
      hostId,
      kind: 'remote',
      name,
      named: false,
      shortCode: name.slice(0, 3),
      hue: 1,
      address: `dev@${name}:22`,
      addressFields: { user: 'dev', host: name, port: 22 },
      target: null,
      identityFile: null,
      state: 'connected',
      detail: null,
      since: null,
      projectIds,
      uses: { windows: 0, orphanWindows: 0, pins: 0, notes: 0 },
      added: false,
    }) as HostInfo;

  it('a switch with the keyboard on a host row leaves it on the same row; the area writes no project focus memory', async () => {
    useHostsStore.setState({ hosts: [host('h1', 'build', ['p1']), host('h2', 'ci', ['p2'])], load: 'ready', error: null });
    writeFocus('panel', 'p2', PanelIds.changes);
    render(
      <TooltipProvider>
        <WindowBody>
          <CockpitWorkspace />
        </WindowBody>
      </TooltipProvider>,
    );
    await flush();
    await nextFrame();
    await flush();
    act(() => showGlobalArea({ focus: true, panel: GlobalPanelIds.hosts }));
    await flush();
    const first = area().querySelector<HTMLElement>('[data-host-row="h1"]')!;
    expect(document.activeElement).toBe(first);
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    const second = area().querySelector<HTMLElement>('[data-host-row="h2"]')!;
    expect(document.activeElement).toBe(second);
    const before = area().querySelector('[data-hosts-panel]')!.innerHTML;
    vi.mocked(focusPanelForce).mockClear();
    act(() => useProjectsStore.setState({ activeId: 'p2' }));
    await flush();
    await nextFrame();
    await flush();
    expect(document.activeElement).toBe(second);
    expect(focusPanelForce).not.toHaveBeenCalled();
    // Nothing in the list depends on the active project.
    expect(area().querySelector('[data-hosts-panel]')!.innerHTML).toBe(before);
    expect(vi.mocked(writeFocus).mock.calls.filter(([, , v]) => v === GlobalPanelIds.hosts)).toEqual([]);
    expect(readFocus('panel', 'p1')).not.toBe(GlobalPanelIds.hosts);
  });
});

describe('the project area beside it', () => {
  it('showing, hiding and the area’s own saves never change any project’s saved layout', async () => {
    await start();
    const before = layoutValues();
    act(() => showGlobalArea({ focus: true }));
    await flush();
    act(() => hideGlobalArea());
    act(() => showGlobalArea());
    await flush();
    act(() => useGlobalAreaStore.getState().dock!.reset());
    expect(layoutValues()).toEqual(before);
    expect([...storage.keys()].filter((k) => !k.startsWith('agent-cockpit:layout:') && !k.startsWith('agent-cockpit:focus:'))).toEqual([
      GLOBAL_AREA_KEY,
    ]);
  });

  it('a saved layout holding the project Attention panel renders it unrewritten, beside the area’s own Attention', async () => {
    const saved = await seedLayout('p1', (api) => {
      twoColumns(api);
      addStubPanel(api, PanelIds.attention, { referencePanel: PanelIds.changes, direction: 'below' });
      api.getPanel(PanelIds.terminal)!.api.setActive();
    });
    await start();
    const restored = localStorage.getItem(layoutKey('p1', 'edit'))!;
    // Restored as saved: no migration rewrote it (it still holds the project Attention panel).
    expect(Object.keys((JSON.parse(restored) as { panels: object }).panels).sort()).toEqual(
      Object.keys((JSON.parse(saved) as { panels: object }).panels).sort(),
    );
    expect(Object.keys((JSON.parse(restored) as { panels: object }).panels)).toContain(PanelIds.attention);
    act(() => showGlobalArea());
    await flush();
    // Showing the area does not touch it.
    expect(localStorage.getItem(layoutKey('p1', 'edit'))).toBe(restored);
    const projectPanel = document.querySelector(`[data-dock-area="project"] [data-panel-id="${PanelIds.attention}"]`);
    const areaPanel = area().querySelector(`[data-panel-id="${GlobalPanelIds.attention}"]`);
    expect(projectPanel).not.toBeNull();
    expect(areaPanel).not.toBeNull();
    // Two focus handlers and two header slots: neither takes the other's.
    expect(document.querySelectorAll(`[data-panel-header-slot="${PanelIds.attention}"]`).length).toBeLessThanOrEqual(1);
    act(() => focusPanelForce(PanelIds.attention));
    expect(projectPanel).toContainElement(document.activeElement as HTMLElement);
    act(() => focusPanelForce(GlobalPanelIds.attention));
    expect(areaPanel).toContainElement(document.activeElement as HTMLElement);
  });

  it('maximising a project group leaves the area where it is; the area has no maximise control', async () => {
    await start();
    act(() => showGlobalArea());
    await flush();
    const maximize = document.querySelector<HTMLElement>('[data-dock-area="project"] [aria-label="Maximize panel"]')!;
    expect(maximize).not.toBeNull();
    fireEvent.click(maximize);
    expect(useGlobalAreaStore.getState().shown).toBe(true);
    expect(area()).toBeVisible();
    expect(area().querySelector('[aria-label="Maximize panel"]')).toBeNull();
  });
});
