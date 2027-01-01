// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

import { useAppChord } from './useAppChord';

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

function Probe({ run }: { run: () => void }): null {
  useAppChord((e) => e.ctrlKey && e.key === 'k', run);
  return null;
}

function press(target: EventTarget = document.body, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
}

describe('useAppChord', () => {
  it('runs on a matching chord and consumes it before a bubble listener sees it', () => {
    const run = vi.fn();
    const bubble = vi.fn();
    document.body.addEventListener('keydown', bubble);
    render(<Probe run={run} />);
    const e = press();
    expect(run).toHaveBeenCalledOnce();
    expect(e.defaultPrevented).toBe(true);
    expect(bubble).not.toHaveBeenCalled();
  });

  it('ignores a non-matching key', () => {
    const run = vi.fn();
    render(<Probe run={run} />);
    press(document.body, { key: 'j' });
    expect(run).not.toHaveBeenCalled();
  });

  it('does nothing while typing in a text input, composing, already handled, or over a modal dialog', () => {
    const run = vi.fn();
    // Registered before the chord's listener, so it runs first (same target, capture phase).
    const handled = (e: Event): void => {
      if ((e as KeyboardEvent).shiftKey) e.preventDefault();
    };
    window.addEventListener('keydown', handled, { capture: true });
    render(<Probe run={run} />);
    const input = document.createElement('input');
    document.body.appendChild(input);
    press(input);
    expect(run).not.toHaveBeenCalled();
    press(document.body, { isComposing: true });
    expect(run).not.toHaveBeenCalled();
    press(document.body, { shiftKey: true });
    window.removeEventListener('keydown', handled, { capture: true });
    expect(run).not.toHaveBeenCalled();
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('data-state', 'open');
    document.body.appendChild(dialog);
    press();
    expect(run).not.toHaveBeenCalled();
  });

  it('removes its listener on unmount', () => {
    const run = vi.fn();
    const view = render(<Probe run={run} />);
    view.unmount();
    press();
    expect(run).not.toHaveBeenCalled();
  });
});

describe('useAppChord and the agent message box', () => {
  it('stands down for a key the message box takes, and acts from any other text field', () => {
    const run = vi.fn();
    render(<Probe run={run} />);
    const box = document.createElement('textarea');
    box.setAttribute('data-composer-input', '');
    const plain = document.createElement('textarea');
    document.body.append(box, plain);
    // Ctrl+K is the message box's cut to the end of the line.
    const fromBox = press(box);
    expect(run).not.toHaveBeenCalled();
    expect(fromBox.defaultPrevented).toBe(false);
    press(plain);
    expect(run).toHaveBeenCalledOnce();
  });
});
