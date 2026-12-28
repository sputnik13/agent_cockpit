import type { ReactNode } from 'react';
import { cn } from './cn';
import { SearchIcon } from './icons';

/** The class of the input inside a {@link SearchField}. */
export const SEARCH_INPUT_CLASS = 'min-w-0 flex-1 bg-transparent text-[12px] text-fg outline-none placeholder:text-dim';

/**
 * The 24px search field of a panel toolbar: a labelled box with the search icon, whose focus ring shows when the
 * input inside takes focus. The caller supplies the `<input>` (its label, type, ref and keys) and the box's width
 * classes; anything after the input (a key hint) goes in the same box.
 */
export function SearchField({ className, children }: { className?: string; children: ReactNode }): JSX.Element {
  return (
    <label
      className={cn(
        'flex h-[24px] items-center gap-[4px] rounded border border-control-edge bg-bg px-[6px] focus-within:outline focus-within:outline-2 focus-within:outline-[var(--color-focus)]',
        className,
      )}
    >
      <SearchIcon size={12} className="shrink-0 text-dim" aria-hidden />
      {children}
    </label>
  );
}
