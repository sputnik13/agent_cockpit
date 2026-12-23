// @vitest-environment jsdom
/** The control-mode pane's hand-off entry (UT9): right-click menu and chord, only with a selection. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';

const reg = vi.hoisted(() => ({
  selection: '',
  acquire: vi.fn(),
  focus: vi.fn(),
}));
vi.mock('./controlPaneRegistry', () => ({
  acquire: reg.acquire,
  attach: vi.fn(),
  detach: vi.fn(),
  fit: vi.fn(),
  applyAppearance: vi.fn(),
  appearanceKeyOf: () => 'k',
}));
(globalThis as unknown as { window: Record<string, unknown> }).window.ResizeObserver ??= class {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
};

import { PaneXterm } from './PaneXterm';
import { registerHandoffHost, useAskAgentStore } from '../workspace/handoff';

const host = {
  terminalTabs: () => [],
  agentTabs: () => [],
  activeTerminalLabel: () => 'build',
  canStartAgent: () => true,
  typeInTerminal: async () => ({ ok: true as const }),
  attachToAgent: async () => ({ ok: true as const }),
  subscribe: () => () => {},
};
let off: () => void;
beforeEach(() => {
  reg.selection = '';
  reg.focus.mockReset();
  reg.acquire.mockReset().mockImplementation(() => ({
    appearanceKey: 'k',
    renderer: { getSelection: () => reg.selection, focus: reg.focus },
  }));
  useAskAgentStore.setState({ request: null });
  off = registerHandoffHost('p1', host);
});
afterEach(() => {
  off();
  cleanup();
});

describe('PaneXterm Ask an agent', () => {
  it('right-click with a selection offers the menu; the pane\'s own selection is what is handed over', async () => {
    const { container } = render(<PaneXterm projectId="p1" paneId="%1" />);
    const pane = container.querySelector('.ac-term-host')!;
    expect(fireEvent.contextMenu(pane)).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
    reg.selection = 'segfault at 0';
    expect(fireEvent.contextMenu(pane, { clientX: 3, clientY: 3 })).toBe(false);
    fireEvent.click(await screen.findByRole('menuitem', { name: /Ask an agent/ }));
    expect(useAskAgentStore.getState().request).toMatchObject({ projectId: 'p1', text: 'segfault at 0', sourceLabel: 'build' });
  });

  it('a mousedown on the menu does not reach the pane, whose own handler would take focus and close the menu (live bug)', async () => {
    reg.selection = 'x';
    const { container } = render(<PaneXterm projectId="p1" paneId="%1" />);
    fireEvent.contextMenu(container.querySelector('.ac-term-host')!, { clientX: 3, clientY: 3 });
    const item = await screen.findByRole('menuitem', { name: /Ask an agent/ });
    // The mount itself focuses the pane once (an rAF); only count what the menu press adds.
    await new Promise((r) => setTimeout(r, 50));
    reg.focus.mockClear();
    fireEvent.mouseDown(item);
    expect(reg.focus).not.toHaveBeenCalled();
    // A right-click on the open menu does not open a second one through the pane.
    expect(fireEvent.contextMenu(item)).toBe(false);
  });

  it('primary+Shift+K inside the pane does the same, and only with a selection', () => {
    const { container } = render(<PaneXterm projectId="p1" paneId="%1" />);
    const pane = container.querySelector('.ac-term-host')!;
    const press = () => fireEvent.keyDown(pane, { key: 'K', ctrlKey: true, shiftKey: true });
    expect(press()).toBe(true);
    reg.selection = 'oops';
    expect(press()).toBe(false);
    expect(useAskAgentStore.getState().request).toMatchObject({ text: 'oops' });
  });
});
