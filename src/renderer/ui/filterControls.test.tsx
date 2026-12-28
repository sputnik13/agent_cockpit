// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

import { FilterChip } from './FilterChip';
import { SearchField, SEARCH_INPUT_CLASS } from './SearchField';

afterEach(cleanup);

describe('FilterChip', () => {
  it('is a pressed toggle with a formatted count; the chosen one carries a check', () => {
    const onToggle = vi.fn();
    const { rerender, container } = render(<FilterChip label="Open" count={1234} on={false} onToggle={onToggle} />);
    const chip = screen.getByRole('button', { name: /Open/ });
    expect(chip).toHaveAttribute('aria-pressed', 'false');
    expect(chip).toHaveTextContent('1,234');
    expect(container.querySelector('svg')).toBeNull();
    fireEvent.click(chip);
    expect(onToggle).toHaveBeenCalledOnce();
    rerender(<FilterChip label="Open" count={1234} on onToggle={onToggle} />);
    expect(chip).toHaveAttribute('aria-pressed', 'true');
    expect(container.querySelector('svg')).not.toBeNull();
  });
});

describe('SearchField', () => {
  it('labels the box by its input and applies the caller width', () => {
    const { container } = render(
      <SearchField className="w-[160px]">
        <input aria-label="Filter notes" className={SEARCH_INPUT_CLASS} />
      </SearchField>,
    );
    expect(screen.getByRole('textbox', { name: 'Filter notes' })).toBeInTheDocument();
    const label = container.querySelector('label');
    expect(label).toHaveClass('h-[24px]', 'w-[160px]');
    expect(label?.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });
});
