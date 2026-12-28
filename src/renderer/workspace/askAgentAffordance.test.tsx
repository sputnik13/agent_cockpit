// @vitest-environment jsdom
/** UT9 entry points: a terminal's right-click menu and primary+Shift+K, only while a selection exists. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { useRef } from 'react';
import { useAskAgentAffordance } from './askAgentAffordance';
import { registerHandoffHost, useAskAgentStore, type HandoffHost } from './handoff';

let selection = '';
let wordSelectsOnRightClick = false;
const focusTerminal = vi.fn();

function Terminal(): JSX.Element {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const ask = useAskAgentAffordance({ projectId: 'p1', hostRef, getSelection: () => selection, focusTerminal });
  return (
    <div ref={hostRef} data-testid="host" onContextMenu={ask.onContextMenu}>
      <textarea aria-label="xterm input" />
      {/* xterm's own contextmenu handler (on a descendant, bubble phase): on macOS it selects the word under the pointer. */}
      <div data-testid="xterm-element" ref={(el) => {
        if (el && !el.dataset.wired) {
          el.dataset.wired = '1';
          el.addEventListener('contextmenu', () => {
            if (wordSelectsOnRightClick) selection = 'word';
          });
        }
      }} />
      {ask.menu}
    </div>
  );
}

const host: HandoffHost = {
  terminalTabs: () => [],
  terminalHostNote: () => null,
  agentTabs: () => [],
  activeTerminalLabel: () => 'server',
  agentDirectory: () => null,
  canStartAgent: () => true,
  typeInTerminal: async () => ({ ok: true }),
  attachToAgent: async () => ({ ok: true }),
  subscribe: () => () => {},
};
let off: () => void;
beforeEach(() => {
  selection = '';
  wordSelectsOnRightClick = false;
  focusTerminal.mockReset();
  useAskAgentStore.setState({ request: null });
  off = registerHandoffHost('p1', host);
});
afterEach(() => {
  off();
  cleanup();
});

const chord = (init: KeyboardEventInit = {}) =>
  fireEvent.keyDown(screen.getByLabelText('xterm input'), { key: 'k', ctrlKey: true, shiftKey: true, ...init });

describe('right-click menu', () => {
  it('with a selection opens a menu offering Ask an agent, which requests the chooser with the selected text', async () => {
    selection = 'error: boom';
    render(<Terminal />);
    const notPrevented = fireEvent.contextMenu(screen.getByTestId('host'), { clientX: 20, clientY: 30 });
    expect(notPrevented).toBe(false); // the browser menu is replaced
    const item = await screen.findByRole('menuitem', { name: /Ask an agent/ });
    expect(item).toHaveTextContent('Ctrl+Shift+K');
    fireEvent.click(item);
    expect(useAskAgentStore.getState().request).toMatchObject({ projectId: 'p1', text: 'error: boom', sourceLabel: 'server' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    // The chooser owns focus now: the terminal is not refocused over it.
    expect(focusTerminal).not.toHaveBeenCalled();
  });

  it('macOS: a right-click that only made xterm select the word under it (no selection before) is NOT an Ask an agent request', () => {
    wordSelectsOnRightClick = true;
    render(<Terminal />);
    // The click lands on xterm's element: its handler selects "word" before the host's bubble handler runs.
    expect(fireEvent.contextMenu(screen.getByTestId('xterm-element'))).toBe(true);
    expect(selection).toBe('word');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('macOS: a PRE-EXISTING selection is what the menu offers, not the word xterm selected for the click', async () => {
    wordSelectsOnRightClick = true;
    selection = 'the whole error: boom';
    render(<Terminal />);
    expect(fireEvent.contextMenu(screen.getByTestId('xterm-element'))).toBe(false);
    fireEvent.click(await screen.findByRole('menuitem', { name: /Ask an agent/ }));
    expect(useAskAgentStore.getState().request).toMatchObject({ text: 'the whole error: boom' });
  });

  it('without a selection (or a blank one) intercepts nothing, so a program using the right button is untouched', () => {
    render(<Terminal />);
    expect(fireEvent.contextMenu(screen.getByTestId('host'))).toBe(true);
    selection = '  \n ';
    expect(fireEvent.contextMenu(screen.getByTestId('host'))).toBe(true);
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('without a mounted workspace intercepts nothing', () => {
    off();
    selection = 'text';
    render(<Terminal />);
    expect(fireEvent.contextMenu(screen.getByTestId('host'))).toBe(true);
    off = registerHandoffHost('p1', host);
  });

  it('Escape closes it without a request and returns focus to the terminal', async () => {
    selection = 'text';
    render(<Terminal />);
    fireEvent.contextMenu(screen.getByTestId('host'), { clientX: 1, clientY: 1 });
    const menu = await screen.findByRole('menu', { name: 'Terminal selection' });
    expect(menu).toBeInTheDocument();
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await waitFor(() => expect(focusTerminal).toHaveBeenCalled());
    expect(useAskAgentStore.getState().request).toBeNull();
  });
});

describe('primary+Shift+K', () => {
  it('with a selection requests the chooser and is consumed (the program never sees it)', () => {
    selection = 'out';
    render(<Terminal />);
    expect(chord()).toBe(false);
    expect(useAskAgentStore.getState().request).toMatchObject({ text: 'out' });
  });

  it('without a selection passes through to the program, and opens nothing', () => {
    render(<Terminal />);
    expect(chord()).toBe(true);
    selection = '   ';
    expect(chord()).toBe(true);
    expect(useAskAgentStore.getState().request).toBeNull();
  });

  it('ignores other modifier combinations, other keys, and key repeat', () => {
    selection = 'out';
    render(<Terminal />);
    for (const init of [{ shiftKey: false }, { ctrlKey: false }, { altKey: true }, { metaKey: true }, { key: 'j' }, { repeat: true }]) {
      expect(chord(init)).toBe(true);
    }
    expect(useAskAgentStore.getState().request).toBeNull();
  });

  it('a second request replaces the first (the latest selection wins)', () => {
    selection = 'one';
    render(<Terminal />);
    act(() => void chord());
    const first = useAskAgentStore.getState().request!.seq;
    selection = 'two';
    act(() => void chord());
    expect(useAskAgentStore.getState().request).toMatchObject({ text: 'two' });
    expect(useAskAgentStore.getState().request!.seq).toBeGreaterThan(first);
  });
});
