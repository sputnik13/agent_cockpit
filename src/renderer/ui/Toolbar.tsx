import type { HTMLAttributes } from 'react';
import { cn } from './cn';

/** Horizontal control strip (filters, mode switches) inside a panel header/body. */
export function Toolbar({ className, ...rest }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn('flex min-h-[32px] shrink-0 flex-wrap items-center gap-x-[8px] gap-y-[4px] border-b border-edge bg-panel px-[8px] py-[4px]', className)}
      role="toolbar"
      {...rest}
    />
  );
}

export function ToolbarSpacer() {
  return <span className="flex-1" />;
}
