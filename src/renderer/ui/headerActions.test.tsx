// @vitest-environment jsdom
/** Panel header actions (docs/design/ui-ux-revamp.md, package 6): the slot portal and the collapse popover. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import {
  HeaderActionsShownProvider,
  MovableActions,
  PanelHeaderActions,
  PanelHeaderSlotProvider,
} from './headerActions';

afterEach(cleanup);

describe('PanelHeaderActions', () => {
  it('outside a panel host renders its actions as a header row of their own', () => {
    render(
      <PanelHeaderActions label="Notes actions">
        <button type="button">Copy</button>
      </PanelHeaderActions>,
    );
    const group = screen.getByRole('group', { name: 'Notes actions' });
    expect(within(group).getByRole('button', { name: 'Copy' })).toBeInTheDocument();
  });

  it('in a panel host renders into the header slot, and only while its body is the shown one', () => {
    const slot = document.createElement('div');
    document.body.append(slot);
    const onCopy = vi.fn();
    const { container, rerender } = render(
      <PanelHeaderSlotProvider value={slot}>
        <HeaderActionsShownProvider value>
          <PanelHeaderActions label="Content actions" fill>
            <button type="button" onClick={onCopy}>
              Download
            </button>
          </PanelHeaderActions>
        </HeaderActionsShownProvider>
      </PanelHeaderSlotProvider>,
    );
    expect(within(container).queryByRole('button', { name: 'Download' })).toBeNull();
    const group = within(slot).getByRole('group', { name: 'Content actions' });
    expect(group).toHaveAttribute('data-header-fill');
    fireEvent.click(within(group).getByRole('button', { name: 'Download' }));
    expect(onCopy).toHaveBeenCalledTimes(1);

    rerender(
      <PanelHeaderSlotProvider value={slot}>
        <HeaderActionsShownProvider value={false}>
          <PanelHeaderActions label="Content actions">
            <button type="button">Download</button>
          </PanelHeaderActions>
        </HeaderActionsShownProvider>
      </PanelHeaderSlotProvider>,
    );
    expect(slot).toBeEmptyDOMElement();
    slot.remove();
  });
});

/** A node of live controls whose state must survive a move between the row and the popover. */
function Harness({ collapsed, onAct }: { collapsed: boolean; onAct: () => void }): JSX.Element {
  const [node] = useState(() => document.createElement('div'));
  const [text, setText] = useState('');
  return (
    <>
      <MovableActions node={node} collapsed={collapsed} label="More Changes actions" />
      {createPortal(
        <>
          <input aria-label="Filter" value={text} onChange={(e) => setText(e.target.value)} />
          <button type="button" onClick={onAct}>
            Refresh changes
          </button>
        </>,
        node,
      )}
      <button type="button">Outside</button>
    </>
  );
}

describe('MovableActions (the collapse rule)', () => {
  it('inline: the live controls are in the row', () => {
    render(<Harness collapsed={false} onAct={() => {}} />);
    expect(screen.getByRole('button', { name: 'Refresh changes' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'More Changes actions' })).toBeNull();
  });

  it('collapsed: one button opens a popover holding the same controls; Escape closes it and refocuses the button', () => {
    const onAct = vi.fn();
    const { rerender } = render(<Harness collapsed={false} onAct={onAct} />);
    // State typed while inline survives the move: the controls are moved, not re-created.
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter' }), { target: { value: 'abc' } });
    rerender(<Harness collapsed onAct={onAct} />);
    expect(screen.queryByRole('button', { name: 'Refresh changes' })).toBeNull();
    const more = screen.getByRole('button', { name: 'More Changes actions' });
    expect(more).toHaveAttribute('aria-expanded', 'false');

    fireEvent.click(more);
    expect(more).toHaveAttribute('aria-expanded', 'true');
    const pop = screen.getByRole('dialog', { name: 'More Changes actions' });
    expect(within(pop).getByRole('textbox', { name: 'Filter' })).toHaveValue('abc');
    // Focus moves into the popover, to its first control.
    expect(within(pop).getByRole('textbox', { name: 'Filter' })).toHaveFocus();
    fireEvent.click(within(pop).getByRole('button', { name: 'Refresh changes' }));
    expect(onAct).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(within(pop).getByRole('button', { name: 'Refresh changes' }), { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'More Changes actions' })).toBeNull();
    expect(more).toHaveFocus();
  });

  it('a click outside closes the popover; growing wide again puts the controls back in the row', () => {
    const { rerender } = render(<Harness collapsed onAct={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'More Changes actions' }));
    expect(screen.getByRole('dialog', { name: 'More Changes actions' })).toBeInTheDocument();
    act(() => {
      fireEvent.pointerDown(screen.getByRole('button', { name: 'Outside' }));
    });
    expect(screen.queryByRole('dialog', { name: 'More Changes actions' })).toBeNull();

    rerender(<Harness collapsed={false} onAct={() => {}} />);
    expect(screen.getByRole('button', { name: 'Refresh changes' })).toBeVisible();
  });
});
