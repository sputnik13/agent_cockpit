// @vitest-environment jsdom
import { useRef, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import { useKeepKeyboardInList } from './useKeepKeyboardInList';

afterEach(cleanup);

function List({ enabled = true }: { enabled?: boolean }): JSX.Element {
  const rootRef = useRef<HTMLDivElement>(null);
  const [rows, setRows] = useState(['a', 'b']);
  const keep = useKeepKeyboardInList(rootRef, enabled);
  return (
    <>
      <button onClick={() => setRows(['b'])}>drop a</button>
      <div ref={rootRef} tabIndex={-1} data-testid="root" {...keep}>
        {rows.map((r) => (
          <button key={r}>{`row ${r}`}</button>
        ))}
      </div>
    </>
  );
}

describe('useKeepKeyboardInList', () => {
  it('gives the keyboard to the list when the focused row leaves', async () => {
    render(<List />);
    const row = screen.getByText('row a');
    act(() => row.focus());
    await act(async () => {
      // The click moves nothing: focus stays on the row until it is removed.
      fireEvent.click(screen.getByText('drop a'));
    });
    expect(screen.getByTestId('root')).toHaveFocus();
  });

  it('does not take the keyboard back once the user left the list for the page', async () => {
    render(<List />);
    const row = screen.getByText('row a');
    act(() => row.focus());
    await act(async () => {
      row.blur(); // to the page, the element still exists
      await Promise.resolve();
    });
    await act(async () => {
      fireEvent.click(screen.getByText('drop a'));
    });
    expect(screen.getByTestId('root')).not.toHaveFocus();
  });

  it('does nothing when disabled', async () => {
    render(<List enabled={false} />);
    act(() => screen.getByText('row a').focus());
    await act(async () => {
      fireEvent.click(screen.getByText('drop a'));
    });
    expect(screen.getByTestId('root')).not.toHaveFocus();
  });
});
