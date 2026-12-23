// @vitest-environment jsdom
/**
 * A terminal whose open completes late re-asserts the keyboard only when it was the focused one AND the keyboard is
 * not in the All projects area (docs/design/ui-global-area.md, decision 6). Real registry, real view, real xterm;
 * only main's terminal bridge is faked (its open is held until the test releases it).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const api = vi.hoisted(() => {
  const terminal = {
    open: vi.fn(),
    write: vi.fn().mockResolvedValue(undefined),
    resize: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
    list: vi.fn().mockResolvedValue([]),
    scrollback: vi.fn().mockResolvedValue([]),
  };
  const fake = { terminal, events: { onTerminalData: () => () => {}, onTerminalExit: () => () => {} } };
  const w = (globalThis as unknown as { window: Record<string, unknown> }).window;
  w.api = fake;
  w.matchMedia ??= (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  });
  w.ResizeObserver ??= class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  };
  return fake;
});

import * as registry from './terminalRegistry';
import { XtermView } from './XtermView';

afterEach(() => {
  cleanup();
  registry.stopReaper();
  document.body.innerHTML = '';
});

/** Mount a focused view whose open is held; returns the release and the view's host. */
async function mountHeld(key: string): Promise<{ release: () => Promise<void>; host: HTMLElement }> {
  let resolve!: (id: string) => void;
  api.terminal.open.mockReturnValueOnce(new Promise<string>((r) => (resolve = r)));
  const view = render(<XtermView projectId="p1" terminalKey={key} visible />);
  await vi.waitFor(() => expect(api.terminal.open).toHaveBeenCalled());
  const host = view.container.querySelector<HTMLElement>(`[data-terminal-key="${key}"]`)!;
  return {
    host,
    release: async () => {
      await act(async () => {
        resolve(`t-${key}`);
        await new Promise((r) => setTimeout(r, 20));
      });
    },
  };
}

function mountArea(): HTMLButtonElement {
  const aside = document.createElement('aside');
  aside.setAttribute('data-global-area', '');
  const row = document.createElement('button');
  aside.appendChild(row);
  document.body.appendChild(aside);
  return row;
}

describe('a terminal that finishes opening late', () => {
  it('takes the keyboard back when it was the focused terminal and the keyboard is on the page', async () => {
    const { release, host } = await mountHeld('a');
    (document.activeElement as HTMLElement | null)?.blur();
    await release();
    expect(host).toContainElement(document.activeElement as HTMLElement);
  });

  it('leaves it in the All projects area', async () => {
    const { release } = await mountHeld('b');
    const row = mountArea();
    row.focus();
    await release();
    expect(document.activeElement).toBe(row);
  });
});
