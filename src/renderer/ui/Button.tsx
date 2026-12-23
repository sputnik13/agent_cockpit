import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { cn } from './cn';

type Variant = 'default' | 'primary' | 'ghost' | 'danger';
/**
 * Control heights (docs/design/ui-ux-revamp.md, Foundations): `sm` 24px for
 * toolbars, `md` 28px for form fields and dialog buttons, `lg` 32px for the
 * primary action of an empty state or welcome. Text is 12px on controls, 13px
 * on the large one. Sizes are in px: the root font size is 13px, so Tailwind's
 * rem-based spacing (h-6 = 19.5px) would miss the scale.
 */
type Size = 'sm' | 'md' | 'lg';

const VARIANT: Record<Variant, string> = {
  default: 'bg-panel-2 border-edge-strong text-fg hover:bg-elev hover:border-control-edge',
  primary: 'bg-accent border-accent text-on-accent font-semibold hover:brightness-110',
  ghost: 'bg-transparent border-transparent text-dim hover:text-fg hover:bg-elev',
  danger: 'bg-panel-2 border-removed/55 text-removed hover:border-removed hover:bg-elev',
};

/** Height, text and gap per size; padding is separate so an icon button can be square. */
const SIZE: Record<Size, string> = {
  sm: 'h-[24px] text-[12px] gap-[4px]',
  md: 'h-[28px] text-[12px] gap-[4px]',
  lg: 'h-[32px] text-[13px] gap-[8px]',
};

const PAD: Record<Size, string> = { sm: 'px-[8px]', md: 'px-[12px]', lg: 'px-[16px]' };

/** Icon buttons are square and carry no padding class (preflight zeroes button padding). */
const SQUARE: Record<Size, string> = { sm: 'w-[24px]', md: 'w-[28px]', lg: 'w-[32px]' };

const BASE =
  'inline-flex items-center justify-center whitespace-nowrap rounded border font-medium select-none ' +
  'transition-colors outline-none focus-ring ' +
  'disabled:opacity-50 disabled:pointer-events-none';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'default', size = 'md', className, type = 'button', ...rest },
  ref,
) {
  return (
    <button ref={ref} type={type} className={cn(BASE, VARIANT[variant], SIZE[size], PAD[size], className)} {...rest} />
  );
});

export interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  label: string;
  children: ReactNode;
}

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { variant = 'ghost', size = 'md', label, className, type = 'button', children, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      aria-label={label}
      title={label}
      className={cn(BASE, VARIANT[variant], SIZE[size], SQUARE[size], className)}
      {...rest}
    >
      {children}
    </button>
  );
});
