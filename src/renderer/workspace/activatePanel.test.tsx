// @vitest-environment jsdom
/**
 * `activatePanel` against the REAL Dockview in jsdom (local_repo_explorer-tqme.54). jsdom keeps no scroll position,
 * so what is asserted is the cause: whether Dockview takes the panel's element out of the page. In Chromium that
 * resets every scroll position inside it with no scroll event (an agent transcript following its end showed its first
 * row after Ctrl+`); the built-app check is `scripts/screenshots/verify-agent-scroll.mjs`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup } from '@testing-library/react';
import { addStubPanel, attachedPanels, mountDockview, watchActivation } from '../testing/dockviewHarness';
import { activatePanel, isPanelShown, revealPanel } from './activatePanel';
import { PanelIds } from './panelIds';
import type { DockviewApi } from './Workspace';

afterEach(() => cleanup());

const flush = (): Promise<void> =>
  act(async () => {
    await Promise.resolve();
  });

/** [terminal] [changes] with Changes the active panel: the terminal is its group's shown tab, in an inactive group. */
function twoColumns(api: DockviewApi): void {
  addStubPanel(api, PanelIds.terminal);
  addStubPanel(api, PanelIds.changes, { referencePanel: PanelIds.terminal, direction: 'right' });
  api.getPanel(PanelIds.changes)!.api.setActive();
}

/** Every time panel `id`'s contents leave the page from now on. */
function watchDetach(id: string): { count: number; stop: () => void } {
  const out = { count: 0, stop: () => mo.disconnect() };
  const mo = new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.removedNodes) {
        if (n instanceof Element && (n.matches(`[data-panel="${id}"]`) || n.querySelector(`[data-panel="${id}"]`))) out.count++;
      }
    }
  });
  mo.observe(document.body, { childList: true, subtree: true });
  return out;
}

const contentOf = (id: string): Element | null => document.querySelector(`[data-panel="${id}"]`);

describe('activatePanel', () => {
  it("Dockview's own setActive takes the shown tab out of the page (why the helper exists)", async () => {
    const api = await mountDockview(twoColumns);
    const detach = watchDetach(PanelIds.terminal);
    act(() => api.getPanel(PanelIds.terminal)!.api.setActive());
    await flush();
    detach.stop();
    // If a Dockview upgrade stops re-rendering the shown panel this fails: the helper may then go.
    expect(detach.count).toBeGreaterThan(0);
  });

  it('activates the shown tab of another group without taking it out of the page', async () => {
    const api = await mountDockview(twoColumns);
    const before = contentOf(PanelIds.terminal);
    const activation = watchActivation(api);
    const detach = watchDetach(PanelIds.terminal);
    act(() => activatePanel(api, api.getPanel(PanelIds.terminal)!));
    await flush();
    detach.stop();
    expect(detach.count).toBe(0);
    expect(contentOf(PanelIds.terminal)).toBe(before);
    expect(api.activePanel?.id).toBe(PanelIds.terminal);
    expect(api.activeGroup).toBe(api.getPanel(PanelIds.terminal)!.group);
    // The active-panel change still fires: CockpitWorkspace records the remembered panel and moves focus from it.
    expect(activation.events).toContain(`panel:${PanelIds.terminal}`);
  });

  it('is a no-op for the panel already active, and never detaches it', async () => {
    const api = await mountDockview((a) => {
      twoColumns(a);
      a.getPanel(PanelIds.terminal)!.api.setActive();
    });
    const activation = watchActivation(api);
    const detach = watchDetach(PanelIds.terminal);
    act(() => activatePanel(api, api.getPanel(PanelIds.terminal)!));
    await flush();
    detach.stop();
    expect(detach.count).toBe(0);
    expect(activation.events).toEqual([]);
  });

  it('still shows a hidden tab', async () => {
    const api = await mountDockview((a) => {
      addStubPanel(a, PanelIds.changes);
      addStubPanel(a, PanelIds.terminal, { referencePanel: PanelIds.changes, direction: 'within' });
      a.getPanel(PanelIds.changes)!.api.setActive();
    });
    expect(attachedPanels()).not.toContain(PanelIds.terminal);
    act(() => activatePanel(api, api.getPanel(PanelIds.terminal)!));
    await flush();
    expect(attachedPanels()).toContain(PanelIds.terminal);
    expect(api.activePanel?.id).toBe(PanelIds.terminal);
  });

  it('leaves a maximized other group, as setActive does', async () => {
    const api = await mountDockview(twoColumns);
    act(() => api.getPanel(PanelIds.changes)!.api.maximize());
    expect(api.hasMaximizedGroup()).toBe(true);
    act(() => activatePanel(api, api.getPanel(PanelIds.terminal)!));
    await flush();
    expect(api.hasMaximizedGroup()).toBe(false);
    expect(api.activePanel?.id).toBe(PanelIds.terminal);
  });
});

describe('revealPanel (the create chords bring the Terminal on screen)', () => {
  const stacked = (a: DockviewApi): void => {
    addStubPanel(a, PanelIds.changes);
    addStubPanel(a, PanelIds.terminal, { referencePanel: PanelIds.changes, direction: 'within' });
    a.getPanel(PanelIds.changes)!.api.setActive();
  };

  it('shows a background tab', async () => {
    const api = await mountDockview(stacked);
    const terminal = api.getPanel(PanelIds.terminal)!;
    expect(isPanelShown(api, terminal)).toBe(false);
    let moved = false;
    act(() => {
      moved = revealPanel(api, terminal);
    });
    await flush();
    expect(moved).toBe(true);
    expect(attachedPanels()).toContain(PanelIds.terminal);
    expect(isPanelShown(api, terminal)).toBe(true);
  });

  it('leaves another maximized group so the panel is seen', async () => {
    const api = await mountDockview(twoColumns);
    act(() => api.getPanel(PanelIds.changes)!.api.maximize());
    const terminal = api.getPanel(PanelIds.terminal)!;
    expect(isPanelShown(api, terminal)).toBe(false);
    act(() => void revealPanel(api, terminal));
    await flush();
    expect(api.hasMaximizedGroup()).toBe(false);
    expect(isPanelShown(api, terminal)).toBe(true);
  });

  it('leaves a panel already on screen exactly as it is, in a group that is not the active one', async () => {
    const api = await mountDockview(twoColumns);
    const terminal = api.getPanel(PanelIds.terminal)!;
    const activation = watchActivation(api);
    const detach = watchDetach(PanelIds.terminal);
    let moved = true;
    act(() => {
      moved = revealPanel(api, terminal);
    });
    await flush();
    detach.stop();
    expect(moved).toBe(false);
    expect(activation.events).toEqual([]);
    expect(detach.count).toBe(0);
    expect(api.activePanel?.id).toBe(PanelIds.changes);
  });

  it('leaves the panel on screen when its own group is the maximized one', async () => {
    const api = await mountDockview(twoColumns);
    const terminal = api.getPanel(PanelIds.terminal)!;
    act(() => terminal.api.maximize());
    const activation = watchActivation(api);
    act(() => void revealPanel(api, terminal));
    await flush();
    expect(api.hasMaximizedGroup()).toBe(true);
    expect(activation.events).toEqual([]);
  });
});
