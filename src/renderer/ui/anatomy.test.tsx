// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { StateBlock, SHOW_IN_LOGS } from './feedback';
import { Toaster, showToast, useToastStore, TOAST_SUCCESS_MS } from './Toast';
import { ConfirmDialog, Dialog, Field } from './Dialog';
import { ContextMenu, DropdownMenu, type MenuEntry } from './Menu';
import { Select } from './Select';
import { Button } from './Button';

/**
 * Shared states, toasts, dialog anatomy and menu anatomy
 * (docs/design/ui-ux-revamp.md, "Dialogs, menus and shared states").
 */

beforeAll(() => {
  // Radix Select scrolls the selected option into view and captures the pointer; jsdom has neither.
  const proto = HTMLElement.prototype as unknown as Record<string, unknown>;
  proto.scrollIntoView ??= () => {};
  proto.hasPointerCapture ??= () => false;
  proto.releasePointerCapture ??= () => {};
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('StateBlock', () => {
  it('is a polite busy status while loading', () => {
    render(<StateBlock kind="loading" title="Reading changes…" />);
    const block = screen.getByRole('status');
    expect(block).toHaveAttribute('aria-busy', 'true');
    expect(block).toHaveAttribute('data-state-block', 'loading');
    expect(block).toHaveTextContent('Reading changes…');
  });

  it('shows the empty title, its detail and its action', () => {
    const onAction = vi.fn();
    render(
      <StateBlock kind="empty" title="No notes yet" detail="Notes you add appear here." actions={[{ label: 'Add', onAction }]} />,
    );
    const block = screen.getByRole('status');
    expect(block).not.toHaveAttribute('aria-busy');
    expect(block).toHaveTextContent('Notes you add appear here.');
    fireEvent.click(within(block).getByRole('button', { name: 'Add' }));
    expect(onAction).toHaveBeenCalledTimes(1);
  });

  it('a filtered-empty block leads with its clear action', () => {
    const clear = vi.fn();
    render(<StateBlock kind="no-match" title="No file matches the filter" actions={[{ label: 'Clear filters', primary: true, onAction: clear }]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(clear).toHaveBeenCalled();
  });

  it('an error is an alert with its reason and its recovery action', () => {
    const retry = vi.fn();
    render(<StateBlock kind="error" title="Could not read changes" detail="git exited 128" actions={[{ label: 'Retry', onAction: retry }]} />);
    const block = screen.getByRole('alert');
    expect(block).toHaveTextContent('git exited 128');
    fireEvent.click(within(block).getByRole('button', { name: 'Retry' }));
    expect(retry).toHaveBeenCalled();
  });

  it('offers Show in Logs only for an error written to the main log, and it opens the Logs window', () => {
    const openDiagnostics = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { api: unknown }).api = { openDiagnostics };
    const { rerender } = render(<StateBlock kind="error" title="Failed" />);
    expect(screen.queryByRole('button', { name: SHOW_IN_LOGS })).toBeNull();
    rerender(<StateBlock kind="error" title="Failed" logged />);
    fireEvent.click(screen.getByRole('button', { name: SHOW_IN_LOGS }));
    expect(openDiagnostics).toHaveBeenCalledTimes(1);
    // `logged` means nothing on a state that is not a failure.
    rerender(<StateBlock kind="empty" title="Nothing" logged />);
    expect(screen.queryByRole('button', { name: SHOW_IN_LOGS })).toBeNull();
  });

  it('an offline block is a status, not an alert', () => {
    render(<StateBlock kind="offline" title="dev box is disconnected" />);
    expect(screen.getByRole('status')).toHaveAttribute('data-state-block', 'offline');
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('Toast', () => {
  beforeEach(() => useToastStore.setState({ toasts: [] }));
  const region = (): HTMLElement => screen.getByRole('region', { name: 'Notifications' });

  it('a success toast is a status and leaves on its own', () => {
    vi.useFakeTimers();
    render(<Toaster />);
    act(() => void showToast({ tone: 'success', message: 'Copied path' }));
    expect(within(region()).getByRole('status')).toHaveTextContent('Copied path');
    act(() => vi.advanceTimersByTime(TOAST_SUCCESS_MS));
    expect(within(region()).queryByRole('status')).toBeNull();
  });

  it('does not leave while the pointer is on it', () => {
    vi.useFakeTimers();
    render(<Toaster />);
    act(() => void showToast({ tone: 'success', message: 'Copied path' }));
    fireEvent.mouseEnter(within(region()).getByRole('status'));
    act(() => vi.advanceTimersByTime(TOAST_SUCCESS_MS * 2));
    expect(within(region()).getByRole('status')).toBeInTheDocument();
  });

  it('a failure toast is an alert with its reason and stays until dismissed', () => {
    vi.useFakeTimers();
    render(<Toaster />);
    act(() => void showToast({ tone: 'error', message: 'Could not download a.ts', detail: 'Permission denied' }));
    const alert = within(region()).getByRole('alert');
    expect(alert).toHaveTextContent('Permission denied');
    act(() => vi.advanceTimersByTime(TOAST_SUCCESS_MS * 3));
    fireEvent.click(within(alert).getByRole('button', { name: 'Dismiss' }));
    expect(within(region()).queryByRole('alert')).toBeNull();
  });

  it('runs an action and closes, shows at most two actions and three toasts', () => {
    render(<Toaster />);
    const undo = vi.fn();
    act(() =>
      void showToast({
        tone: 'success',
        message: 'Closed tab',
        actions: [
          { label: 'Undo', onAction: undo },
          { label: 'Open', onAction: () => {} },
          { label: 'Third', onAction: () => {} },
        ],
      }),
    );
    expect(screen.queryByRole('button', { name: 'Third' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(undo).toHaveBeenCalled();
    expect(useToastStore.getState().toasts).toHaveLength(0);
    act(() => {
      for (const m of ['1', '2', '3', '4']) showToast({ tone: 'success', message: m });
    });
    expect(useToastStore.getState().toasts.map((t) => t.message)).toEqual(['2', '3', '4']);
  });
});

describe('Dialog anatomy', () => {
  it('has a title row with Close, a scrolling body and a footer', () => {
    render(
      <Dialog open onOpenChange={() => {}} title="Sessions" description="Live sessions" footer={<Button>Done</Button>}>
        <div>rows</div>
      </Dialog>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Sessions' });
    expect(dialog).toHaveAccessibleDescription('Live sessions');
    expect(dialog.className).toContain('max-h-[calc(100vh-32px)]');
    const body = dialog.querySelector('[data-dialog-body]')!;
    expect(body.className).toContain('overflow-y-auto');
    expect(body).toHaveTextContent('rows');
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Done' })).toBeInTheDocument();
  });

  it('focuses the first field on open, not Close, and returns focus to the opener on close', async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>Open it</button>
          <Dialog open={open} onOpenChange={setOpen} title="Add">
            <input aria-label="Host" />
          </Dialog>
        </>
      );
    }
    render(<Harness />);
    const opener = screen.getByRole('button', { name: 'Open it' });
    opener.focus();
    fireEvent.click(opener);
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(screen.getByLabelText('Host')).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    // Radix restores focus on the next task after the dialog unmounts.
    await waitFor(() => expect(opener).toHaveFocus());
  });
});

describe('ConfirmDialog', () => {
  it('is an alertdialog that asks the question, focuses the safe choice and names the action', () => {
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="Close “build”?"
        keepLabel="Keep tab"
        confirmLabel="End its panes and close"
        onConfirm={onConfirm}
      >
        This ends every pane in this tab.
      </ConfirmDialog>,
    );
    const dialog = screen.getByRole('alertdialog', { name: 'Close “build”?' });
    expect(dialog).toHaveTextContent('This ends every pane in this tab.');
    // The body describes the dialog, so it is read with the question.
    expect(dialog).toHaveAccessibleDescription('This ends every pane in this tab.');
    const keep = within(dialog).getByRole('button', { name: 'Keep tab' });
    expect(keep).toHaveFocus();
    // The safe choice comes first; the destructive action is last (on the right).
    const buttons = within(dialog).getAllByRole('button').map((b) => b.textContent);
    expect(buttons.indexOf('Keep tab')).toBeLessThan(buttons.indexOf('End its panes and close'));
    fireEvent.click(keep);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onConfirm).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'End its panes and close' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('turns both buttons off while the action runs', () => {
    render(
      <ConfirmDialog open onOpenChange={() => {}} title="Close?" keepLabel="Keep" confirmLabel="Ending…" onConfirm={() => {}} busy>
        body
      </ConfirmDialog>,
    );
    expect(screen.getByRole('button', { name: 'Keep' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Ending…' })).toBeDisabled();
  });
});

describe('Field', () => {
  it('labels the control and describes it by its help, then by its error', () => {
    const { rerender } = render(
      <Field label="Port" hint="optional" help="Leave empty to use 22.">
        {(p) => <input {...p} />}
      </Field>,
    );
    const input = screen.getByRole('textbox', { name: /^Port/ });
    expect(input).toHaveAccessibleDescription('Leave empty to use 22.');
    expect(input).not.toHaveAttribute('aria-invalid');
    rerender(
      <Field label="Port" hint="optional" help="Leave empty to use 22." error="Use a number, 1 to 65535.">
        {(p) => <input {...p} />}
      </Field>,
    );
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription('Use a number, 1 to 65535.');
    expect(screen.getByRole('alert')).toHaveTextContent('Use a number, 1 to 65535.');
  });

  it('has no description when it has neither help nor error', () => {
    render(<Field label="Name">{(p) => <input {...p} />}</Field>);
    expect(screen.getByRole('textbox', { name: 'Name' })).not.toHaveAttribute('aria-describedby');
  });
});

describe('Menu anatomy', () => {
  const open = (name: string): void => {
    fireEvent.pointerDown(screen.getByRole('button', { name }), { button: 0, ctrlKey: false });
  };

  it('marks the checked item with a check and aria-checked, with sections and a shortcut column', async () => {
    const pick = vi.fn();
    const items: MenuEntry[] = [
      { type: 'label', label: 'Views' },
      { label: 'Code', checked: true, shortcut: '⌘E', ariaShortcut: 'Meta+E', onSelect: () => {} },
      { label: 'Review', checked: false, shortcut: '⌘R', ariaShortcut: 'Meta+R', onSelect: pick },
      { type: 'separator' },
      { label: 'Reset layout', danger: true, onSelect: () => {} },
    ];
    render(<DropdownMenu trigger={<button>View</button>} items={items} />);
    open('View');
    const code = await screen.findByRole('menuitemcheckbox', { name: 'Code' });
    expect(code).toHaveAttribute('aria-checked', 'true');
    // The check is drawn, not only coloured: the checked item carries the indicator's icon, the other does not.
    expect(code.querySelector('svg')).not.toBeNull();
    const review = screen.getByRole('menuitemcheckbox', { name: 'Review' });
    expect(review).toHaveAttribute('aria-checked', 'false');
    expect(review.querySelector('svg')).toBeNull();
    expect(review).toHaveAttribute('aria-keyshortcuts', 'Meta+R');
    expect(review).toHaveTextContent('⌘R');
    expect(screen.getByRole('separator')).toBeInTheDocument();
    expect(screen.getByText('Views')).toBeInTheDocument();
    // A plain item has no check column entry and stays a menuitem.
    expect(screen.getByRole('menuitem', { name: 'Reset layout' })).toBeInTheDocument();
    fireEvent.click(review);
    expect(pick).toHaveBeenCalled();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('a keepOpen item toggles without closing the menu', async () => {
    const toggle = vi.fn();
    render(
      <DropdownMenu
        trigger={<button>States</button>}
        label="States shown"
        returnFocus
        items={[{ label: 'Ready', checked: true, keepOpen: true, onSelect: toggle }]}
      />,
    );
    open('States');
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Ready' }));
    expect(toggle).toHaveBeenCalled();
    expect(screen.getByRole('menu', { name: 'States shown' })).toBeInTheDocument();
  });

  it('a note is plain text in the menu, not an item the keyboard stops on', async () => {
    render(
      <DropdownMenu
        trigger={<button>Model</button>}
        items={[
          { label: 'large', checked: true, onSelect: () => {} },
          { type: 'separator' },
          { type: 'note', text: 'Applies to this session only.' },
        ]}
      />,
    );
    open('Model');
    const menu = await screen.findByRole('menu');
    const note = screen.getByText('Applies to this session only.');
    expect(note).toHaveAttribute('data-menu-note');
    expect(note.closest('[role^="menuitem"]')).toBeNull();
    expect(screen.getAllByRole('menuitemcheckbox')).toHaveLength(1);
    expect(menu).toContainElement(note);
  });

  it('shows why a disabled item is off as its second line and its description', () => {
    render(
      <ContextMenu items={[{ label: 'Download', disabled: true, title: 'Deleted files cannot be downloaded.', onSelect: () => {} }]}>
        <div>row</div>
      </ContextMenu>,
    );
    fireEvent.contextMenu(screen.getByText('row'));
    const item = screen.getByRole('menuitem', { name: 'Download' });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveTextContent('Deleted files cannot be downloaded.');
    expect(item).toHaveAccessibleDescription('Deleted files cannot be downloaded.');
  });
});

describe('Select', () => {
  it('marks the selected option with a check, not by colour alone', async () => {
    render(
      <Select
        aria-label="Backend"
        value="b"
        onValueChange={() => {}}
        options={[
          { value: 'a', label: 'Alpha' },
          { value: 'b', label: 'Beta' },
        ]}
      />,
    );
    fireEvent.keyDown(screen.getByRole('combobox', { name: 'Backend' }), { key: 'Enter' });
    const beta = await screen.findByRole('option', { name: 'Beta' });
    expect(beta).toHaveAttribute('aria-selected', 'true');
    expect(beta.querySelector('svg')).not.toBeNull();
    expect(screen.getByRole('option', { name: 'Alpha' }).querySelector('svg')).toBeNull();
  });
});
